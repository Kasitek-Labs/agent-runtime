export const AGENT_RUN_WORKFLOW = "AgentRunWorkflow";
export const AGENT_COMPACTION_WORKFLOW = "AgentCompactionWorkflow";

export function restateServiceName(name: string, prefix = process.env.RESTATE_SERVICE_PREFIX ?? ""): string {
  const clean = prefix.trim();
  return clean ? `${clean}_${name}` : name;
}
