import type { Tenant } from "../tenants/context.ts";
import type { SessionStore } from "../sessions/session-store.ts";

const PAGE_SIZE = 128;
const PAGE_BYTES = 1024 * 1024;

export async function* claudeCodeHistory(
  sessions: Pick<SessionStore, "claudeCodeHistoryPage">,
  tenant: Tenant,
  sessionId: string,
  beforeSeq?: number,
  signal?: AbortSignal,
) {
  for (;;) {
    signal?.throwIfAborted();
    const page = await sessions.claudeCodeHistoryPage(tenant, sessionId, beforeSeq, PAGE_SIZE, PAGE_BYTES);
    if (!page.length) return;
    for (const message of page) yield { role: message.role, text: message.text };
    beforeSeq = page.at(-1)!.seq;
  }
}

export function claudeCodeHistoryPayload(messages: readonly string[], current: string): string {
  return JSON.stringify([
    { source: "claude-code-chat-history", content: messages.join("\n") },
    { source: "claude-code-current-message", content: current },
  ]);
}

export function claudeCodeHistoryEntryChars(message: string, needsSeparator: boolean): number {
  return JSON.stringify(message).length - 2 + (needsSeparator ? 2 : 0);
}

export function claudeCodeHistoryWindow(
  messages: readonly string[],
  current: string,
  maxChars: number,
): readonly string[] {
  let size = claudeCodeHistoryPayload([], current).length;
  let start = messages.length;
  while (start > 0) {
    const next = claudeCodeHistoryEntryChars(messages[start - 1]!, start !== messages.length);
    if (size + next > maxChars) break;
    size += next;
    start--;
  }
  return messages.slice(start);
}

type HistoryVerdict = "clean" | "flagged" | "oversize" | "unavailable" | "deferred";

export async function screenClaudeCodeHistory(
  messages: readonly string[],
  classify: (messages: readonly string[]) => Promise<HistoryVerdict>,
  maxChars = Number.POSITIVE_INFINITY,
  splitFlagged = true,
  parallelChecks = true,
): Promise<{ allowed: readonly string[]; unavailable: boolean; deferred?: true }> {
  let unavailable = false;
  let deferred = false;
  const verdicts = new Map<string, Promise<HistoryVerdict>>();
  function check(batch: readonly string[]): Promise<HistoryVerdict> {
    const key = JSON.stringify(batch);
    const known = verdicts.get(key);
    if (known) return known;
    const result = classify(batch).then((verdict) => {
      if (verdict === "unavailable") unavailable = true;
      if (verdict === "deferred") deferred = true;
      return verdict;
    });
    verdicts.set(key, result);
    return result;
  }

  async function review(batch: readonly string[], parallel = false): Promise<readonly string[]> {
    if (!batch.length || unavailable || deferred) return [];
    const verdict = await check(batch);
    if (verdict === "clean") return batch;
    if (unavailable || deferred || !splitFlagged || batch.length === 1) return [];
    const midpoint = Math.ceil(batch.length / 2);
    const newer = batch.slice(midpoint);
    const older = batch.slice(0, midpoint);
    const [right, left] =
      parallel && parallelChecks
        ? await Promise.all([review(newer), review(older)])
        : [await review(newer), await review(older)];
    if (!left.length) return right;
    if (!right.length) return left;

    const combined = [...left, ...right];
    if (!deferred && combined.length < batch.length && (await check(combined)) === "clean") return combined;
    return !deferred && left.length > right.length ? left : right;
  }

  let start = messages.length;
  let chars = 0;
  while (start > 0) {
    const next = messages[start - 1]!.length + (start === messages.length ? 0 : 1);
    if (chars + next > maxChars) break;
    chars += next;
    start--;
  }
  const allowed = await review(messages.slice(start), true);
  return { allowed, unavailable, ...(deferred ? { deferred: true as const } : {}) };
}
