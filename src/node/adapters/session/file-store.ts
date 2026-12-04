import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  AgentMessage,
  AgentSessionDescriptor,
  AgentSessionStore,
  ConversationRecord,
  ConversationStore,
  RunState,
} from "../../../contracts/index.js";

interface SessionFile {
  schemaVersion: 1;
  sessions: Record<string, AgentSessionDescriptor>;
  messages: Record<string, AgentMessage[]>;
  states: Record<string, RunState>;
  conversations: Record<string, ConversationRecord>;
}

function emptyFile(): SessionFile {
  return {
    schemaVersion: 1,
    sessions: {},
    messages: {},
    states: {},
    conversations: {},
  };
}

const fileLocks = new Map<string, Promise<void>>();

async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = resolve(filePath);
  const previous = fileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  fileLocks.set(key, previous.then(() => gate));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function readJson(filePath: string): Promise<SessionFile> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SessionFile>;
    if (parsed.schemaVersion !== 1) {
      throw new Error(`Unsupported store schema ${String(parsed.schemaVersion)}`);
    }
    return {
      ...emptyFile(),
      ...parsed,
      sessions: parsed.sessions ?? {},
      messages: parsed.messages ?? {},
      states: parsed.states ?? {},
      conversations: parsed.conversations ?? {},
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFile();
    throw error;
  }
}

async function writeJson(filePath: string, data: SessionFile): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await rename(tmp, filePath);
}

/**
 * File-backed durable store for embedded/local deployments and server reference
 * implementations. One JSON document per store; writes are atomic renames and
 * serialized per path so a restart sees a consistent snapshot.
 */
export class FileAgentSessionStore implements AgentSessionStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private async mutate(fn: (data: SessionFile) => void): Promise<void> {
    await withFileLock(this.filePath, async () => {
      const data = await readJson(this.filePath);
      fn(data);
      await writeJson(this.filePath, data);
    });
  }

  private async snapshot(): Promise<SessionFile> {
    return withFileLock(this.filePath, () => readJson(this.filePath));
  }

  async create(descriptor: AgentSessionDescriptor): Promise<void> {
    await this.mutate((data) => {
      data.sessions[descriptor.sessionId] = structuredClone(descriptor);
      data.messages[descriptor.sessionId] ??= [];
    });
  }

  async get(sessionId: string): Promise<AgentSessionDescriptor | undefined> {
    return (await this.snapshot()).sessions[sessionId];
  }

  async update(descriptor: AgentSessionDescriptor): Promise<void> {
    await this.mutate((data) => {
      data.sessions[descriptor.sessionId] = structuredClone(descriptor);
    });
  }

  async appendMessage(sessionId: string, message: AgentMessage): Promise<void> {
    await this.mutate((data) => {
      const list = (data.messages[sessionId] ??= []);
      if (!list.some((entry) => entry.id === message.id)) {
        list.push(structuredClone(message));
      }
    });
  }

  async listMessages(sessionId: string): Promise<readonly AgentMessage[]> {
    return (await this.snapshot()).messages[sessionId] ?? [];
  }

  async list(owner?: {
    rootSessionId?: string;
    parentSessionId?: string;
  }): Promise<readonly AgentSessionDescriptor[]> {
    const data = await this.snapshot();
    return Object.values(data.sessions).filter((descriptor) => {
      if (owner?.rootSessionId && descriptor.rootSessionId !== owner.rootSessionId) {
        return false;
      }
      if (owner?.parentSessionId && descriptor.parentSessionId !== owner.parentSessionId) {
        return false;
      }
      return true;
    });
  }

  async saveState(sessionId: string, state: RunState): Promise<void> {
    await this.mutate((data) => {
      data.states[sessionId] = structuredClone(state);
    });
  }

  async loadState(sessionId: string): Promise<RunState | undefined> {
    return (await this.snapshot()).states[sessionId];
  }

  async close(sessionId: string): Promise<void> {
    await this.mutate((data) => {
      const descriptor = data.sessions[sessionId];
      if (descriptor) {
        descriptor.status = "closed";
        descriptor.updatedAtMs = Date.now();
      }
    });
  }
}

export class FileConversationStore implements ConversationStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async get(conversationId: string): Promise<ConversationRecord | undefined> {
    return withFileLock(
      this.filePath,
      async () => (await readJson(this.filePath)).conversations[conversationId],
    );
  }

  async put(record: ConversationRecord): Promise<void> {
    await withFileLock(this.filePath, async () => {
      const data = await readJson(this.filePath);
      data.conversations[record.conversationId] = structuredClone(record);
      await writeJson(this.filePath, data);
    });
  }
}
