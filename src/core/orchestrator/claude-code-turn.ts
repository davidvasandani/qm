import type { LRUCache } from "lru-cache";
import type { AuditEvent } from "../../audit/audit-log.ts";
import type { claudeCodeForTenant } from "../../config.ts";
import { samePerson } from "../../directory/person.ts";
import { CLAUDE_CODE_MODEL, ClaudeCodeError, claudeCodePrompt, runClaudeCode } from "../../model/claude-code-cli.ts";
import {
  claudeCodeHistory,
  claudeCodeHistoryPayloads,
  screenClaudeCodeHistory,
} from "../../model/claude-code-history.ts";
import { isPersonalClaudeCodeSession } from "../../model/claude-code-scope.ts";
import {
  MAX_SCREEN_CHARS,
  type ResolvedSecurityPolicy,
  type SecurityScreenVerdict,
} from "../../security/security-posture.ts";
import type { Item } from "../../sessions/items.ts";
import type { SessionWriter } from "../../sessions/session-store.ts";
import type { Tenant } from "../../tenants/context.ts";
import type { ScopeId, Session, TurnResult } from "../../types.ts";
import { withAbort } from "../../util/async.ts";
import { hashId } from "../../util/crypto.ts";
import { errMessage, swallowAs } from "../../util/errors.ts";
import { canonicalJson } from "../../../cli/src/canonical-json.ts";
import { pgTextSafe } from "../../util/text.ts";
import { MAX_DOCUMENT_TEXT_CHARS } from "../documents.ts";
import { MAX_CONTEXT_TOKENS } from "./compaction.ts";
import type { turnGuidance } from "./reply-check.ts";
import { screenChunks } from "./security-screen.ts";
import type { OrchestratorDeps, OrchestratorInput } from "./types.ts";

interface ClaudeCodeTurn {
  deps: Pick<OrchestratorDeps, "sessions" | "advisoryLock" | "runs" | "securityScreener" | "replyCheck">;
  input: OrchestratorInput;
  claudeCode: NonNullable<ReturnType<typeof claudeCodeForTenant>>;
  signal: AbortSignal;
  deadline?: AbortSignal;
  tenant: Tenant;
  actorId: string;
  scopeId: ScopeId;
  threadRef: string;
  storedSession: Session | null;
  priorUser?: Item;
  sessionMode: Pick<Session, "ephemeral" | "fireAndForget">;
  securityPolicy: ResolvedSecurityPolicy;
  recoveredApproval: boolean;
  historyVerdicts: LRUCache<string, boolean>;
  guidance: ReturnType<typeof turnGuidance>;
  bindScreenSession: (sessionId: string) => Promise<void>;
  applyApprovals: (session: Session, writer: SessionWriter) => Promise<TurnResult | undefined>;
  classifyHistory: (payload: string, sessionId: string) => Promise<SecurityScreenVerdict | undefined>;
  titleSession: (session: Session) => Promise<void>;
  audit: (event: Omit<AuditEvent, "at" | "principalId" | "scopeLabel">) => void;
}

export function withPrivateClaudeCodeSession<T>(
  deps: Pick<OrchestratorDeps, "advisoryLock" | "sessions">,
  sessionId: string,
  scopeId: ScopeId,
  actorId: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T | null> {
  return deps.advisoryLock.withLock(
    "session-tree-admission",
    async () => {
      const current = await deps.sessions.get(sessionId);
      const privateChat =
        current &&
        isPersonalClaudeCodeSession(current, scopeId) &&
        (await deps.sessions.participantsOf(sessionId)).every((participant) => samePerson(participant, actorId));
      signal.throwIfAborted();
      return privateChat ? fn() : null;
    },
    signal,
  );
}

const DEFAULT_CLAUDE_CODE_IDLE_MS = 10 * 60_000;

export async function handleClaudeCodeTurn(turn: ClaudeCodeTurn): Promise<TurnResult> {
  const {
    deps,
    input,
    claudeCode,
    signal,
    deadline,
    tenant,
    actorId,
    scopeId,
    threadRef,
    storedSession,
    priorUser,
    sessionMode,
    securityPolicy,
    recoveredApproval,
    historyVerdicts,
    guidance,
    bindScreenSession,
    applyApprovals,
    classifyHistory,
    titleSession,
    audit,
  } = turn;
  const enforceScreen = securityPolicy.screening === "enforce";
  const session =
    storedSession ?? (await deps.sessions.getOrCreateByThread(threadRef, "dm", scopeId, undefined, "web", sessionMode));
  const whilePrivate = <T>(fn: () => Promise<T>) =>
    withPrivateClaudeCodeSession(deps, session.id, scopeId, actorId, signal, fn);
  try {
    if (!(await whilePrivate(async () => true))) {
      return { status: "refused", sessionId: session.id, reason: "Claude Code requires a private personal chat." };
    }
    const writer: SessionWriter = {
      sessionId: session.id,
      ...(input.runId ? { turnId: input.runId } : {}),
      ...(input.runLeaseToken ? { runLeaseToken: input.runLeaseToken } : {}),
    };
    await deps.sessions.addParticipant(session.id, actorId);
    await bindScreenSession(session.id);
    const policyKey = hashId(
      [
        canonicalJson([
          tenant.id,
          scopeId,
          deps.securityScreener?.policyIdentity ?? deps.securityScreener?.provider,
          securityPolicy,
        ]),
      ],
      64,
    );
    let historyUnavailable = false;
    let historyCannotFit = false;
    const prepared = await withAbort(
      () =>
        claudeCodePrompt(
          claudeCodeHistory(deps.sessions, session.id, priorUser?.seq, signal),
          input.text,
          MAX_CONTEXT_TOKENS,
          async (messages) => {
            if (securityPolicy.screening === "off") return messages;
            const current = JSON.stringify({ role: "user", text: input.text });
            const maxHistoryChars = MAX_DOCUMENT_TEXT_CHARS - current.length - 1;
            if (enforceScreen && maxHistoryChars <= 0) {
              historyCannotFit = true;
              return [];
            }
            const reviewHistory = () =>
              screenClaudeCodeHistory(
                messages,
                hashId([policyKey, current], 64),
                enforceScreen ? historyVerdicts : undefined,
                async (batch) => {
                  signal.throwIfAborted();
                  const payloads = claudeCodeHistoryPayloads(
                    batch,
                    current,
                    deps.securityScreener?.singlePayloadChars ?? MAX_SCREEN_CHARS,
                  );
                  if (!payloads) {
                    historyCannotFit = true;
                    return "oversize";
                  }
                  let unavailableChunk = false;
                  const verdict = await screenChunks(
                    payloads,
                    async (payload) => {
                      const key = hashId([policyKey, "chunk", payload], 64);
                      const cached = historyVerdicts.get(key);
                      if (cached !== undefined) return { decision: cached ? "auto" : "strict" };
                      const result = await classifyHistory(payload, session.id);
                      if (!result || result.unscreened) unavailableChunk = true;
                      if (enforceScreen && result && !result.unscreened)
                        historyVerdicts.set(key, result.decision === "auto");
                      return result;
                    },
                    { batch: 4, stopOnStrict: false, signal },
                  );
                  if (unavailableChunk || verdict.unscreened) return "unavailable";
                  return verdict.decision === "auto" ? "clean" : "flagged";
                },
                maxHistoryChars,
                input.approval?.approved ? 0 : undefined,
              );
            if (!enforceScreen) {
              void reviewHistory().catch(swallowAs("orchestrator: observed Claude Code history", undefined));
              return messages;
            }
            const screened = await reviewHistory();
            historyUnavailable = screened.unavailable;
            historyCannotFit = !screened.allowed.length && historyCannotFit;
            return screened.allowed;
          },
        ),
      signal,
    );
    if (!prepared)
      return {
        status: "refused",
        sessionId: session.id,
        reason: "This message exceeds the Claude Code chat context limit.",
      };
    if (historyUnavailable)
      return {
        status: "refused",
        sessionId: session.id,
        reason: "QM could not screen earlier messages for Claude Code.",
      };
    if (historyCannotFit && !input.approval?.approved)
      return {
        status: "refused",
        sessionId: session.id,
        reason: "This message is too long to screen together with earlier messages. Shorten it and try again.",
      };
    if (!recoveredApproval && (input.approval || input.declinePendingApprovals)) {
      const outcome = await applyApprovals(session, writer);
      if (outcome) return outcome;
    }
    const user =
      priorUser ??
      (await whilePrivate(() =>
        deps.sessions.append(
          { ...writer, claudeCodeChat: true },
          {
            kind: "UserMessage",
            author: actorId,
            text: pgTextSafe(input.text),
            body: {
              speakerId: actorId,
              model: CLAUDE_CODE_MODEL,
            },
          },
        ),
      ));
    if (!user)
      return {
        status: "refused",
        sessionId: session.id,
        reason: "Claude Code requires a private personal chat.",
      };
    if (input.runId) await deps.runs?.noteTurnUserSeq(input.runId, user.seq);
    if (!session.title && !session.ephemeral) await titleSession(session);
    const text = await deps.advisoryLock.withLock(
      `model:claude-code:${tenant.id}`,
      () =>
        runClaudeCode(claudeCode, prepared, {
          signal,
          idleMs: deadline ? undefined : DEFAULT_CLAUDE_CODE_IDLE_MS,
          dispatch: async (spawn) => {
            const dispatched = await whilePrivate(async () => {
              spawn();
              return true;
            });
            if (!dispatched) throw new ClaudeCodeError("Claude Code requires a private personal chat.");
          },
        }),
      signal,
    );
    const reply = pgTextSafe(text);
    const replyCheck = await deps.replyCheck?.({
      surfaceName: "web",
      guidance: guidance,
      input: input.text,
      turn: {
        tenant,
        actorId: actorId,
        scopeLabel: scopeId,
        sessionId: session.id,
        runId: input.runId,
        cancel: signal,
      },
    });
    if (replyCheck?.enforce && (await replyCheck.check(reply)))
      return {
        status: "refused",
        sessionId: session.id,
        reason: "QM's reply check requires a revision. Try rephrasing your request.",
      };
    if (replyCheck && !replyCheck.enforce)
      void replyCheck.check(reply).catch(swallowAs("orchestrator: observed reply check", undefined));
    signal.throwIfAborted();
    const answer = await whilePrivate(() =>
      deps.sessions.append(writer, {
        kind: "AgentMessage",
        text: reply,
        body: { model: CLAUDE_CODE_MODEL },
      }),
    );
    audit({ action: "model.claude-code", resource: session.id, status: answer ? "ok" : "refused" });
    if (!answer)
      return {
        status: "refused",
        sessionId: session.id,
        reason: "Claude Code requires a private personal chat.",
      };
    return {
      status: "ok",
      sessionId: session.id,
      reply,
      sourceUserSeq: user.seq,
      sourceAssistantEntrySeq: answer.seq,
    };
  } catch (error) {
    if (!signal.aborted && !(error instanceof ClaudeCodeError)) throw error;
    audit({ action: "model.claude-code", resource: session.id, status: "refused" });
    if (input.shutdown?.aborted) return { status: "queued", sessionId: session.id };
    if (input.cancel?.aborted) return { status: "silent", sessionId: session.id, stopped: true };
    return {
      status: "refused",
      sessionId: session.id,
      reason: deadline?.aborted ? "Claude Code reached this turn's time limit." : errMessage(error),
    };
  }
}
