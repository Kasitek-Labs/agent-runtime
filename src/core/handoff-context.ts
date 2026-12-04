import {
  groupAtomicTurns,
  estimateMessageTokens,
} from "../context/index.js";
import type { ContextFork, Message, RunInput, RunState } from "../contracts/index.js";

function summarize(messages: readonly Message[], maxTokens = 800): string {
  const lines: string[] = ["[Conversation handed off]"];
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
  /** Summarize `all` when the conversation exceeds this token estimate. */
  maxTokens?: number;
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
