/** Project tools declare mutation and platform scope; the harness owns dispatch and accounting. */

import type { Tool, ToolExecutionOptions } from 'ai';
import type { StepExecutorContext } from './executor.ts';
import type { AgentTool } from '../types.ts';
import { TestError } from '../internal/errors.ts';
import { AgentError } from './error.ts';

/** Cross-realm identity marker for defined tools. */
const DEFINED_TOOL_MARKER = Symbol.for('e2e.defined-tool.v1');

export interface ToolAnnotations {
  /**
   * Whether executing the tool can change application state. A mutating tool
   * consumes an action-budget slot and runs on the action queue. Replay
   * re-runs recorded project tools when their output matches, or differs only
   * in the fields later actions use, and hands off as a gap otherwise.
   */
  readonly mutates: boolean;
  /**
   * Platforms this tool is offered on; absent means every platform. A suite
   * that mixes targets of different platforms keeps a gesture tool off the
   * platforms that cannot honor it by declaring this, not by splitting
   * configs.
   */
  readonly platforms?: readonly string[];
}

export interface DefinedTool {
  readonly tool: Tool;
  readonly annotations: ToolAnnotations;
}

/** Attaches required semantics to an AI SDK tool. */
export function defineTool(tool: Tool, annotations: ToolAnnotations): DefinedTool {
  if (typeof tool !== 'object' || tool === null || typeof tool.execute !== 'function') {
    throw new TestError('INVALID_ARGUMENT', 'defineTool requires an AI SDK tool with an execute function');
  }
  if (annotations === undefined || typeof annotations !== 'object') {
    throw new TestError('INVALID_ARGUMENT', 'defineTool requires annotations: { mutates }');
  }
  if (typeof annotations.mutates !== 'boolean') {
    throw new TestError('INVALID_ARGUMENT', 'annotations.mutates must be a boolean');
  }
  if (
    annotations.platforms !== undefined &&
    (!Array.isArray(annotations.platforms) ||
      annotations.platforms.length === 0 ||
      annotations.platforms.some((platform) => typeof platform !== 'string' || platform === ''))
  ) {
    throw new TestError(
      'INVALID_ARGUMENT',
      'annotations.platforms must be a non-empty array of platform names when present',
    );
  }
  const defined: DefinedTool = {
    tool,
    annotations: {
      mutates: annotations.mutates,
      ...(annotations.platforms === undefined ? {} : { platforms: [...annotations.platforms] }),
    },
  };
  Object.defineProperty(defined, DEFINED_TOOL_MARKER, { value: true });
  return Object.freeze(defined);
}

/** True when a defined tool is offered on the given platform. */
export function toolAppliesTo(defined: Pick<DefinedTool, 'annotations'>, platform: string): boolean {
  return defined.annotations.platforms === undefined || defined.annotations.platforms.includes(platform);
}

/** True when a value came through `defineTool`, from this or another realm. */
export function isDefinedTool(value: unknown): value is DefinedTool {
  return typeof value === 'object' && value !== null && DEFINED_TOOL_MARKER in value;
}

/**
 * The harness capabilities a project tool reaches through `getToolContext`:
 * observing the screen and reading rendered node properties (read-only
 * tools only), and keeping a screenshot artifact of the step.
 */
export type ToolContext = Pick<StepExecutorContext, 'observe' | 'read' | 'attachScreenshot'>;

/** The capabilities the built-in agent supplied to the running tool. */
export function getToolContext(options: object): ToolContext {
  const context = (options as { [TOOL_CONTEXT]?: ToolContext })[TOOL_CONTEXT];
  if (context === undefined || typeof context.observe !== 'function') {
    throw new TestError('INVALID_ARGUMENT', 'this tool needs the observation context the built-in agent supplies');
  }
  return {
    observe: context.observe,
    read: typeof context.read === 'function' ? context.read : async () => {
      throw new AgentError('POLICY_DENIED', 'this tool host cannot read node properties');
    },
    attachScreenshot: context.attachScreenshot,
  };
}

const TOOL_CONTEXT = Symbol.for('e2e.tool-context.v1');

/** Carries harness capabilities alongside SDK options without replacing the project's SDK context. */
export function withToolContext(options: ToolExecutionOptions<unknown>, context: ToolContext): ToolExecutionOptions<unknown> {
  return Object.assign({}, options, { [TOOL_CONTEXT]: context });
}

/**
 * Runs a project tool's `execute` with the step's tool context, as the model
 * loop and a trace replay both do. A mutating tool may neither observe nor
 * read node properties.
 */
export function executeProjectTool(
  defined: AgentTool,
  input: unknown,
  options: ToolExecutionOptions<unknown>,
  context: ToolContext,
): unknown {
  const { mutates } = defined.annotations;
  // Config resolution admitted only `defineTool` values, whose tool has an execute function.
  const tool = defined.tool as Tool;
  return tool.execute!(input as never, withToolContext(options, {
    observe: (observeOptions) => {
      if (mutates) {
        throw new AgentError('POLICY_DENIED', 'only read-only tools may request observations; observe in a separate tool call');
      }
      return context.observe(observeOptions);
    },
    attachScreenshot: (pixels, label) => context.attachScreenshot(pixels, label),
    read: (target, readOptions) => {
      if (mutates) throw new AgentError('POLICY_DENIED', 'only read-only tools may read node properties');
      return context.read(target, readOptions);
    },
  }));
}
