import type {
  KnowledgePort,
  KnowledgeQuery,
  KnowledgeSnippet,
  MemoryEntry,
  MemoryPort,
  MemoryQuery,
} from "../../contracts/index.js";

// Keep local helper structural type compatible without adding extra contract exports
type SeedSnippet = Omit<KnowledgeSnippet, "id"> & { id?: string };

function scoreRelevance(text: string, queryText: string): number {
  const terms = queryText
    .toLowerCase()
    .split(/\W+/)
    .filter((t) => t.length >= 2);
  if (terms.length === 0) return 1;
  const hay = text.toLowerCase();
  let hits = 0;
  for (const term of terms) {
    if (hay.includes(term)) hits += 1;
  }
  return hits;
}

export class InMemoryMemoryAdapter implements MemoryPort {
  readonly id = "in-memory-memory";
  private readonly entries: MemoryEntry[] = [];

  constructor(initialEntries: readonly MemoryEntry[] = []) {
    this.entries.push(...initialEntries.map((e) => structuredClone(e)));
  }

  async read(query: MemoryQuery): Promise<readonly MemoryEntry[]> {
    const limit = query.limit ?? 5;
    const candidates = this.entries.filter((entry) => {
      if (entry.tenantId && query.identity.tenantId && entry.tenantId !== query.identity.tenantId) {
        return false;
      }
      if (entry.principalId && entry.principalId !== query.identity.principalId) {
        return false;
      }
      return true;
    });

    return candidates
      .map((entry) => ({
        entry,
        score: scoreRelevance(`${entry.key ?? ""} ${entry.content}`, query.queryText),
      }))
      .filter((item) => item.score > 0 || candidates.length <= limit)
      .sort((a, b) => b.score - a.score || b.entry.createdAtMs - a.entry.createdAtMs)
      .slice(0, limit)
      .map((item) => structuredClone(item.entry));
  }

  async write(entry: Omit<MemoryEntry, "id" | "createdAtMs">): Promise<MemoryEntry> {
    const created: MemoryEntry = {
      ...structuredClone(entry),
      id: crypto.randomUUID(),
      createdAtMs: Date.now(),
    };
    this.entries.push(created);
    return structuredClone(created);
  }

  all(): readonly MemoryEntry[] {
    return this.entries.map((e) => structuredClone(e));
  }
}

export class InMemoryKnowledgeAdapter implements KnowledgePort {
  readonly id = "in-memory-knowledge";
  private readonly snippets: KnowledgeSnippet[] = [];

  constructor(initialSnippets: readonly SeedSnippet[] = []) {
    for (const s of initialSnippets) {
      this.snippets.push({
        id: s.id ?? crypto.randomUUID(),
        source: s.source,
        content: s.content,
        score: s.score,
        metadata: s.metadata ? structuredClone(s.metadata) : undefined,
      });
    }
  }

  add(snippet: SeedSnippet): KnowledgeSnippet {
    const stored: KnowledgeSnippet = {
      id: snippet.id ?? crypto.randomUUID(),
      source: snippet.source,
      content: snippet.content,
      score: snippet.score,
      metadata: snippet.metadata ? structuredClone(snippet.metadata) : undefined,
    };
    this.snippets.push(stored);
    return stored;
  }

  async retrieve(query: KnowledgeQuery): Promise<readonly KnowledgeSnippet[]> {
    const limit = query.limit ?? 5;
    return this.snippets
      .map((snippet) => ({
        snippet,
        relevance: scoreRelevance(`${snippet.source} ${snippet.content}`, query.queryText),
      }))
      .filter((item) => item.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit)
      .map((item) => ({
        ...structuredClone(item.snippet),
        score: item.relevance,
      }));
  }
}

export function createInMemoryMemoryAdapter(
  initialEntries?: readonly MemoryEntry[],
): InMemoryMemoryAdapter {
  return new InMemoryMemoryAdapter(initialEntries);
}

export function createInMemoryKnowledgeAdapter(
  initialSnippets?: readonly SeedSnippet[],
): InMemoryKnowledgeAdapter {
  return new InMemoryKnowledgeAdapter(initialSnippets);
}
