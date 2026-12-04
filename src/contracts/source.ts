/**
 * Deterministic source for run IDs, message IDs, and timestamps.
 *
 * The default source uses wall-clock time and random UUIDs. Tests, replay
 * harnesses, and embedding hosts can inject a stable source.
 */
export interface RunSource {
  now(): number;
  id(prefix: string): string;
}

export const systemRunSource: RunSource = {
  now: () => Date.now(),
  id: (prefix: string) => `${prefix}_${crypto.randomUUID()}`,
};
