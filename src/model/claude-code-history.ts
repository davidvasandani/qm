import type { LRUCache } from "lru-cache";
import { withAbort } from "../util/async.ts";
import { hashId } from "../util/crypto.ts";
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
    for (const item of page.toReversed()) {
      if (!item.hidden && (isUserItem(item) || isAgentReply(item))) {
        yield {
          role: isUserItem(item) ? ("user" as const) : ("assistant" as const),
          text: item.text,
        };
      }
    }
    if (page.length < PAGE_SIZE) return;
    beforeSeq = page[0]!.seq;
  }
}

type HistoryVerdict = "clean" | "flagged" | "oversize" | "unavailable";

export async function screenClaudeCodeHistory(
  messages: readonly string[],
  policyKey: string,
  cache: LRUCache<string, boolean>,
  classify: (messages: readonly string[], signal?: AbortSignal) => Promise<HistoryVerdict>,
  maxChars = Number.POSITIVE_INFINITY,
): Promise<{ allowed: readonly string[]; unavailable: boolean }> {
  let unavailable = false;
  let splitsRemaining = 6;
  let splitDeadline: AbortSignal | undefined;
  async function check(batch: readonly string[]): Promise<HistoryVerdict> {
    const key = hashId([policyKey, JSON.stringify(batch)], 64);
    const known = cache.get(key);
    if (known !== undefined) return known ? "clean" : "flagged";
    let verdict: HistoryVerdict;
    try {
      verdict = await withAbort(() => classify(batch, splitDeadline), splitDeadline);
    } catch (error) {
      if (!splitDeadline?.aborted) throw error;
      return "oversize";
    }
    if (verdict === "unavailable") unavailable = true;
    if (verdict === "clean" || verdict === "flagged") cache.set(key, verdict === "clean");
    return verdict;
  }

  async function review(batch: readonly string[]): Promise<readonly string[]> {
    if (!batch.length || unavailable || splitDeadline?.aborted) return [];
    const verdict = await check(batch);
    if (verdict === "clean") return batch;
    if (unavailable || batch.length === 1 || splitsRemaining === 0) return [];
    splitsRemaining--;
    splitDeadline ??= AbortSignal.timeout(2_000);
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
  return { allowed, unavailable };
}
