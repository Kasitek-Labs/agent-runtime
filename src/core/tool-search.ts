import type {
  JsonObject,
  ToolDefinition,
  ToolExecutionContext,
} from "../contracts/index.js";
import { authorizeTool } from "../policy/policy-engine.js";

export interface ToolSearchOptions {
  name?: string;
  defaultLimit?: number;
  maxLimit?: number;
  maxLoadedTools?: number;
}

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 10;

type SearchIntent = "read" | "write" | "delete" | "cleanup" | "unknown";

const READ_ACTIONS = new Set([
  "list",
  "search",
  "get",
  "read",
  "find",
  "browse",
  "count",
  "inspect",
  "show",
]);
const WRITE_ACTIONS = new Set([
  "create",
  "add",
  "save",
  "update",
  "edit",
  "move",
  "rename",
  "set",
  "complete",
  "reopen",
  "schedule",
  "ensure",
  "promote",
  "append",
  "restore",
  "bulk",
]);
const DELETE_ACTIONS = new Set([
  "delete",
  "remove",
  "trash",
  "archive",
  "purge",
  "cancel",
  "stop",
]);

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function tokens(value: string): string[] {
  return normalize(value).split(/\s+/).filter(Boolean);
}

function classifyIntent(query: string): SearchIntent {
  const normalized = normalize(query);
  if (/\b(clean ?up|cleanup|organize|tidy|audit|review)\b/.test(normalized)) {
    return "cleanup";
  }
  if (/\b(delete|remove|trash|archive|purge)\b/.test(normalized)) {
    return "delete";
  }
  if (/\b(create|add|save|update|edit|move|rename|set|schedule|complete|reopen)\b/.test(normalized)) {
    return "write";
  }
  if (/\b(list|show|find|search|get|read|count|how many|browse|inspect)\b/.test(normalized)) {
    return "read";
  }
  return "unknown";
}

function toolAction(toolName: string): string | undefined {
  const afterPrefix = toolName.includes("__")
    ? toolName.split("__").slice(1).join("__")
    : toolName;
  const words = afterPrefix.split("_").filter(Boolean);
  for (const word of words) {
    if (READ_ACTIONS.has(word) || WRITE_ACTIONS.has(word) || DELETE_ACTIONS.has(word)) {
      return word;
    }
  }
  return words[0];
}

function intentBoost(action: string | undefined, intent: SearchIntent): number {
  if (!action) return 0;
  const read = READ_ACTIONS.has(action);
  const write = WRITE_ACTIONS.has(action);
  const remove = DELETE_ACTIONS.has(action);
  switch (intent) {
    case "read":
      return read ? 120 : remove ? -40 : write ? -20 : 0;
    case "cleanup":
      return read ? 120 : remove ? 100 : write ? 40 : 0;
    case "delete":
      return remove ? 120 : read ? 40 : write ? -20 : 0;
    case "write":
      return write ? 120 : read ? 40 : remove ? -20 : 0;
    case "unknown":
      return read ? 20 : 0;
  }
}

function scoreTool(
  tool: ToolDefinition,
  query: string,
  queryTokens: readonly string[],
  intent: SearchIntent,
): number {
  const name = normalize(tool.name);
  const description = normalize(tool.description);
  const normalizedQuery = normalize(query);
  let score = 0;

  if (!normalizedQuery) {
    return 1;
  }
  if (name === normalizedQuery) {
    score += 1_000;
  } else if (name.startsWith(normalizedQuery)) {
    score += 500;
  } else if (name.includes(normalizedQuery)) {
    score += 300;
  }

  for (const token of queryTokens) {
    if (name.includes(token)) score += 80;
    if (description.includes(token)) score += 20;
  }

  if (score > 0) {
    score += intentBoost(toolAction(tool.name), intent);
  }

  if (score <= 0) return 0;

  // Prefer shorter, more specific names when scores are otherwise equal.
  return score - name.length * 0.01;
}

export function searchToolCatalog(
  catalog: readonly ToolDefinition[],
  query: string,
  identity: ToolExecutionContext["identity"],
  limit = DEFAULT_LIMIT,
): ToolDefinition[] {
  const cappedLimit = Math.min(Math.max(Math.floor(limit), 1), MAX_LIMIT);
  const queryTokens = tokens(query);
  const intent = classifyIntent(query);
  const authorized = catalog.filter((tool) => authorizeTool(tool, identity).authorized);
  return authorized
    .map((tool) => ({ tool, score: scoreTool(tool, query, queryTokens, intent) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, cappedLimit)
    .map((entry) => entry.tool);
}

function compactDescription(description: string): string {
  const firstLine = description.split("\n")[0]?.trim() || description.trim();
  return firstLine.length > 180 ? `${firstLine.slice(0, 177)}...` : firstLine;
}

/**
 * Built-in discovery tool for agents with a `toolCatalog`.
 *
 * The tool returns compact references and registers the full definitions for
 * the next model turn. The model then calls the real namespaced tool directly.
 */
export function createToolSearchTool(
  catalog: readonly ToolDefinition[],
  options: ToolSearchOptions = {},
): ToolDefinition {
  const name = options.name ?? "search_tools";
  const defaultLimit = options.defaultLimit ?? DEFAULT_LIMIT;
  const maxLimit = options.maxLimit ?? MAX_LIMIT;

  return {
    name,
    source: "builtin",
    risk: "read",
    displayName: "Search tools",
    description:
      "Search the tool catalog for tools that can help with the current task. " +
      "Returns matching tool names and makes them callable on the next turn. " +
      "Use short action + object queries (for example: \"list linear projects\", \"search stash items\"). " +
      "If you need to inspect existing data, search for list, search, or get tools. " +
      "Do not guess tool names; search first.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Short keyword query describing the capability you need.",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: maxLimit,
          description: `Maximum number of tools to load (default ${defaultLimit}, max ${maxLimit}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(args: JsonObject, ctx: ToolExecutionContext) {
      const query = String(args.query ?? "").trim();
      const requested = Number(args.limit ?? defaultLimit);
      const limit = Number.isFinite(requested) ? requested : defaultLimit;
      const matches = searchToolCatalog(catalog, query, ctx.identity, limit);
      ctx.onEvent?.({
        type: "tool.search",
        runId: ctx.runId,
        turn: ctx.turn,
        query,
        matches: matches.map((tool) => tool.name),
      });
      const loaded = ctx.registerTools?.(matches) ?? matches.map((tool) => tool.name);
      const loadedNames = new Set(loaded);
      const skipped = matches
        .map((tool) => tool.name)
        .filter((name) => !loadedNames.has(name));
      return {
        tools: matches.map((tool) => ({
          name: tool.name,
          description: compactDescription(tool.description),
        })),
        loaded: [...loaded],
        ...(matches.length === 0
          ? { note: "No tools matched. Try broader keywords." }
          : skipped.length === 0
            ? { note: "These tools are now callable. Use the exact names." }
            : {
                note:
                  "Some tools could not be loaded because the session tool limit was reached. " +
                  "Use a narrower query or call the loaded tools first.",
              }),
        ...(skipped.length > 0 ? { skipped } : {}),
      };
    },
  };
}
