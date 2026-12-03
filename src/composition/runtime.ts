import { LocalExecutionAdapter } from "../adapters/execution/local.js";
import type {
  AgentDefinition,
  ApprovalDecision,
  ExecutionAdapter,
  ModelProviderPort,
  RunEvent,
  RunIdentity,
  RunInput,
  RunOutcome,
  RunState,
} from "../contracts/index.js";
import { executeAgentRun } from "../core/index.js";

export interface AgentRuntimeConfig {
  model: ModelProviderPort;
  executionAdapter?: ExecutionAdapter;
  defaultIdentity?: RunIdentity;
}

export interface RunOptions {
  identity?: RunIdentity;
  model?: ModelProviderPort;
  executionAdapter?: ExecutionAdapter;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
}

export interface ResumeOptions extends RunOptions {
  approvalDecision?: ApprovalDecision;
}

export interface RunStream extends AsyncIterable<RunEvent> {
  readonly result: Promise<RunOutcome>;
}

class AsyncEventStream implements RunStream {
  private readonly queue: RunEvent[] = [];
  private waiter: ((done: boolean) => void) | undefined;
  private finished = false;
  readonly result: Promise<RunOutcome>;

  constructor(executor: (emit: (event: RunEvent) => void) => Promise<RunOutcome>) {
    this.result = executor((event) => {
      this.push(event);
    }).finally(() => {
      this.close();
    });
  }

  private push(event: RunEvent): void {
    if (this.finished) return;
    this.queue.push(event);
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(false);
    }
  }

  private close(): void {
    this.finished = true;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(true);
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RunEvent> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.finished) {
        return;
      }
      await new Promise<boolean>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

const DEFAULT_IDENTITY: RunIdentity = {
  principalId: "anonymous",
  grants: [],
};

export class AgentRuntime {
  private readonly defaultModel: ModelProviderPort;
  private readonly defaultExecutionAdapter: ExecutionAdapter;
  private readonly defaultIdentity: RunIdentity;

  constructor(config: AgentRuntimeConfig) {
    this.defaultModel = config.model;
    this.defaultExecutionAdapter = config.executionAdapter ?? new LocalExecutionAdapter();
    this.defaultIdentity = config.defaultIdentity ?? DEFAULT_IDENTITY;
  }

  run(agent: AgentDefinition, input: RunInput, options: RunOptions = {}): Promise<RunOutcome> {
    return executeAgentRun({
      agent,
      input,
      identity: options.identity ?? this.defaultIdentity,
      model: options.model ?? this.defaultModel,
      executionAdapter: options.executionAdapter ?? this.defaultExecutionAdapter,
      signal: options.signal,
      onEvent: options.onEvent,
    });
  }

  stream(agent: AgentDefinition, input: RunInput, options: RunOptions = {}): RunStream {
    return new AsyncEventStream((emit) =>
      executeAgentRun({
        agent,
        input,
        identity: options.identity ?? this.defaultIdentity,
        model: options.model ?? this.defaultModel,
        executionAdapter: options.executionAdapter ?? this.defaultExecutionAdapter,
        signal: options.signal,
        onEvent: (event) => {
          emit(event);
          options.onEvent?.(event);
        },
      }),
    );
  }

  resume(
    agent: AgentDefinition,
    state: RunState,
    options: ResumeOptions = {},
  ): Promise<RunOutcome> {
    return executeAgentRun({
      agent,
      input: { runId: state.runId },
      identity: options.identity ?? this.defaultIdentity,
      model: options.model ?? this.defaultModel,
      executionAdapter: options.executionAdapter ?? this.defaultExecutionAdapter,
      signal: options.signal,
      onEvent: options.onEvent,
      resumeFromState: state,
      approvalDecision: options.approvalDecision,
    });
  }
}

export function createAgentRuntime(config: AgentRuntimeConfig): AgentRuntime {
  return new AgentRuntime(config);
}

export function runAgent(
  agent: AgentDefinition,
  input: RunInput,
  config: AgentRuntimeConfig & RunOptions,
): Promise<RunOutcome> {
  const runtime = createAgentRuntime({
    model: config.model,
    executionAdapter: config.executionAdapter,
    defaultIdentity: config.identity ?? config.defaultIdentity,
  });
  return runtime.run(agent, input, {
    signal: config.signal,
    onEvent: config.onEvent,
  });
}

export function streamAgent(
  agent: AgentDefinition,
  input: RunInput,
  config: AgentRuntimeConfig & RunOptions,
): RunStream {
  const runtime = createAgentRuntime({
    model: config.model,
    executionAdapter: config.executionAdapter,
    defaultIdentity: config.identity ?? config.defaultIdentity,
  });
  return runtime.stream(agent, input, {
    signal: config.signal,
    onEvent: config.onEvent,
  });
}
