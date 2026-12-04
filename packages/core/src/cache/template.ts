/**
 * Slots for `unique()` values in recorded traces.
 *
 * A goal like `act('create a company named {name}', { params: { name } })`
 * usually carries a run-unique value — a timestamped name, a fresh email —
 * so that the record it makes never collides with the last run's. Recorded
 * verbatim, such a value would defeat the cache twice over: the key would
 * change with the value, and the recorded inputs and target descriptors
 * ("tap option 'E2E 4f3 Company'") would never re-find their nodes.
 *
 * So a value the test marked with `unique()` is a slot. The key digests the
 * params with a placeholder naming the parameter where the value was, the
 * recording carries the same placeholder wherever the value appeared in its
 * text, and at replay the placeholders are filled from the current call, so
 * the same flow replays with this run's values and the end anchors check
 * this run's outcome. Everything not marked is literal, in the key and in
 * the recording alike.
 *
 * Templating is fail-closed like the rest of replay: a placeholder that names
 * a parameter the current call did not mark, or recorded text that already
 * spelled a placeholder, makes the entry unusable, which the caller reports
 * as a miss.
 */

import type { JsonValue } from '../types.ts';
import { encodeSpelling, ENCODINGS, expandPlaceholders, placeholder, placeholderPrefix, replaceLiteralSegments } from './placeholder.ts';
import { mapTraceText, type ActionTrace } from './trace.ts';

/** One `unique()` param: its JSON Pointer in the params and this call's value. */
export interface ParamTemplate {
  readonly pointer: string;
  readonly value: string;
}

/** Extends a JSON Pointer (RFC 6901) by one key; `~` and `/` in a key become `~0` and `~1`. */
export function paramPointer(parent: string, key: string | number): string {
  return `${parent}/${typeof key === 'number' ? key : key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

const PLACEHOLDER_PREFIX = placeholderPrefix('param');

/** One spelling of a template's value and the placeholder that stands for it. */
interface ParamSpelling {
  readonly text: string;
  readonly placeholder: string;
  readonly pointer: string;
}

/** Every distinct spelling of every template, longest text first so a longer value, or a longer encoding of one, is claimed whole. */
function spellings(templates: readonly ParamTemplate[]): readonly ParamSpelling[] {
  const out: ParamSpelling[] = [];
  for (const template of templates) {
    const seen = new Set<string>([template.value]);
    out.push({ text: template.value, placeholder: placeholder('param', template.pointer), pointer: template.pointer });
    for (const encoding of ENCODINGS) {
      const text = encodeSpelling(encoding, template.value);
      if (text === undefined || text === '' || seen.has(text)) continue;
      seen.add(text);
      out.push({ text, placeholder: placeholder('param', template.pointer, encoding), pointer: template.pointer });
    }
  }
  return out.toSorted((a, b) => b.text.length - a.text.length || a.pointer.localeCompare(b.pointer) || a.placeholder.localeCompare(b.placeholder));
}

/** `Array.isArray` does not narrow a readonly array away; this does. */
function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

/**
 * The params as the key digests them: each template's leaf replaced by its
 * placeholder. Two calls whose params differ only in `unique()` values share
 * a key, and therefore a recording. A missing params object is the empty
 * object, so `act(x)` and `act(x, {})` share one entry.
 */
export function templateParams(
  params: Readonly<Record<string, JsonValue>> | undefined,
  templates: readonly ParamTemplate[],
): Readonly<Record<string, JsonValue>> {
  const pointers = new Set(templates.map((template) => template.pointer));
  const walk = (value: JsonValue, pointer: string): JsonValue => {
    if (pointers.has(pointer)) return placeholder('param', pointer);
    if (value === null || typeof value !== 'object') return value;
    if (isJsonArray(value)) return value.map((item, index) => walk(item, paramPointer(pointer, index)));
    return walkObject(value, pointer);
  };
  const walkObject = (value: Readonly<Record<string, JsonValue>>, pointer: string): Readonly<Record<string, JsonValue>> =>
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, paramPointer(pointer, key))]));
  return walkObject(params ?? {}, '');
}

/**
 * Whether no two templates share a spelling: two marked params with one
 * value, or one whose value is another's encoded form (`a b` and `a%20b`),
 * would leave the text unable to say which param it spelled.
 */
function spellingsDistinct(templates: readonly ParamTemplate[]): boolean {
  const owners = new Map<string, string>();
  for (const spelling of spellings(templates)) {
    const owner = owners.get(spelling.text);
    if (owner !== undefined && owner !== spelling.pointer) return false;
    owners.set(spelling.text, spelling.pointer);
  }
  return true;
}

/** The scalar leaves of the params that no template marked, as the text a recording would spell them in. */
function literalLeaves(params: Readonly<Record<string, JsonValue>> | undefined, templates: readonly ParamTemplate[]): ParamTemplate[] {
  const pointers = new Set(templates.map((template) => template.pointer));
  const out: ParamTemplate[] = [];
  const walk = (value: JsonValue, pointer: string): void => {
    if (pointers.has(pointer)) return;
    if (value === null) return;
    if (typeof value !== 'object') {
      out.push({ pointer, value: String(value) });
    } else if (isJsonArray(value)) {
      value.forEach((item, index) => walk(item, paramPointer(pointer, index)));
    } else {
      for (const [key, item] of Object.entries(value)) walk(item, paramPointer(pointer, key));
    }
  };
  walk(params ?? {}, '');
  return out;
}

/**
 * Whether a `unique()` value cannot be told apart from the rest of the
 * params: two marked params share a spelling, or a marked value is spelled
 * inside an unmarked one. The recording is text with no provenance, so a
 * `select` of the unmarked choice `Daily` that ran while the marked title
 * happened to be `Daily` would be stored as the title's slot and replay the
 * next run's title as the choice. Such a step is not recorded. Unmarked
 * values are compared in every spelling a recording can give them too: a
 * URL spells the choice `a b` as `a%20b`, which a marked `a%20b` would claim.
 */
export function templatesCollide(params: Readonly<Record<string, JsonValue>> | undefined, templates: readonly ParamTemplate[]): boolean {
  if (templates.length === 0) return false;
  if (!spellingsDistinct(templates)) return true;
  const marked = spellings(templates);
  const literal = spellings(literalLeaves(params, templates));
  return literal.some((plain) => marked.some((slot) => plain.text.includes(slot.text)));
}

/**
 * Replaces every occurrence of each template's value in `text`, in any of
 * its spellings, with the matching placeholder. Longer texts are claimed
 * first, so a value that contains another (`"Ada Lovelace"` and `"Ada"`) is
 * replaced whole; equal lengths order by pointer, so the result is stable.
 * Literal segments are tracked so a value never matches inside a placeholder
 * written a moment earlier (a parameter named `name` whose value is `name`).
 */
export function templateText(text: string, templates: readonly ParamTemplate[]): string {
  return replaceLiteralSegments(text, spellings(templates));
}

/**
 * Fills every placeholder in `text` from `values` (pointer to value), in the
 * encoding the placeholder names, or returns undefined when one names a
 * parameter the call did not mark or an encoding this codec does not know,
 * or an opening is left that never closed.
 */
export function expandText(text: string, values: ReadonlyMap<string, string>): string | undefined {
  return expandPlaceholders(text, 'param', values);
}

/**
 * The recording as stored: each template's value replaced by its placeholder
 * wherever the recorded text spelled it, or undefined when the recording
 * cannot be templated safely: the text already spelled a placeholder, which
 * could not be told from a written one at replay, or two marked params
 * share a spelling, so the text cannot say which one it came from.
 *
 * The verdict summary is kept as recorded. It is the model's prose about
 * the recording run, not a replay input or an anchor, and a value spelled
 * inside a word of it (`Daily` in "kept the Daily plan") would come back
 * rewritten as this run's value, which the run never said.
 */
export function templateTrace(trace: ActionTrace, templates: readonly ParamTemplate[]): ActionTrace | undefined {
  if (!spellingsDistinct(templates)) return undefined;
  let literalPlaceholder = false;
  const templated = mapTraceText(trace, (text) => {
    if (text.includes(PLACEHOLDER_PREFIX)) literalPlaceholder = true;
    return templateText(text, templates);
  });
  return literalPlaceholder || templated === undefined ? undefined : { ...templated, summary: trace.summary };
}

/**
 * The recording as replayed: placeholders filled from this call's templates,
 * or undefined when the entry names a parameter this call did not mark.
 */
export function expandTrace(trace: ActionTrace, templates: readonly ParamTemplate[]): ActionTrace | undefined {
  const values = new Map(templates.map((template) => [template.pointer, template.value]));
  return mapTraceText(trace, (text) => expandText(text, values));
}
