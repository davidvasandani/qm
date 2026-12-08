import type { LRUCache } from "lru-cache";
import { hashId } from "../util/crypto.ts";
import { isAgentReply, isUserItem } from "../sessions/items.ts";
import type { SessionStore } from "../sessions/session-store.ts";

const PAGE_SIZE = 128;

export async function* claudeCodeHistory(
  sessions: SessionStore,
  sessionId: string,
  policyKey: string,
  beforeSeq?: number,
) {
  for (;;) {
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
          needsScreening: item.body.claudeCodeScreenedPolicy !== policyKey,
        };
      }
    }
    if (page.length < PAGE_SIZE) return;
    beforeSeq = page[0]!.seq;
  }
}

type HistoryVerdict = "clean" | "flagged" | "oversize" | "unavailable";
const SCREENING_BATCH_SIZE = 16;

export async function screenClaudeCodeHistory(
  messages: readonly string[],
  policyKey: string,
  cache: LRUCache<string, boolean>,
  classify: (messages: readonly string[]) => Promise<HistoryVerdict>,
): Promise<{ allowed: ReadonlySet<string>; unavailable: boolean }> {
  const allowed = new Set<string>();
  let unavailable = false;
  const pending = messages.flatMap((message) => {
    const key = hashId([policyKey, message], 64);
    const known = cache.get(key);
    if (known === true) allowed.add(message);
    return known === undefined ? [{ message, key }] : [];
  });
  async function review(batch: typeof pending): Promise<void> {
    const verdict = await classify(batch.map(({ message }) => message));
    if (verdict === "unavailable") {
      unavailable = true;
      return;
    }
    if (verdict !== "clean" && batch.length > 1) {
      const midpoint = Math.ceil(batch.length / 2);
      await review(batch.slice(0, midpoint));
      if (!unavailable) await review(batch.slice(midpoint));
      return;
    }
    for (const { message, key } of batch) {
      const clean = verdict === "clean";
      cache.set(key, clean);
      if (clean) allowed.add(message);
    }
  }
  for (let index = 0; index < pending.length && !unavailable; index += SCREENING_BATCH_SIZE) {
    await review(pending.slice(index, index + SCREENING_BATCH_SIZE));
  }
  return { allowed, unavailable };
}
