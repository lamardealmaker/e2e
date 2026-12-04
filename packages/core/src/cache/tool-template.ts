/**
 * Tool-output slots and digest helpers for replayable `callTool` trace entries.
 *
 * Uses `placeholder.ts`'s grammar with the key `<slot>:<pointer>`
 * (`{{tool:<slot>:<pointer>}}` and `{{tool:<slot>:<pointer>|<encoding>}}`),
 * where `<slot>` is the 0-based index of the `callTool` action in
 * `trace.actions` and `<pointer>` is an RFC 6901 JSON Pointer into that
 * tool's canonical JSON output.
 *
 * Binding is strictly causal and fail-closed:
 * - Action `i` may bind only to `callTool` outputs at `slot < i`; the end
 *   state may bind to any `callTool` in the trace.
 * - Values already spelled in the step's instruction, params, or `unique()`
 *   templates are never bound to a tool output, and a leaf spelled inside an
 *   unmarked param or the instruction is never bound either.
 * - Substring matches require a leaf of at least 4 characters; shorter leaves
 *   bind only on exact full-string equality (and number leaves require length
 *   >= 2), so `"1"` or `"ok"` never corrupts unrelated text. In descriptor
 *   text and prose a substring must also stand as whole words, so `open`
 *   never binds inside `Reopen ticket`.
 * - Ambiguous leaves (two outputs sharing a spelling) are skipped rather than
 *   guessed; if the output later changes, the digest check hands off safely.
 * - Leaves match only literal text outside `{{param:...}}` placeholders.
 * - Summaries are prose: they are rewritten only for pairs a replay field
 *   already bound, and never bind a pair themselves.
 * - A bound call's `outputDigest` is the digest of its output with every
 *   bound leaf masked, so a change to any unbound field still hands off.
 * - Any tool input or output that redaction modifies (contains a configured
 *   secret) is rejected so secrets never reach disk, digests, or bound paths.
 */

import { canonicalJson, sha256Hex } from '../internal/ids.ts';
import type { JsonValue } from '../types.ts';
import { encodeSpelling, ENCODINGS, placeholder, placeholderKeys, placeholderPrefix, replaceLiteralSegments, type Spelling } from './placeholder.ts';
import { paramPointer, type ParamTemplate } from './template.ts';
import {
  MAX_TRACE_INPUT_CHARS,
  MAX_TRACE_SUMMARY_CHARS,
  mapActionText,
  mapTracePostconditionText,
  mapTraceText,
  type ActionTrace,
  type TraceTextKind,
  type TraceTextMap,
} from './trace.ts';

/** Max serialized JSON size admitted for a recorded `callTool` input. */
const MAX_TRACE_TOOL_INPUT_BYTES = 16 * 1024;
/** Max number of bound output paths stored on one `callTool` action. */
export const MAX_TRACE_BOUND_PATHS = 64;
/** Max length of a single bound JSON Pointer string. */
export const MAX_TRACE_BOUND_PATH_CHARS = 256;

const TOOL_PLACEHOLDER_PREFIX = placeholderPrefix('tool');
const PARAM_PLACEHOLDER = /\{\{param:.*?\}\}/gsu;

/** Stands in for a bound leaf in `maskedOutputDigest`; a replay requires a scalar there, so no output can spell it. */
const BOUND_LEAF_MASK: JsonValue = { __e2e_bound_leaf__: true };

/** Minimum length for substring replacement (exact full-string matches allow shorter leaves). */
const MIN_SUBSTRING_LEAF_CHARS = 4;

/**
 * What a plain JSON value may hold. An input is stored on disk and replayed
 * verbatim, so its strings follow the trace input cap. An output is kept as
 * a digest only, so a long unbound string (an email body) is fine there;
 * the leaves a recording binds are still capped (`extractToolOutputLeaves`).
 */
type JsonLimits = { readonly maxDepth: number; readonly maxStringChars: number };

const INPUT_LIMITS: JsonLimits = { maxDepth: 16, maxStringChars: MAX_TRACE_INPUT_CHARS };
const OUTPUT_LIMITS: JsonLimits = { maxDepth: 32, maxStringChars: Number.POSITIVE_INFINITY };

/**
 * `value` as plain JSON, or undefined when it is not plain JSON within
 * `limits`. Rejects what `JSON.stringify` would bend instead of keep: a
 * non-finite number (it writes `null`), a class instance such as a `Map`,
 * `Error`, `Date`, or `Promise` (it writes `{}` or a string), a function,
 * symbol, or bigint, and a cycle. An `undefined` object entry is left out,
 * as JSON leaves it out.
 */
function normalizePlainJson(value: unknown, limits: JsonLimits): JsonValue | undefined {
  const ancestors = new Set<object>();
  const walk = (current: unknown, depth: number): JsonValue | undefined => {
    if (depth > limits.maxDepth) return undefined;
    if (current === null || typeof current === 'boolean') return current;
    if (typeof current === 'number') return Number.isFinite(current) ? current : undefined;
    if (typeof current === 'string') return current.length <= limits.maxStringChars ? current : undefined;
    if (typeof current !== 'object' || ancestors.has(current)) return undefined;
    const proto: unknown = Object.getPrototypeOf(current);
    const isArray = Array.isArray(current);
    if (!isArray && proto !== Object.prototype && proto !== null) return undefined;
    ancestors.add(current);
    try {
      if (isArray) {
        const items: JsonValue[] = [];
        for (const item of current) {
          const normalized = walk(item, depth + 1);
          if (normalized === undefined) return undefined;
          items.push(normalized);
        }
        return items;
      }
      const entries: [string, JsonValue][] = [];
      for (const [key, item] of Object.entries(current)) {
        if (item === undefined) continue;
        const normalized = walk(item, depth + 1);
        if (normalized === undefined) return undefined;
        entries.push([key, normalized]);
      }
      // `fromEntries` defines each key, so a `__proto__` key stays an own property.
      return Object.fromEntries(entries);
    } finally {
      ancestors.delete(current);
    }
  };
  // A getter on a tool's output may throw; such an output is not cacheable, not a step failure.
  try {
    return walk(value, 0);
  } catch {
    return undefined;
  }
}

/** Canonical JSON projection + SHA-256 digest of a tool's output, or undefined if not plain JSON or secret-bearing. */
export function canonicalToolOutput(
  value: unknown,
  redact: (text: string) => string,
): { readonly json: JsonValue; readonly digest: string } | undefined {
  const json = normalizePlainJson(value === undefined ? null : value, OUTPUT_LIMITS);
  if (json === undefined) return undefined;
  const serialized = canonicalJson(json);
  // Fail closed: a secret-bearing tool output never enters a digest or binding.
  if (redact(serialized) !== serialized) return undefined;
  return { json, digest: sha256Hex(serialized) };
}

/**
 * The digest of a tool output with each leaf at `boundPaths` masked; with
 * none, the digest of the whole output. A replay that binds those leaves
 * fresh still checks every other field of the output against the recording:
 * a `ready` flag that flipped, or the unbound half of a name, hands off
 * instead of replaying stale data.
 */
export function maskedOutputDigest(output: JsonValue, boundPaths: readonly string[]): string {
  const bound = new Set(boundPaths);
  const mask = (value: JsonValue, pointer: string): JsonValue => {
    if (bound.has(pointer)) return BOUND_LEAF_MASK;
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return (value as readonly JsonValue[]).map((item, index) => mask(item, paramPointer(pointer, index)));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mask(item, paramPointer(pointer, key))]));
  };
  return sha256Hex(canonicalJson(mask(output, '')));
}

/** Validates and normalizes a tool's input for cache storage, or undefined if not plain JSON, oversized, or secret-bearing. */
export function sanitizeToolInput(
  value: unknown,
  redact: (text: string) => string,
): JsonValue | undefined {
  const json = readToolInputJson(value === undefined ? {} : value);
  if (json === undefined) return undefined;
  const serialized = canonicalJson(json);
  return redact(serialized) === serialized ? json : undefined;
}

/** A recorded `callTool` input, as read from disk or about to be written, or undefined when it is not one. */
export function readToolInputJson(document: unknown): JsonValue | undefined {
  const json = normalizePlainJson(document, INPUT_LIMITS);
  if (json === undefined) return undefined;
  return Buffer.byteLength(canonicalJson(json), 'utf8') <= MAX_TRACE_TOOL_INPUT_BYTES ? json : undefined;
}

/**
 * Whether `value`, a schema's parse of a recorded input, is that input
 * still. A schema that transforms its input already transformed the recorded
 * one, so parsing it again would hand `execute` a different input.
 */
export function sameToolInput(value: unknown, input: JsonValue): boolean {
  const json = normalizePlainJson(value, INPUT_LIMITS);
  return json !== undefined && canonicalJson(json) === canonicalJson(input);
}

/** One scalar leaf of a tool's canonical JSON output, as text. */
type ToolOutputLeaf = { readonly pointer: string; readonly value: string; readonly kind: 'string' | 'number' };

/** Extracts bindable string and finite-number leaves from a canonical JSON tool output. */
export function extractToolOutputLeaves(output: JsonValue): readonly ToolOutputLeaf[] {
  const out: ToolOutputLeaf[] = [];
  const walk = (value: JsonValue, pointer: string, depth: number): void => {
    if (depth > OUTPUT_LIMITS.maxDepth || pointer.length > MAX_TRACE_BOUND_PATH_CHARS) return;
    if (typeof value === 'string') {
      if (value !== '' && value.length <= MAX_TRACE_INPUT_CHARS) out.push({ pointer, value, kind: 'string' });
      return;
    }
    if (typeof value === 'number') {
      out.push({ pointer, value: String(value), kind: 'number' });
      return;
    }
    if (value === null || typeof value === 'boolean') return;
    if (Array.isArray(value)) {
      (value as readonly JsonValue[]).forEach((item, index) => walk(item, paramPointer(pointer, index), depth + 1));
      return;
    }
    for (const [key, item] of Object.entries(value)) walk(item, paramPointer(pointer, key), depth + 1);
  };
  walk(output, '', 0);
  return out;
}

/**
 * What the step itself spells, which a tool leaf must never claim: `values`
 * are exact spellings (every param scalar and `unique()` value, in each
 * encoding), and `containers` are the texts a leaf must not sit inside (the
 * instruction and every unmarked param scalar), so binding `example.com`
 * never cuts into a literal param that spells it.
 */
interface StepProvided {
  readonly values: ReadonlySet<string>;
  readonly containers: readonly string[];
}

/** Collects what the step's instruction, params, and `unique()` templates spell. */
function stepProvided(options: BindToolOutputsOptions): StepProvided {
  const values = new Set<string>();
  const add = (text: string): void => {
    if (text === '') return;
    values.add(text);
    for (const encoding of ENCODINGS) {
      const encoded = encodeSpelling(encoding, text);
      if (encoded !== undefined && encoded !== '') values.add(encoded);
    }
  };
  for (const template of options.templates) add(template.value);
  const marked = new Set(options.templates.map((template) => template.pointer));
  const containers: string[] = options.instruction === '' ? [] : [options.instruction];
  const walk = (value: JsonValue, pointer: string): void => {
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value);
      add(text);
      if (text !== '' && !marked.has(pointer)) containers.push(text);
      return;
    }
    if (Array.isArray(value)) {
      (value as readonly JsonValue[]).forEach((item, index) => walk(item, paramPointer(pointer, index)));
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) walk(item, paramPointer(pointer, key));
    }
  };
  if (options.params !== undefined) walk(options.params, '');
  return { values, containers };
}

/** Whether the step itself spells `text`, whole or inside the instruction or an unmarked param. */
function isStepProvided(text: string, provided: StepProvided): boolean {
  return provided.values.has(text) || provided.containers.some((container) => container.includes(text));
}

type BindToolOutputsOptions = {
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  readonly templates: readonly ParamTemplate[];
  readonly redact: (text: string) => string;
};

interface CandidateSpelling extends Spelling {
  readonly slot: number;
  readonly pointer: string;
  readonly exactOnly: boolean;
}

/**
 * Every spelling of every bindable leaf, computed once, and the ones an
 * action at a given index may bind: those of earlier slots, less any
 * spelling two of those (slot, pointer) pairs share, so binding never
 * guesses which output produced the text. Longest first, so a value that
 * contains another is claimed whole.
 */
function candidateTable(outputs: ReadonlyMap<number, JsonValue>, options: BindToolOutputsOptions): (before: number) => readonly CandidateSpelling[] {
  const provided = stepProvided(options);
  const all: CandidateSpelling[] = [];
  for (const [slot, output] of outputs) {
    for (const leaf of extractToolOutputLeaves(output)) {
      if (leaf.kind === 'number' && leaf.value.length < 2) continue;
      // A leaf or a pointer that spells a placeholder opening could not be
      // told apart from a placeholder written here or by `unique()` templating.
      if (leaf.value.includes('{{') || leaf.pointer.includes('{{')) continue;
      if (options.redact(leaf.pointer) !== leaf.pointer || isStepProvided(leaf.value, provided)) continue;
      const key = `${String(slot)}:${leaf.pointer}`;
      const exactOnly = leaf.value.length < MIN_SUBSTRING_LEAF_CHARS;
      all.push({ slot, pointer: leaf.pointer, text: leaf.value, placeholder: placeholder('tool', key), exactOnly });
      if (exactOnly) continue;
      const seen = new Set<string>([leaf.value]);
      for (const encoding of ENCODINGS) {
        const encoded = encodeSpelling(encoding, leaf.value);
        if (encoded === undefined || encoded.length < MIN_SUBSTRING_LEAF_CHARS || seen.has(encoded) || isStepProvided(encoded, provided)) continue;
        seen.add(encoded);
        all.push({ slot, pointer: leaf.pointer, text: encoded, placeholder: placeholder('tool', key, encoding), exactOnly: false });
      }
    }
  }
  const slots = [...outputs.keys()];
  const byReached = new Map<number, readonly CandidateSpelling[]>();
  return (before) => {
    const reached = slots.filter((slot) => slot < before).length;
    const cached = byReached.get(reached);
    if (cached !== undefined) return cached;
    const eligible = all.filter((entry) => entry.slot < before);
    const owners = new Map<string, string>();
    const colliding = new Set<string>();
    for (const entry of eligible) {
      const key = `${String(entry.slot)}:${entry.pointer}`;
      const owner = owners.get(entry.text);
      if (owner === undefined) owners.set(entry.text, key);
      else if (owner !== key) colliding.add(owner).add(key);
    }
    const candidates = eligible
      .filter((entry) => !colliding.has(`${String(entry.slot)}:${entry.pointer}`))
      .toSorted((a, b) => b.text.length - a.text.length || a.slot - b.slot || a.pointer.localeCompare(b.pointer));
    byReached.set(reached, candidates);
    return candidates;
  };
}

/**
 * Whether `value` spells an earlier tool output in this step the way
 * `bindToolOutputs` would bind it: not supplied by the step itself and not
 * shared by two outputs. Lets the recorder keep a tool-fed fill as a
 * bindable `type` action instead of turning it into an unreplayable
 * screen-derived gap (e.g. an OTP field filled from `readInbox`).
 */
export function matchesToolOutputLeaf(value: string, outputs: ReadonlyMap<number, JsonValue>, options: BindToolOutputsOptions): boolean {
  if (value === '' || outputs.size === 0) return false;
  return candidateTable(outputs, options)(Number.POSITIVE_INFINITY).some((candidate) => candidate.text === value);
}

/** `text` with each candidate it spells replaced by its placeholder; descriptor text and prose bind whole words only. */
function bindText(
  text: string,
  kind: TraceTextKind,
  candidates: readonly CandidateSpelling[],
  onMatch?: (candidate: CandidateSpelling) => void,
): string {
  if (candidates.length === 0 || text === '') return text;
  // Exact full-string matches run first (allowing short leaves like "42").
  const exact = candidates.find((candidate) => candidate.text === text);
  if (exact !== undefined) {
    onMatch?.(exact);
    return exact.placeholder;
  }
  return replaceLiteralSegments(text, candidates.filter((candidate) => !candidate.exactOnly), {
    protect: PARAM_PLACEHOLDER,
    wholeWords: kind !== 'input',
    ...(onMatch === undefined ? {} : { onMatch }),
  });
}

/**
 * Rewrites downstream actions and the end state of `trace` to reference
 * earlier `callTool` outputs via `{{tool:<slot>:<pointer>}}` placeholders,
 * records the referenced pointers in each `CallToolAction.boundPaths`, and
 * replaces that call's `outputDigest` with its masked digest. Runs on a
 * trace `templateTrace` already templated, so `unique()` values keep their
 * own placeholders.
 */
export function bindToolOutputs(trace: ActionTrace, outputs: ReadonlyMap<number, JsonValue>, options: BindToolOutputsOptions): ActionTrace {
  if (outputs.size === 0) return trace;
  // Fail closed if any text already spells a tool placeholder literally.
  let hasLiteral = false;
  mapTraceText(trace, (text) => {
    if (text.includes(TOOL_PLACEHOLDER_PREFIX)) hasLiteral = true;
    return text;
  });
  if (hasLiteral) return trace;

  const candidatesBefore = candidateTable(outputs, options);
  const used = new Map<number, Set<string>>();
  const mark = (candidate: CandidateSpelling): void => {
    const pointers = used.get(candidate.slot) ?? new Set<string>();
    used.set(candidate.slot, pointers.add(candidate.pointer));
  };
  const binder = (candidates: readonly CandidateSpelling[]): TraceTextMap => (text, kind) => bindText(text, kind, candidates, mark);

  // Summaries are prose, not replay inputs: a value the model only mentioned
  // never binds a pair. They are rewritten below from the pairs a replay
  // input or the end state bound.
  const actions = trace.actions.map((action, index) => mapActionText(action, binder(candidatesBefore(index)), { includeSummary: false }) ?? action);
  const ended = mapTracePostconditionText(trace, binder(candidatesBefore(Number.POSITIVE_INFINITY))) ?? trace;

  const bound = actions.map((action, index) => {
    const pointers = used.get(index);
    const output = outputs.get(index);
    if (action.name !== 'callTool' || pointers === undefined || output === undefined) return action;
    const boundPaths = [...pointers].toSorted();
    return { ...action, boundPaths, outputDigest: maskedOutputDigest(output, boundPaths) };
  });
  if ([...used.values()].some((pointers) => pointers.size > MAX_TRACE_BOUND_PATHS)) return trace;

  // A summary names the bound value as a placeholder too, so a hand-off's
  // replayed prefix reads this run's value and a re-recording keeps the flow.
  const summarized = bound.map((action, index) => {
    const candidates = candidatesBefore(index).filter((candidate) => used.get(candidate.slot)?.has(candidate.pointer) === true);
    const summary = bindText(action.summary, 'summary', candidates);
    return summary === action.summary || summary.length > MAX_TRACE_SUMMARY_CHARS ? action : { ...action, summary };
  });

  return { ...ended, actions: summarized };
}

/**
 * Whether every bound output path of every `callTool` in `trace` is read by
 * a placeholder in a later action's replay inputs or in the end state. A
 * stored entry whose bound path nothing reads masked a field for nothing,
 * so its masked digest would let that field change unchecked.
 */
export function boundPathsReferenced(trace: ActionTrace): boolean {
  const referenced = new Set<string>();
  const collect = (before: number): TraceTextMap => (text) => {
    for (const key of placeholderKeys(text, 'tool')) {
      if (Number(key.slice(0, key.indexOf(':'))) < before) referenced.add(key);
    }
    return text;
  };
  trace.actions.forEach((action, index) => mapActionText(action, collect(index), { includeSummary: false }));
  mapTracePostconditionText(trace, collect(Number.POSITIVE_INFINITY));
  return trace.actions.every(
    (action, index) => action.name !== 'callTool' || (action.boundPaths ?? []).every((pointer) => referenced.has(`${String(index)}:${pointer}`)),
  );
}
