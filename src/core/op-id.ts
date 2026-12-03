export function buildModelOpId(runId: string, turn: number): string {
  return `${runId}:t${turn}:model`;
}

export function buildToolOpId(
  runId: string,
  turn: number,
  actionIndex: number,
  callId: string,
): string {
  return `${runId}:t${turn}:tool:${actionIndex}:${callId}`;
}

export function buildApprovalOpId(
  runId: string,
  turn: number,
  actionIndex: number,
  callId: string,
): string {
  return `${runId}:t${turn}:approval:${actionIndex}:${callId}`;
}
