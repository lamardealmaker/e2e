import { describe, expect, it } from 'vitest';
import {
  bindToolOutputs,
  canonicalToolOutput,
  maskedOutputDigest,
  matchesToolOutputLeaf,
  sanitizeToolInput,
} from '@e2e-dev/core/lib/cache/tool-template';
import { expandTrace, templateTrace } from '@e2e-dev/core/lib/cache/template';
import type { ActionTrace, RecordedAction } from '@e2e-dev/core/lib/cache/trace';
import type { JsonValue } from '@e2e-dev/core/lib/types';

const identity = (text: string): string => text;

const bindOptions = (instruction: string, params?: Record<string, JsonValue>) => ({ instruction, params, templates: [], redact: identity });

const baseTrace = (actions: ActionTrace['actions'], extra: Partial<ActionTrace> = {}): ActionTrace => ({
  actions,
  executor: { name: 'built-in', version: '1' },
  summary: 'done',
  startPath: '/',
  ...extra,
});

const call = (tool: string, output: JsonValue, input: JsonValue = {}): RecordedAction => ({
  name: 'callTool',
  summary: `tool ${tool}`,
  tool,
  mutates: false,
  input,
  outputDigest: canonicalToolOutput(output, identity)?.digest ?? '',
});

describe('tool inputs and outputs', () => {
  it('digests an output the same whatever its key order', () => {
    expect(canonicalToolOutput({ b: 2, a: 1 }, identity)?.digest).toBe(canonicalToolOutput({ a: 1, b: 2 }, identity)?.digest);
    expect(canonicalToolOutput(undefined, identity)?.json).toBeNull();
    expect(sanitizeToolInput(undefined, identity)).toEqual({});
  });

  it('refuses a configured secret in an input or an output', () => {
    const redact = (text: string): string => text.replaceAll('s3cret-token', '<secret:tok>');
    expect(canonicalToolOutput({ code: 's3cret-token' }, redact)).toBeUndefined();
    expect(sanitizeToolInput({ token: 's3cret-token' }, redact)).toBeUndefined();
  });

  it.each([
    ['a cycle', (() => {
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      return cyclic;
    })()],
    ['a Map', new Map([['a', 1]])],
    ['an Error', { error: new Error('boom') }],
    ['a Date', { at: new Date(0) }],
    ['a RegExp', { match: /x/u }],
    ['a Promise', { later: Promise.resolve(1) }],
    ['NaN', { count: Number.NaN }],
    ['Infinity', [Number.POSITIVE_INFINITY]],
    ['a function', { run: () => 1 }],
    ['a bigint', { id: 1n }],
    ['an async iterable', (async function* () {
      yield 'x';
    })()],
  ])('refuses an output holding %s instead of bending it', (_label, output) => {
    expect(canonicalToolOutput(output, identity)).toBeUndefined();
  });

  it('keeps a long output string that a stored input would refuse', () => {
    const output = { code: '482910', body: 'x'.repeat(10_000) };
    expect(canonicalToolOutput(output, identity)?.json).toEqual(output);
    expect(sanitizeToolInput(output, identity)).toBeUndefined();
  });

  it('keeps a __proto__ key as data', () => {
    const output: unknown = JSON.parse('{"__proto__":{"admin":true}}');
    expect(JSON.stringify(canonicalToolOutput(output, identity)?.json)).toBe('{"__proto__":{"admin":true}}');
    expect(Object.prototype).not.toHaveProperty('admin');
  });
});

describe('bindToolOutputs', () => {
  it('binds later inputs, chained tool inputs, URLs, and the end state to earlier outputs', () => {
    const read = { code: '482910', link: 'https://app.test/verify?t=tok 99', token: 'tok 99' };
    const bound = bindToolOutputs(
      baseTrace(
        [
          { name: 'type', summary: 'before', target: { role: 'textbox', name: 'Note' }, value: '482910' },
          call('list_inbox', { id: 'msg_101' }),
          call('read_email', read, { id: 'msg_101' }),
          { name: 'type', summary: 'type code', target: { role: 'textbox', name: 'Code' }, value: '482910' },
          { name: 'navigate', summary: 'go', url: 'https://app.test/verify?t=tok 99' },
          { name: 'navigate', summary: 'go encoded', url: 'https://app.test/check?q=tok%2099' },
        ],
        { endPath: '/verified/482910', endAnchors: [{ role: 'status', name: 'Code 482910 accepted' }], summary: 'Verified 482910' },
      ),
      new Map<number, JsonValue>([[1, { id: 'msg_101' }], [2, read]]),
      bindOptions('verify the account'),
    );

    // The type before any tool ran stays literal.
    expect(bound.actions[0]).toMatchObject({ value: '482910' });
    expect(bound.actions[1]).toMatchObject({ boundPaths: ['/id'], outputDigest: maskedOutputDigest({ id: 'msg_101' }, ['/id']) });
    expect(bound.actions[2]).toMatchObject({ input: { id: '{{tool:1:/id}}' }, boundPaths: ['/code', '/link', '/token'] });
    expect(bound.actions[3]).toMatchObject({ value: '{{tool:2:/code}}' });
    expect(bound.actions[4]).toMatchObject({ url: '{{tool:2:/link}}' });
    expect(bound.actions[5]).toMatchObject({ url: 'https://app.test/check?q={{tool:2:/token|uri}}' });
    expect(bound.endPath).toBe('/verified/{{tool:2:/code}}');
    expect(bound.endAnchors?.[0]?.name).toBe('Code {{tool:2:/code}} accepted');
    expect(bound.summary).toBe('Verified 482910');
  });

  it('never binds a value the step supplies, a short substring, or a value two outputs share', () => {
    const bound = bindToolOutputs(
      baseTrace([
        call('a', { email: 'ada@test', short: 'ok', dup: 'SAME-99' }),
        call('b', { dup: 'SAME-99', pin: 42 }),
        { name: 'type', summary: 'email', target: { role: 'textbox', name: 'Email' }, value: 'ada@test' },
        { name: 'tap', summary: 'book', target: { role: 'button', name: 'Book now' } },
        { name: 'type', summary: 'dup', target: { role: 'textbox', name: 'Code' }, value: 'SAME-99' },
        { name: 'type', summary: 'pin', target: { role: 'textbox', name: 'Pin' }, value: '42' },
      ]),
      new Map<number, JsonValue>([[0, { email: 'ada@test', short: 'ok', dup: 'SAME-99' }], [1, { dup: 'SAME-99', pin: 42 }]]),
      bindOptions('sign in', { email: 'ada@test' }),
    );
    expect(bound.actions[2]).toMatchObject({ value: 'ada@test' });
    expect(bound.actions[3]).toMatchObject({ target: { name: 'Book now' } });
    expect(bound.actions[4]).toMatchObject({ value: 'SAME-99' });
    expect(bound.actions[5]).toMatchObject({ value: '{{tool:1:/pin}}' });
    expect(bound.actions[1]).toMatchObject({ boundPaths: ['/pin'] });
  });

  it('binds an output word in a label only where it stands as a whole word', () => {
    const outputs = new Map<number, JsonValue>([[0, { status: 'open' }]]);
    const reopen = bindToolOutputs(
      baseTrace([call('ticket', { status: 'open' }), { name: 'tap', summary: 'tap "Reopen ticket"', target: { role: 'button', name: 'Reopen ticket' } }]),
      outputs,
      bindOptions('reopen the ticket'),
    );
    expect(reopen.actions[1]).toMatchObject({ summary: 'tap "Reopen ticket"', target: { name: 'Reopen ticket' } });
    expect(reopen.actions[0]).not.toHaveProperty('boundPaths');

    const status = bindToolOutputs(
      baseTrace([call('ticket', { status: 'open' }), { name: 'tap', summary: 'tap "Status: open"', target: { role: 'button', name: 'Status: open' } }]),
      outputs,
      bindOptions('check the ticket'),
    );
    expect(status.actions[1]).toMatchObject({ target: { name: 'Status: {{tool:0:/status}}' } });
  });

  it('never binds from a summary alone, and names bound values in summaries', () => {
    const outputs = new Map<number, JsonValue>([[0, { id: 'msg_101' }]]);
    const mentioned = bindToolOutputs(
      baseTrace([call('list_inbox', { id: 'msg_101' }), { name: 'tap', summary: 'open message msg_101', target: { role: 'button', name: 'Open' } }]),
      outputs,
      bindOptions('read the inbox'),
    );
    expect(mentioned.actions[0]).not.toHaveProperty('boundPaths');
    expect(mentioned.actions[1]).toMatchObject({ summary: 'open message msg_101' });

    const typed = bindToolOutputs(
      baseTrace([
        call('list_inbox', { id: 'msg_101' }),
        { name: 'type', summary: 'type "msg_101" into textbox "Id"', target: { role: 'textbox', name: 'Id' }, value: 'msg_101' },
      ]),
      outputs,
      bindOptions('read the inbox'),
    );
    expect(typed.actions[0]).toMatchObject({ boundPaths: ['/id'] });
    expect(typed.actions[1]).toMatchObject({ summary: 'type "{{tool:0:/id}}" into textbox "Id"', value: '{{tool:0:/id}}' });
  });

  it('keeps a unique() value whole when a tool leaf is spelled inside it', () => {
    const templates = [{ pointer: '/email', value: 'ada+1733@example.com' }];
    const templated = templateTrace(
      baseTrace([
        call('mail_domain', { domain: 'example.com' }),
        { name: 'type', summary: 'type email', target: { role: 'textbox', name: 'Email' }, value: 'ada+1733@example.com' },
        { name: 'navigate', summary: 'open inbox', url: 'https://example.com/inbox' },
      ]),
      templates,
    );
    const bound = bindToolOutputs(templated ?? baseTrace([]), new Map([[0, { domain: 'example.com' }]]), {
      instruction: 'sign up with {email}',
      params: { email: 'ada+1733@example.com' },
      templates,
      redact: identity,
    });
    expect(bound.actions[1]).toMatchObject({ value: '{{param:/email}}' });
    expect(bound.actions[2]).toMatchObject({ url: 'https://{{tool:0:/domain}}/inbox' });
    expect(expandTrace(bound, [{ pointer: '/email', value: 'ada+2000@example.com' }])?.actions[1]).toMatchObject({ value: 'ada+2000@example.com' });
  });
});

describe('matchesToolOutputLeaf', () => {
  const one = (output: JsonValue) => new Map<number, JsonValue>([[0, output]]);

  it('matches an earlier output value the step did not supply itself', () => {
    expect(matchesToolOutputLeaf('482910', one({ code: '482910' }), bindOptions('verify'))).toBe(true);
    expect(matchesToolOutputLeaf('482910', one({ code: '482910' }), bindOptions('enter 482910'))).toBe(false);
    expect(matchesToolOutputLeaf('ada@test', one({ email: 'ada@test' }), bindOptions('verify', { email: 'ada@test' }))).toBe(false);
    expect(matchesToolOutputLeaf('example.com', one({ domain: 'example.com' }), bindOptions('verify', { note: 'mail example.com users' }))).toBe(false);
  });

  it('does not match a value two outputs share', () => {
    const shared = new Map<number, JsonValue>([[0, { code: '482910' }], [1, { last: '482910' }]]);
    expect(matchesToolOutputLeaf('482910', shared, bindOptions('verify'))).toBe(false);
  });
});
