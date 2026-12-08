import type { JsonObject, JsonValue } from "./json.js";
import type { ToolCallRequest } from "./types.js";

/**
 * Some OpenAI-compatible providers return tool calls as plain text using a
 * DeepSeek-style DSML markup block instead of structured `tool_calls`. The
 * markup is often obfuscated with zero-width spaces and full-width bars, so
 * normalize those before parsing.
 */
const ZERO_WIDTH = /[\u200B\u200C\u200D\uFEFF]/g;
const FULLWIDTH_BAR = /\uFF5C/g;
const TAG = String.raw`<\s*\|\s*DSML\s*\|\s*`;
const CLOSE = String.raw`<\s*\/\s*\|\s*DSML\s*\|\s*`;

export interface DsmlParseResult {
  content: string;
  toolCalls: ToolCallRequest[];
}

function normalizeMarkup(input: string): string {
  return input.replace(ZERO_WIDTH, "").replace(FULLWIDTH_BAR, "|");
}

function stableHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function parseParameterValue(raw: string, isString: boolean | undefined): JsonValue {
  const value = raw.trim();
  if (isString === true) return value;
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return value;
  }
}

/**
 * Extract DSML tool-call blocks from assistant text. Returns the remaining
 * visible text with the blocks removed and normalized call IDs so replaying
 * the same model output produces the same transcript.
 */
export function parseDsmlToolCalls(content: string): DsmlParseResult {
  if (!content || !content.includes("DSML")) {
    return { content, toolCalls: [] };
  }
  const normalized = normalizeMarkup(content);
  const blockPattern = `${TAG}(calls|tool_calls|function_calls)\\s*>[\\s\\S]*?${CLOSE}\\1\\s*>`;
  const blockRe = new RegExp(blockPattern, "gi");
  const toolCalls: ToolCallRequest[] = [];

  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(normalized))) {
    const invokeRe = new RegExp(
      `${TAG}invoke\\s+name\\s*=\\s*"([^"]+)"\\s*>([\\s\\S]*?)${CLOSE}invoke\\s*>`,
      "gi",
    );
    let invoke: RegExpExecArray | null;
    while ((invoke = invokeRe.exec(block[0]))) {
      const name = invoke[1]!;
      const body = invoke[2]!;
      const arguments_: Record<string, JsonValue> = {};
      const parameterRe = new RegExp(
        `${TAG}parameter\\s+name\\s*=\\s*"([^"]+)"(?:\\s+string\\s*=\\s*"(true|false)")?\\s*>([\\s\\S]*?)${CLOSE}parameter\\s*>`,
        "gi",
      );
      let parameter: RegExpExecArray | null;
      while ((parameter = parameterRe.exec(body))) {
        arguments_[parameter[1]!] = parseParameterValue(
          parameter[3]!,
          parameter[2] === undefined ? undefined : parameter[2] === "true",
        );
      }
      const serialized = JSON.stringify(arguments_);
      toolCalls.push({
        callId: `call_dsml_${stableHash(`${name}:${serialized}:${toolCalls.length}`)}`,
        name,
        arguments: arguments_ as JsonObject,
      });
    }
  }

  if (toolCalls.length === 0) {
    return { content, toolCalls: [] };
  }

  blockRe.lastIndex = 0;
  const cleaned = normalized
    .replace(blockRe, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { content: cleaned, toolCalls };
}
