import { isAgentReply, isUserItem } from "../sessions/items.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { CLAUDE_CODE_MODEL } from "./claude-code-cli.ts";

const PAGE_SIZE = 128;

export async function* claudeCodeHistory(sessions: SessionStore, sessionId: string, beforeSeq?: number) {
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
          needsScreening: item.body.model !== CLAUDE_CODE_MODEL,
        };
      }
    }
    if (page.length < PAGE_SIZE) return;
    beforeSeq = page[0]!.seq;
  }
}
