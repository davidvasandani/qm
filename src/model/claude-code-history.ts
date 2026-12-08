import type { LRUCache } from "lru-cache";
import { hashId } from "../util/crypto.ts";
import { currentVersions } from "../sessions/message-revisions.ts";
import { isAgentReply, isUserItem } from "../sessions/items.ts";
import type { SessionStore } from "../sessions/session-store.ts";

const PAGE_SIZE = 128;

export async function* claudeCodeHistory(
  sessions: SessionStore,
  sessionId: string,
  beforeSeq?: number,
  signal?: AbortSignal,
) {
  for (;;) {
    signal?.throwIfAborted();
    const page = await sessions.getItems(sessionId, {
      messagesOnly: true,
      transcript: true,
      limit: PAGE_SIZE,
      beforeSeq,
    });
    const messages = page.filter((item) => !item.hidden && (isUserItem(item) || isAgentReply(item)));
    if (messages.length) {
      signal?.throwIfAborted();
      const revisions = await currentVersions(sessions, sessionId, messages);
      for (const item of messages.reverse()) {
        yield {
          role: isUserItem(item) ? ("user" as const) : ("assistant" as const),
          text: revisions.get(item.seq)?.text ?? item.text,
        };
      }
    }
    if (page.length < PAGE_SIZE) return;
    beforeSeq = page[0]!.seq;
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

type HistoryVerdict = "clean" | "flagged" | "oversize" | "unavailable";

export async function screenClaudeCodeHistory(
  messages: readonly string[],
  policyKey: string,
  cache: LRUCache<string, boolean> | undefined,
  classify: (messages: readonly string[]) => Promise<HistoryVerdict>,
  maxChars = Number.POSITIVE_INFINITY,
  maxSplits = 6,
): Promise<{ allowed: readonly string[]; unavailable: boolean; truncated?: true }> {
  let unavailable = false;
  let truncated = false;
  let splitsRemaining = maxSplits;
  async function check(batch: readonly string[]): Promise<HistoryVerdict> {
    const key = hashId([policyKey, JSON.stringify(batch)], 64);
    const known = cache?.get(key);
    if (known !== undefined) return known ? "clean" : "flagged";
    const verdict = await classify(batch);
    if (verdict === "unavailable") unavailable = true;
    if (verdict === "clean" || verdict === "flagged") cache?.set(key, verdict === "clean");
    return verdict;
  }

  async function review(batch: readonly string[]): Promise<readonly string[]> {
    if (!batch.length || unavailable) return [];
    const verdict = await check(batch);
    if (verdict === "clean") return batch;
    if (unavailable || batch.length === 1) return [];
    if (splitsRemaining === 0) {
      if (maxSplits > 0) truncated = true;
      return [];
    }
    splitsRemaining--;
    const midpoint = Math.ceil(batch.length / 2);
    const right = await review(batch.slice(midpoint));
    const left = await review(batch.slice(0, midpoint));
    if (!left.length) return right;
    if (!right.length) return left;

    const combined = [...left, ...right];
    if (combined.length < batch.length && (await check(combined)) === "clean") return combined;
    return left.length > right.length ? left : right;
  }

  let start = messages.length;
  let chars = 0;
  while (start > 0) {
    const next = messages[start - 1]!.length + (start === messages.length ? 0 : 1);
    if (chars + next > maxChars) break;
    chars += next;
    start--;
  }
  const allowed = await review(messages.slice(start));
  return { allowed, unavailable, ...(truncated ? { truncated: true as const } : {}) };
}
