import { ActionDispatcher, type ActionDispatcherOptions } from './action-dispatcher.ts';
import type { ExecutorBudgets, StepExecutorContext } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import { tokenUpperBound } from './model/adapter.ts';
import { ObservationFeed, type ObservationFeedOptions } from './observation-feed.ts';
import { OperationQueue } from './operation-queue.ts';
import { StepAccounting, type StepAccountingOptions } from './step-accounting.ts';

type StepExecutionOptions = {
  readonly accounting: StepAccountingOptions;
  readonly observation: Omit<ObservationFeedOptions, 'instructionBytes'>;
  readonly actions: ActionDispatcherOptions;
};

export type StepExecutionBindings = Pick<StepExecutorContext, 'budgets' | 'observe' | 'read' | 'actions'>;

/**
 * The dispatcher behind each step's budgets. The public `runTool` takes no
 * input, so an executor's contract stays as it was; the built-in agent's
 * project tools hand the input replay needs through `runProjectTool`.
 */
const dispatchers = new WeakMap<ExecutorBudgets, ActionDispatcher>();

/**
 * Runs a project tool through `budgets.runTool`, recording its `input` so a
 * trace replay can run it again. Budgets this module did not build run the
 * call without it, which records a replay-ending gap.
 */
export function runProjectTool<T>(
  budgets: ExecutorBudgets,
  call: { readonly name: string; readonly mutates: boolean; readonly input: unknown },
  body: () => Promise<T>,
): Promise<T> {
  const dispatcher = dispatchers.get(budgets);
  return dispatcher === undefined ? budgets.runTool({ name: call.name, mutates: call.mutates }, body) : dispatcher.runTool(call, body);
}

export type StepExecution = {
  accounting: StepAccounting;
  feed: ObservationFeed;
  bindings: StepExecutionBindings;
};

/** Builds the step machinery and the executor context methods it backs. */
export function createStepExecution(runtime: AgentContext, options: StepExecutionOptions): StepExecution {
  const accounting = new StepAccounting(runtime, options.accounting);
  // One queue for observations and actions alike: call order is what keeps
  // a batched turn from resolving two targets against one stale screen.
  const queue = new OperationQueue();
  const feed = new ObservationFeed(runtime, accounting, queue, {
    ...options.observation,
    instructionBytes: tokenUpperBound(options.actions.instruction),
  });
  const dispatcher = new ActionDispatcher(runtime, accounting, feed, queue, options.actions);
  const bindings: StepExecutionBindings = {
    budgets: {
      maxActions: accounting.maxActions,
      maxModelCalls: accounting.maxModelCalls,
      actionsUsed: () => accounting.metrics.actionSteps,
      remainingMs: () => accounting.remainingMs(),
      recordModelCall: (usage) => accounting.recordModelCall(usage),
      runTool: (call, body) => dispatcher.runTool({ name: call.name, mutates: call.mutates }, body),
    },
    observe: (observeOptions) => feed.observe(observeOptions),
    read: (target, readOptions) => feed.read(target, readOptions),
    actions: dispatcher.actions,
  };
  dispatchers.set(bindings.budgets, dispatcher);
  return { accounting, feed, bindings };
}
