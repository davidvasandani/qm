import type { ReplyVerdict } from "../agent/agent.ts";
import { COMPACT_KEEP_PERCENT } from "../agent/context-compaction.ts";
import { countTokens } from "../util/tokens.ts";
import type { Tenant } from "../tenants/context.ts";
import type { SessionStore } from "../sessions/session-store.ts";

const PAGE_SIZE = 128;

export async function* claudeCodeHistory(
  sessions: Pick<SessionStore, "claudeCodeHistoryPage">,
  tenant: Tenant,
  sessionId: string,
  beforeSeq?: number,
  signal?: AbortSignal,
  screenChars = Infinity,
  onScreenLimit?: () => void,
  maxPageBytes = Infinity,
) {
  let screenBytes = Number.isFinite(screenChars) ? screenChars * 3 : Infinity;
  for (;;) {
    signal?.throwIfAborted();
    let pageBytes = Math.min(screenBytes, maxPageBytes);
    const page = await sessions.claudeCodeHistoryPage(
      tenant,
      sessionId,
      beforeSeq,
      PAGE_SIZE,
      Number.isFinite(pageBytes) ? pageBytes : undefined,
      pageBytes < screenBytes,
    );
    let next = beforeSeq;
    let pageLimited = false;
    for (const message of page) {
      if (message.bytes > screenBytes) {
        onScreenLimit?.();
        return;
      }
      if (message.bytes > pageBytes && next !== beforeSeq) {
        pageLimited = true;
        break;
      }
      pageBytes -= message.bytes;
      screenBytes -= message.bytes;
      next = message.seq;
      yield { role: message.role, text: message.text };
      if (pageBytes < 0) {
        pageLimited = true;
        break;
      }
    }
    if (!pageLimited && page.length < PAGE_SIZE) return;
    beforeSeq = next;
  }
}

export function claudeCodeHistoryPayload(messages: readonly string[], current: string): string {
  return JSON.stringify([
    { source: "claude-code-chat-history", content: messages.join("\n") },
    { source: "claude-code-current-message", content: current },
  ]);
}

function claudeCodeHistoryEntryChars(message: string, needsSeparator: boolean): number {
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
): Promise<{ allowed: readonly string[]; unavailable: boolean; deferred?: true }> {
  let unavailable = false;
  let deferred = false;
  const verdicts = new Map<string, HistoryVerdict>();
  async function check(batch: readonly string[]): Promise<HistoryVerdict> {
    const key = JSON.stringify(batch);
    const known = verdicts.get(key);
    if (known !== undefined) return known;
    const verdict = await classify(batch);
    if (verdict === "unavailable") unavailable = true;
    if (verdict === "deferred") deferred = true;
    verdicts.set(key, verdict);
    return verdict;
  }

  async function review(batch: readonly string[]): Promise<readonly string[]> {
    if (!batch.length || unavailable || deferred) return [];
    const verdict = await check(batch);
    if (verdict === "clean") return batch;
    if (unavailable || deferred || !splitFlagged || batch.length === 1) return [];
    const midpoint = Math.ceil(batch.length / 2);
    const right = await review(batch.slice(midpoint));
    const left = await review(batch.slice(0, midpoint));
    if (!left.length) return right;
    if (!right.length) return left;

    const combined = [...left, ...right];
    if (combined.length < batch.length && (await check(combined)) === "clean") return combined;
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
  const allowed = await review(messages.slice(start));
  return { allowed, unavailable, ...(deferred ? { deferred: true as const } : {}) };
}

type ChatMessage = { role: "user" | "assistant"; text: string | null };

function fittingHistoryStart(length: number, fits: (start: number) => boolean): number {
  let start = 0;
  let end = length;
  while (start < end) {
    const next = Math.floor((start + end) / 2);
    if (fits(next)) end = next;
    else start = next + 1;
  }
  return start;
}

export async function claudeCodePrompt(
  history: AsyncIterable<ChatMessage> | readonly ChatMessage[],
  text: string,
  maxTokens: number,
  admitHistory: (messages: readonly string[]) => Promise<readonly string[]> = async (messages) => messages,
  historyScreenChars = Infinity,
  onHistorySizeLimit?: () => void,
  maxBytes = Infinity,
  onByteLimit?: () => void,
): Promise<string | null> {
  const current = JSON.stringify({ role: "user", text });
  const envelope = (prior: readonly string[]) => `[${[...prior, current].join(",")}]`;
  const required = envelope([]);
  const currentTokens = countTokens(required);
  let promptBytes = Buffer.byteLength(required);
  if (currentTokens > maxTokens || promptBytes > maxBytes) return null;
  const historyBudget = Math.min(maxTokens - currentTokens, (maxTokens * COMPACT_KEEP_PERCENT.default) / 100);
  let historyTokens = 0;
  const candidates: string[] = [];
  let screenChars = claudeCodeHistoryPayload([], current).length;
  for await (const item of history) {
    const message = JSON.stringify({ role: item.role, text: item.text });
    if (Number.isFinite(historyScreenChars)) {
      screenChars += claudeCodeHistoryEntryChars(message, candidates.length > 0);
      if (screenChars > historyScreenChars) {
        onHistorySizeLimit?.();
        break;
      }
    }
    promptBytes += Buffer.byteLength(message) + 1;
    if (promptBytes > maxBytes) {
      onByteLimit?.();
      break;
    }
    historyTokens += countTokens(`${message},`);
    if (historyTokens > historyBudget) break;
    candidates.push(message);
  }
  const chronological = candidates.reverse();
  const fits = (start: number) => countTokens(envelope(chronological.slice(start))) <= maxTokens;
  const prior = fits(0) ? chronological : chronological.slice(fittingHistoryStart(chronological.length, fits));
  return envelope(prior.length ? await admitHistory(prior) : prior);
}

export function claudeCodeRevisionPrompt(
  prepared: string,
  draft: string,
  verdict: ReplyVerdict,
  maxTokens: number,
  maxBytes = Infinity,
  onByteLimit?: (outcome: "history-omitted" | "required-too-large") => void,
) {
  const revision = JSON.stringify({
    role: "user",
    text:
      verdict.action === "prod"
        ? `QM's reply check requested that you continue. ${verdict.message} Return the complete reply, including the draft above.`
        : `QM's reply check requested a revision. ${verdict.message} Write the full reply again.`,
  });
  const messages = JSON.parse(prepared) as Array<{ role: string; text: string | null }>;
  const guidance = messages[0]?.role === "system" ? messages.shift() : undefined;
  const current = messages.pop();
  const required = [JSON.stringify(current), JSON.stringify({ role: "assistant", text: draft }), revision];
  const instructions = guidance ? [JSON.stringify(guidance)] : [];
  const history = messages.map((message) => JSON.stringify(message));
  const envelope = (start: number) => `[${[...instructions, ...history.slice(start), ...required].join(",")}]`;
  const fits = (prompt: string) => Buffer.byteLength(prompt) <= maxBytes && countTokens(prompt) <= maxTokens;
  const full = envelope(0);
  if (fits(full)) return full;
  const minimum = envelope(history.length);
  if (Buffer.byteLength(minimum) > maxBytes) {
    onByteLimit?.("required-too-large");
    return null;
  }
  if (!fits(minimum)) return null;
  if (Buffer.byteLength(full) > maxBytes) onByteLimit?.("history-omitted");
  return envelope(fittingHistoryStart(history.length, (start) => fits(envelope(start))));
}
