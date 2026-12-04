/**
 * The placeholder grammar recorded text shares between `unique()` params
 * (`template.ts`) and project-tool outputs (`tool-template.ts`):
 * `{{<kind>:<key>}}` for a value as given and `{{<kind>:<key>|<encoding>}}`
 * for one of its other spellings, closed by the first `}}`. Inside a key,
 * `~2` spells a pipe and `~3` spells a brace that would otherwise begin the
 * closing delimiter.
 *
 * A value typed into a search box comes back in the address bar as
 * `?search=E2E+abc` or `/companies/E2E%20abc`; a recorded path that kept
 * either form literal would never match the next run's path. So each value
 * is looked for in its encoded forms too, and the placeholder says which
 * encoding to apply when it is filled.
 */

import { normalizeText } from '../internal/text.ts';

/** `param` keys are JSON Pointers into the params; `tool` keys are `<slot>:<pointer>` into a tool's output. */
type PlaceholderKind = 'param' | 'tool';

/**
 * How a value may be spelled in recorded text: as given, percent-encoded,
 * form-encoded with `+` for spaces, as the slug an app derives for a
 * record's path (`/companies/e2e-abc-company`), or on one line, the way the
 * screen and the end anchors show a multi-line value.
 */
export type Encoding = 'uri' | 'form' | 'slug' | 'flat';

const ENCODERS: Readonly<Record<Encoding, (value: string) => string>> = {
  uri: (value) => encodeURIComponent(value),
  // What a form submission or `URLSearchParams` writes: `+` for a space, and
  // `!'()~` percent-encoded too, which `encodeURIComponent` leaves alone.
  form: (value) => new URLSearchParams([['v', value]]).toString().slice(2),
  // Lowercase, letters and digits kept, every other run as one dash.
  slug: (value) =>
    value
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]+/gu, '-')
      .replaceAll(/^-+|-+$/g, ''),
  flat: normalizeText,
};

export const ENCODINGS: readonly Encoding[] = ['uri', 'form', 'slug', 'flat'];

/** A value's encoded spelling, or undefined when it has none (an unpaired surrogate cannot be encoded). */
export function encodeSpelling(encoding: Encoding, value: string): string | undefined {
  try {
    return ENCODERS[encoding](value);
  } catch {
    return undefined;
  }
}

/**
 * JSON Pointer already escapes literal tildes, leaving ~2 and ~3 available.
 * Preserve a single internal brace so existing unambiguous recordings still match.
 */
function spellPointer(pointer: string): string {
  return pointer.replaceAll('|', '~2').replaceAll(/\}(?=\}|$)/gu, '~3');
}

/** Decodes `spellPointer` back to the JSON Pointer. */
function readPointer(spelled: string): string {
  return spelled.replaceAll('~2', '|').replaceAll('~3', '}');
}

/** The key and encoding a placeholder's inner text names; undefined for an encoding this codec does not know. */
function parseEncodedTail(inner: string): { readonly key: string; readonly encoding: Encoding | undefined } | undefined {
  const bar = inner.lastIndexOf('|');
  if (bar === -1) return { key: readPointer(inner), encoding: undefined };
  const encoding = ENCODINGS.find((known) => known === inner.slice(bar + 1));
  return encoding === undefined ? undefined : { key: readPointer(inner.slice(0, bar)), encoding };
}

/** The opening every placeholder of `kind` starts with. */
export function placeholderPrefix(kind: PlaceholderKind): string {
  return `{{${kind}:`;
}

function placeholderPattern(kind: PlaceholderKind): RegExp {
  return new RegExp(`\\{\\{${kind}:(.*?)\\}\\}`, 'gsu');
}

/** The placeholder standing for `key`, in `encoding` when given. */
export function placeholder(kind: PlaceholderKind, key: string, encoding?: Encoding): string {
  return `${placeholderPrefix(kind)}${spellPointer(key)}${encoding === undefined ? '' : `|${encoding}`}}}`;
}

/** The keys of every well-formed placeholder of `kind` in `text`. */
export function placeholderKeys(text: string, kind: PlaceholderKind): string[] {
  return [...text.matchAll(placeholderPattern(kind))].flatMap((match) => {
    const parsed = parseEncodedTail(match[1] ?? '');
    return parsed === undefined ? [] : [parsed.key];
  });
}

/**
 * Fills every placeholder of `kind` in `text` from `values` (key to value),
 * in the encoding the placeholder names, or returns undefined when one names
 * a key with no value, an encoding this codec does not know, or an opening
 * is left that never closed.
 */
export function expandPlaceholders(text: string, kind: PlaceholderKind, values: ReadonlyMap<string, string>): string | undefined {
  const prefix = placeholderPrefix(kind);
  if (!text.includes(prefix)) return text;
  let missing = false;
  const expanded = text.replace(placeholderPattern(kind), (_match, inner: string) => {
    const parsed = parseEncodedTail(inner);
    const value = parsed === undefined ? undefined : values.get(parsed.key);
    const filled = parsed === undefined || value === undefined ? undefined : parsed.encoding === undefined ? value : encodeSpelling(parsed.encoding, value);
    if (filled === undefined) missing = true;
    return filled ?? '';
  });
  return missing || expanded.includes(prefix) ? undefined : expanded;
}

/** One way a value can appear in recorded text, and the placeholder that replaces it there. */
export interface Spelling {
  readonly text: string;
  readonly placeholder: string;
}

type Segment = { readonly literal: boolean; readonly text: string };

/** Escapes a literal for a `u`-mode regular expression, where only syntax characters may be escaped. */
function escapeLiteral(text: string): string {
  return text.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');
}

/**
 * Replaces every occurrence of each spelling in `text` with its placeholder,
 * in the order given, so a caller that lists longer texts first claims a
 * value that contains another (`"Ada Lovelace"` and `"Ada"`) whole. Literal
 * segments are tracked so a spelling never matches inside a placeholder
 * written a moment earlier, nor inside a span `protect` matches. With
 * `wholeWords`, a spelling matches only where no letter or digit touches
 * it, so `open` never claims the middle of `Reopen`. `onMatch` hears each
 * spelling that replaced something.
 */
export function replaceLiteralSegments<S extends Spelling>(
  text: string,
  spellings: readonly S[],
  options: { readonly protect?: RegExp; readonly wholeWords?: boolean; readonly onMatch?: (spelling: S) => void } = {},
): string {
  let segments: Segment[] = [];
  let last = 0;
  for (const match of options.protect === undefined ? [] : text.matchAll(options.protect)) {
    if (match.index > last) segments.push({ literal: true, text: text.slice(last, match.index) });
    segments.push({ literal: false, text: match[0] });
    last = match.index + match[0].length;
  }
  if (last < text.length) segments.push({ literal: true, text: text.slice(last) });

  for (const spelling of spellings) {
    const escaped = escapeLiteral(spelling.text);
    const pattern = new RegExp(options.wholeWords === true ? `(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])` : escaped, 'gu');
    const next: Segment[] = [];
    for (const segment of segments) {
      const parts = segment.literal ? segment.text.split(pattern) : [segment.text];
      if (parts.length === 1) {
        next.push(segment);
        continue;
      }
      options.onMatch?.(spelling);
      parts.forEach((part, index) => {
        if (part !== '') next.push({ literal: true, text: part });
        if (index < parts.length - 1) next.push({ literal: false, text: spelling.placeholder });
      });
    }
    segments = next;
  }
  return segments.map((segment) => segment.text).join('');
}
