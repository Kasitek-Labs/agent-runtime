import {
  groupAtomicTurns,
  estimateMessageTokens,
} from "../context/index.js";
import type { ContextFork, Message, RunInput, RunState } from "../contracts/index.js";

function summarize(messages: readonly Message[], maxTokens = 800): string {
  const lines: string[] = ["[Session handed off]"];
  for (const message of messages) {
    const text =
      message.role === "tool"
        ? `Tool(${message.toolName}): ${typeof message.content === "string" ? message.content : JSON.stringify(message.content)}`
        : message.role === "assistant" && message.toolCalls?.length
          ? `Assistant called ${message.toolCalls.map((call) => call.name).join(", ")}`
          : `${message.role}: ${message.content}`;
    lines.push(text.slice(0, 400));
    if (estimateMessageTokens({ role: "user", content: lines.join("\n") }) > maxTokens) break;
  }
  return lines.join("\n");
}

/**
 * Build the target input for a handoff. This is pure so the server can use it
 * when it starts the target agent's next run.
 */
export interface HandoffInputOptions {
  /** Summarize `all` when the session exceeds this token estimate. */
  maxTokens?: number;
}

export interface FilteredHandoffOptions {
  fromAgentId?: string;
  toAgentId?: string;
  contextMode?: "filtered" | "full";
}

/**
 * Filter prior session messages across an agent handoff boundary so the
 * receiving agent does not see another agent's raw tool_call/tool pairs
 * unless `contextMode: "full"` is explicitly requested.
 */
export function buildFilteredHandoffMessages(
  messages: readonly Message[],
  options: FilteredHandoffOptions = {},
): Message[] {
  if (options.contextMode === "full") {
    return structuredClone([...messages]);
  }
  const out: Message[] = [];
  for (const message of messages) {
    if (message.role === "tool") continue;
    if (message.role === "assistant") {
      if (!message.content?.trim()) continue;
      const clone: Message = {
        ...(message.id ? { id: message.id } : {}),
        role: "assistant",
        content: message.content,
        ...(message.parts ? { parts: structuredClone(message.parts) } : {}),
      };
      out.push(clone);
      continue;
    }
    out.push(structuredClone(message));
  }
  if (options.fromAgentId || options.toAgentId) {
    const from = options.fromAgentId ?? "previous agent";
    const to = options.toAgentId ?? "current agent";
    out.push({
      role: "system",
      content: `[Session handed off from ${from} to ${to}]`,
    });
  }
  return out;
}

export function buildHandoffInput(
  state: RunState,
  context: ContextFork,
  options: HandoffInputOptions = {},
): RunInput {
  const maxTokens = options.maxTokens ?? 8_000;
  if (context.mode === "none") return { messages: [] };
  if (context.mode === "all") {
    const totalTokens = state.messages.reduce(
      (sum, message) => sum + estimateMessageTokens(message),
      0,
    );
    if (totalTokens > maxTokens) {
      return {
        messages: [{ role: "user", content: summarize(state.messages, maxTokens) }],
      };
    }
    return { messages: structuredClone(state.messages) };
  }

  if (context.mode === "lastN") {
    const groups = groupAtomicTurns(state.messages);
    const selected: Message[][] = [];
    let userTurns = 0;
    for (let index = groups.length - 1; index >= 0; index -= 1) {
      const group = groups[index]!;
      selected.push(group);
      if (group.some((message) => message.role === "user")) {
        userTurns += 1;
        if (userTurns >= context.turns) break;
      }
    }
    return { messages: selected.reverse().flat() };
  }

  return {
    messages: [
      {
        role: "user",
        content: summarize(state.messages),
      },
    ],
  };
}
