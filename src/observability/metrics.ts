export interface RuntimeMetricCounters {
  runsStarted: number;
  runsCompleted: number;
  runsFailed: number;
  modelCalls: number;
  toolCalls: number;
  approvalsRequested: number;
}

export class RuntimeMetrics {
  readonly counters: RuntimeMetricCounters = {
    runsStarted: 0,
    runsCompleted: 0,
    runsFailed: 0,
    modelCalls: 0,
    toolCalls: 0,
    approvalsRequested: 0,
  };

  inc(name: keyof RuntimeMetricCounters, delta = 1): void {
    this.counters[name] += delta;
  }

  snapshot(): RuntimeMetricCounters {
    return { ...this.counters };
  }
}
