import { isSharedScope } from "../../types.ts";
import { startSignalPoll } from "../../runs/run-signal-store.ts";
import { USER_STOP } from "../../sessions/session-syscalls.ts";
import { REPLY_CHECK_LIMITS } from "../../agent/agent.ts";
import type { AuditEvent } from "../../audit/audit-log.ts";
import { CONFIG_DEFAULTS, claudeCodeForTenant } from "../../config.ts";
import { samePerson } from "../../directory/person.ts";
import {
  AUTOMATIC_CLAUDE_CODE_MODEL,
  CLAUDE_CODE_MODEL,
  CLAUDE_CODE_BROKER_MAX_PROMPT_BYTES,
  ClaudeCodeError,
  checkClaudeCodeAuth,
  isClaudeCodeModel,
  runClaudeCode,
} from "../../model/claude-code-cli.ts";
import {
  claudeCodeHistory,
  claudeCodeHistoryPayload,
  claudeCodePrompt,
  claudeCodeRevisionPrompt,
  claudeCodeHistoryWindow,
  screenClaudeCodeHistory,
} from "../../model/claude-code-history.ts";
import {
  allowsClaudeCode,
  CLAUDE_CODE_SHARED_CHAT_REASON,
  isPersonalClaudeCodeSession,
  isPinnedPrivateClaudeCodeChat,
  usesClaudeCodeRoute,
} from "../../model/claude-code-scope.ts";
import {
  MAX_SCREEN_CHARS,
  type ResolvedSecurityPolicy,
  type SecurityScreenVerdict,
} from "../../security/security-posture.ts";
import { claudeCodeDisplayReply, isAgentReply, isUserItem, type Item } from "../../sessions/items.ts";
import { ChatRouteConflict, sessionPrivacyLockKey, type SessionWriter } from "../../sessions/session-store.ts";
import type { Tenant } from "../../tenants/context.ts";
import type { Conversation, PendingApprovalRecord, ScopeId, Session, TurnResult } from "../../types.ts";
import { withAbort } from "../../util/async.ts";
import { errMessage, swallowAs } from "../../util/errors.ts";
import { countTokens } from "../../util/tokens.ts";
import { pgTextSafe } from "../../util/text.ts";
import { MAX_DOCUMENT_TEXT_CHARS } from "../documents.ts";
import { MAX_CONTEXT_TOKENS } from "./compaction.ts";
import type { turnGuidance } from "./reply-check.ts";
import type { OrchestratorDeps, OrchestratorInput } from "./types.ts";

interface ClaudeCodeTurn {
  deps: Pick<
    OrchestratorDeps,
    "sessions" | "advisoryLock" | "runs" | "securityScreener" | "securityScreenTimeoutMs" | "replyCheck"
  >;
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
  guidance: ReturnType<typeof turnGuidance>;
  bindScreenSession: (sessionId: string) => Promise<void>;
  applyApprovals: (session: Session, writer: SessionWriter) => Promise<TurnResult | undefined>;
  classifyHistory: (
    payload: string,
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<SecurityScreenVerdict | undefined>;
  titleSession: (session: Session) => Promise<void>;
  audit: (event: Omit<AuditEvent, "at" | "principalId" | "scopeLabel">) => void;
}

type ClaudeCodeAdmission =
  | { result: TurnResult }
  | {
      input: OrchestratorInput;
      approvalRecord: PendingApprovalRecord | null | undefined;
      claudeCode: ReturnType<typeof claudeCodeForTenant>;
      claudeCodeDeclined: boolean;
      priorClaudeUser?: Item;
      usesRegularFallback: boolean;
    };

export async function admitClaudeCodeRoute({
  deps,
  input,
  storedSession,
  tenantId,
  actorId,
  scopeId,
  conversation,
  external,
  sessionTurn,
}: {
  deps: Pick<OrchestratorDeps, "approvals" | "advisoryLock" | "sessions">;
  input: OrchestratorInput;
  storedSession: Session | null;
  tenantId: Tenant["id"];
  actorId: string;
  scopeId: ScopeId;
  conversation: Conversation;
  external: boolean;
  sessionTurn: boolean;
}): Promise<ClaudeCodeAdmission> {
  const refused = (result: TurnResult) => ({ result });
  const wantsClaudeCode = isClaudeCodeModel(input.model);
  const [approvalRecord, additionalApprovals] = await Promise.all([
    input.approval ? deps.approvals.get(input.approval.requestId) : undefined,
    !wantsClaudeCode && input.approval?.also?.length ? deps.approvals.getMany(input.approval.also) : [],
  ]);
  if (
    !wantsClaudeCode &&
    [approvalRecord, ...additionalApprovals].some(
      (record) => record?.kind === "input" && isClaudeCodeModel(record.request?.model),
    )
  )
    return refused({ status: "refused", reason: "Resolve this approval in its original Claude Code chat." });
  if (
    !wantsClaudeCode &&
    !input.approval &&
    storedSession &&
    isPinnedPrivateClaudeCodeChat(storedSession, storedSession.scopeId)
  )
    return refused({
      status: "refused",
      refusalKind: "claude_code_route_changed",
      reason: "Start a new chat for this request. This chat uses Claude Code.",
    });
  const claudeCodeDeclined = wantsClaudeCode && input.approval?.approved === false;
  const { priorUser: priorClaudeUser, result: savedClaudeResult } = await recoverClaudeCodeTurn({
    deps,
    session: wantsClaudeCode && !claudeCodeDeclined && storedSession?.claudeCodeChat ? storedSession : null,
    tenantId: tenantId,
    scopeId,
    actorId: actorId,
    input,
  });
  if (savedClaudeResult) return refused(savedClaudeResult);
  if (wantsClaudeCode && !claudeCodeDeclined && storedSession && isSharedScope(storedSession.scopeId))
    return refused({
      status: "refused",
      ...(!priorClaudeUser ? { refusalKind: "claude_code_route_changed" as const } : {}),
      reason: CLAUDE_CODE_SHARED_CHAT_REASON,
    });
  const cli = wantsClaudeCode && !claudeCodeDeclined ? claudeCodeForTenant(tenantId) : undefined;
  if (
    wantsClaudeCode &&
    !claudeCodeDeclined &&
    (!cli ||
      external ||
      sessionTurn ||
      input.swarm ||
      !allowsClaudeCode(cli.owner, actorId, scopeId, {
        ...input,
        conversation: {
          ...conversation,
          audience: conversation.audience.map((person) => ({ externalId: person.id })),
        },
      }))
  ) {
    return refused({
      status: "refused",
      ...(!priorClaudeUser ? { refusalKind: "claude_code_route_changed" as const } : {}),
      reason: "Claude Code is reserved for the owner’s personal web chat.",
    });
  }
  const claudeCode = cli && usesClaudeCodeRoute(storedSession, scopeId) ? cli : undefined;
  if (
    wantsClaudeCode &&
    !claudeCodeDeclined &&
    !claudeCode &&
    (input.model !== AUTOMATIC_CLAUDE_CODE_MODEL ||
      !storedSession ||
      !isPersonalClaudeCodeSession(storedSession, scopeId))
  )
    return refused({
      status: "refused",
      refusalKind: "claude_code_route_changed",
      reason: "This chat’s model changed. Review the current model before sending again.",
    });
  const usesRegularFallback =
    (wantsClaudeCode && !claudeCode && !claudeCodeDeclined) ||
    (!wantsClaudeCode &&
      input.claudeCodeFallbackModel !== undefined &&
      input.model === (input.claudeCodeFallbackModel ?? undefined));
  const normalized =
    wantsClaudeCode && !claudeCodeDeclined
      ? { ...input, model: claudeCode ? CLAUDE_CODE_MODEL : (input.claudeCodeFallbackModel ?? undefined) }
      : input;
  return { input: normalized, approvalRecord, claudeCode, claudeCodeDeclined, priorClaudeUser, usesRegularFallback };
}

async function recoverClaudeCodeTurn({
  deps,
  session,
  tenantId,
  scopeId,
  actorId,
  input,
}: {
  deps: Pick<OrchestratorDeps, "advisoryLock" | "sessions">;
  session: Session | null;
  tenantId: Tenant["id"];
  scopeId: ScopeId;
  actorId: string;
  input: OrchestratorInput;
}): Promise<{ priorUser?: Item; result?: TurnResult }> {
  if (!session || !input.runId) return {};
  const items = await deps.sessions.getItems(session.id, { turnId: input.runId });
  const priorUser = items.find(isUserItem);
  return { priorUser, result: await savedClaudeCodeResult() };

  async function savedClaudeCodeResult(): Promise<TurnResult | undefined> {
    const priorClaudeReply = items.find(isAgentReply);
    if (session && items.some((item) => item.kind === "Stop"))
      return { status: "silent", sessionId: session.id, stopped: true };
    if (session && priorClaudeReply?.text) {
      const recoverySignal = AbortSignal.any(
        [input.cancel, input.shutdown].filter((value): value is AbortSignal => !!value),
      );
      try {
        const recovered = await withPrivateClaudeCodeSession(
          deps,
          tenantId,
          session.id,
          scopeId,
          actorId,
          recoverySignal,
          async (): Promise<TurnResult> => ({
            status: "ok",
            sessionId: session.id,
            reply: claudeCodeDisplayReply(priorClaudeReply),
            sourceUserSeq: priorUser?.seq,
            sourceAssistantEntrySeq: priorClaudeReply.seq,
          }),
        );
        return (
          recovered ?? {
            status: "refused",
            sessionId: session.id,
            reason: "Claude Code requires a private personal chat.",
          }
        );
      } catch (error) {
        if (input.shutdown?.aborted) return { status: "queued", sessionId: session.id };
        if (input.cancel?.aborted) return { status: "silent", sessionId: session.id, stopped: true };
        throw error;
      }
    }
  }
}

export function startClaudeCodeCancellation(
  deps: Pick<OrchestratorDeps, "signals" | "defaultTurnWallClockMs" | "runMaxAgeMs">,
  input: OrchestratorInput,
  priorUser: Item | undefined,
) {
  const claudeStop = input.runId ? new AbortController() : undefined;
  const stopPolling =
    claudeStop && input.runId
      ? startSignalPoll(
          deps.signals,
          input.runId,
          {
            onSteer: async () => false,
            onAbort: async () => claudeStop.abort(),
          },
          { onError: swallowAs("orchestrator: Claude Code run signals", undefined) },
        )
      : undefined;
  const claudeCancel = claudeStop
    ? AbortSignal.any(input.cancel ? [input.cancel, claudeStop.signal] : [claudeStop.signal])
    : input.cancel;
  const wallClockMs =
    input.turnWallClockMs && input.turnWallClockMs > 0 ? input.turnWallClockMs : deps.defaultTurnWallClockMs;
  const claudeTimeLimit = wallClockMs > 0 ? wallClockMs : (deps.runMaxAgeMs ?? CONFIG_DEFAULTS.runMaxAgeMs);
  const deadline = AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, Math.ceil(claudeTimeLimit))));
  const claudeSignal = AbortSignal.any(
    [claudeCancel, input.shutdown, deadline].filter((value): value is AbortSignal => !!value),
  );
  const cancelledClaudeTurn = (sessionId?: string): TurnResult => {
    if (input.shutdown?.aborted) return { status: "queued", sessionId };
    if (claudeCancel?.aborted) return { status: "silent", sessionId, stopped: true };
    return {
      status: "refused",
      sessionId,
      ...(!priorUser ? { refusalKind: "claude_code_unsent" as const } : {}),
      reason: deadline.aborted ? "Claude Code reached this turn's time limit." : errMessage(claudeSignal.reason),
    };
  };
  return {
    signal: claudeSignal,
    cancel: claudeCancel,
    deadline,
    result: cancelledClaudeTurn,
    async [Symbol.asyncDispose]() {
      await stopPolling?.();
    },
  };
}

export function withPrivateClaudeCodeSession<T>(
  deps: Pick<OrchestratorDeps, "advisoryLock" | "sessions">,
  tenantId: string,
  sessionId: string,
  scopeId: ScopeId,
  actorId: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T | null> {
  return deps.advisoryLock.withLock(
    sessionPrivacyLockKey(tenantId, sessionId),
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
    withPrivateClaudeCodeSession(deps, tenant.id, session.id, scopeId, actorId, signal, fn);
  const writer: SessionWriter = {
    sessionId: session.id,
    ...(input.runId ? { turnId: input.runId } : {}),
    ...(input.runLeaseToken ? { runLeaseToken: input.runLeaseToken } : {}),
  };
  let userSaved = !!priorUser;
  try {
    if (!(await whilePrivate(async () => true))) {
      return {
        status: "refused",
        sessionId: session.id,
        ...(!userSaved ? { refusalKind: "claude_code_route_changed" as const } : {}),
        reason: "Claude Code requires a private personal chat.",
      };
    }
    await deps.sessions.addParticipant(session.id, actorId);
    await bindScreenSession(session.id);
    const standingGuidance = await guidance();
    if (claudeCode.transport === "broker-v1" && standingGuidance.trim())
      throw new ClaudeCodeError("The Claude Code broker does not support standing guidance.");
    const promptBudget = MAX_CONTEXT_TOKENS - countTokens(standingGuidance?.trim() ?? "");
    const promptBytes = claudeCode.transport === "broker-v1" ? CLAUDE_CODE_BROKER_MAX_PROMPT_BYTES : Infinity;
    let brokerHistoryLimited = false;
    let brokerRevisionLimited = false;
    const noteBrokerHistoryLimit = () => {
      brokerHistoryLimited = true;
    };
    let historyUnavailable = false;
    let historyScreenLimited = false;
    let historyFlagged = false;
    let historyDeferred = false;
    const screenChars = deps.securityScreener?.singlePayloadChars ?? MAX_SCREEN_CHARS;
    const prepared = await withAbort(
      () =>
        claudeCodePrompt(
          claudeCodeHistory(
            deps.sessions,
            tenant,
            session.id,
            priorUser?.seq,
            signal,
            enforceScreen ? screenChars : Infinity,
            () => {
              historyScreenLimited = true;
            },
            MAX_DOCUMENT_TEXT_CHARS * 3,
          ),
          input.text,
          promptBudget,
          async (messages) => {
            if (securityPolicy.screening === "off") return messages;
            const current = JSON.stringify({ role: "user", text: input.text });
            const window = enforceScreen ? messages : claudeCodeHistoryWindow(messages, current, screenChars);
            if (!window.length) return messages;
            const screeningDeadline = AbortSignal.timeout(
              deps.securityScreenTimeoutMs ??
                deps.securityScreener?.timeoutMs ??
                CONFIG_DEFAULTS.securityScreenTimeoutMs,
            );
            const screeningSignal = AbortSignal.any([signal, screeningDeadline]);
            let screenedInitialHistory = false;
            const reviewHistory = () =>
              screenClaudeCodeHistory(
                window,
                async (batch) => {
                  if (screeningDeadline.aborted) return screenedInitialHistory ? "deferred" : "unavailable";
                  signal.throwIfAborted();
                  const verdict = await withAbort(
                    () => classifyHistory(claudeCodeHistoryPayload(batch, current), session.id, screeningSignal),
                    screeningSignal,
                  ).catch((error: unknown) => {
                    if (screeningDeadline.aborted && !signal.aborted) return undefined;
                    throw error;
                  });
                  if (screeningDeadline.aborted && screenedInitialHistory) return "deferred";
                  if (!verdict || verdict.unscreened) return "unavailable";
                  screenedInitialHistory = true;
                  return verdict.decision === "auto" ? "clean" : "flagged";
                },
                MAX_DOCUMENT_TEXT_CHARS,
                enforceScreen && !input.approval?.approved,
              );
            if (!enforceScreen) {
              void reviewHistory().catch(swallowAs("orchestrator: observed Claude Code history", undefined));
              return messages;
            }
            const screened = await reviewHistory();
            historyUnavailable = screened.unavailable;
            historyDeferred = screened.deferred === true;
            historyFlagged = !historyDeferred && screened.allowed.length < window.length;
            return screened.allowed;
          },
          enforceScreen ? screenChars : Infinity,
          () => {
            historyScreenLimited = true;
          },
          promptBytes,
          noteBrokerHistoryLimit,
        ),
      signal,
    );
    if (!prepared)
      return {
        status: "refused",
        sessionId: session.id,
        ...(!priorUser ? { refusalKind: "claude_code_unsent" as const } : {}),
        reason:
          claudeCode.transport === "broker-v1"
            ? "This message exceeds the Claude Code context budget or the broker’s 512 KiB prompt limit."
            : "This message exceeds the Claude Code context budget.",
      };
    if (historyUnavailable)
      return {
        status: "refused",
        sessionId: session.id,
        ...(!priorUser ? { refusalKind: "claude_code_unsent" as const } : {}),
        reason: "QM could not screen earlier messages for Claude Code.",
      };
    await checkClaudeCodeAuth(claudeCode, signal);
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
        refusalKind: "claude_code_route_changed",
        reason: "Claude Code requires a private personal chat.",
      };
    userSaved = true;
    if (input.runId) await deps.runs?.noteTurnUserSeq(input.runId, user.seq);
    if (!session.title && !session.ephemeral) await titleSession(session);
    const ask = (prompt: string) =>
      deps.advisoryLock.withLock(
        `model:claude-code:${tenant.id}`,
        async () => {
          const reply = await runClaudeCode(claudeCode, prompt, {
            signal,
            authChecked: true,
            guidance: standingGuidance,
            dispatch: async (spawn) => {
              const dispatched = await whilePrivate(async () => {
                if (input.runId && input.runLeaseToken) {
                  const current = await deps.runs?.withCurrentLease(tenant, input.runId, input.runLeaseToken, spawn);
                  if (!current) throw new ClaudeCodeError("This turn lost its run lease before Claude Code started.");
                } else spawn();
                return true;
              });
              if (!dispatched) throw new ClaudeCodeError("Claude Code requires a private personal chat.");
            },
          });
          return reply;
        },
        signal,
      );
    const replyCheck = await deps.replyCheck?.({
      surfaceName: "web",
      guidance: async () => standingGuidance,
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
    let reply = pgTextSafe(await ask(prepared));
    if (replyCheck?.enforce) {
      const checked = { retry: 0, prod: 0 };
      for (;;) {
        const verdict = await withAbort(() => replyCheck.check(reply), signal);
        if (!verdict) break;
        const prompt =
          checked[verdict.action] < REPLY_CHECK_LIMITS[verdict.action]
            ? claudeCodeRevisionPrompt(prepared, reply, verdict, promptBudget, promptBytes, (outcome) => {
                if (outcome === "history-omitted") noteBrokerHistoryLimit();
                else brokerRevisionLimited = true;
              })
            : null;
        if (!prompt) {
          if (verdict.action === "prod") break;
          return {
            status: "refused",
            sessionId: session.id,
            reason: brokerRevisionLimited
              ? "QM’s reply check could not send the revision within the Claude Code broker’s 512 KiB prompt limit."
              : "QM's reply check could not get a passing revision. Try rephrasing your request.",
          };
        }
        checked[verdict.action]++;
        reply = pgTextSafe(await ask(prompt));
      }
    }
    if (replyCheck && !replyCheck.enforce)
      void replyCheck.check(reply).catch(swallowAs("orchestrator: observed reply check", undefined));
    const historyNotice = [
      brokerRevisionLimited && "QM could not continue the reply within the Claude Code broker’s 512 KiB prompt limit.",
      historyDeferred && "QM omitted some earlier messages because history screening ran out of time.",
      historyFlagged && "QM omitted some earlier messages that did not pass screening.",
      brokerHistoryLimited && "QM omitted some earlier messages to fit the Claude Code broker’s 512 KiB prompt limit.",
      historyScreenLimited && "QM omitted some earlier messages because they did not fit within one screening request.",
    ]
      .filter(Boolean)
      .join("\n\n");
    signal.throwIfAborted();
    const answer = await whilePrivate(() =>
      deps.sessions.append(
        { ...writer, claudeCodeReplySaved: true },
        {
          kind: "AgentMessage",
          text: reply,
          body: { model: CLAUDE_CODE_MODEL, ...(historyNotice ? { claudeCodeHistoryNotice: historyNotice } : {}) },
        },
      ),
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
      reply: claudeCodeDisplayReply(answer),
      sourceUserSeq: user.seq,
      sourceAssistantEntrySeq: answer.seq,
    };
  } catch (error) {
    if (error instanceof ChatRouteConflict)
      return {
        status: "refused",
        sessionId: session.id,
        refusalKind: "claude_code_route_changed",
        reason: error.message,
      };
    if (!signal.aborted && !(error instanceof ClaudeCodeError)) throw error;
    audit({ action: "model.claude-code", resource: session.id, status: "refused" });
    if (input.shutdown?.aborted) return { status: "queued", sessionId: session.id };
    if (input.cancel?.aborted) {
      if (userSaved)
        await withPrivateClaudeCodeSession(
          deps,
          tenant.id,
          session.id,
          scopeId,
          actorId,
          input.shutdown ?? new AbortController().signal,
          () => deps.sessions.append(writer, { kind: "Stop", body: { reason: USER_STOP } }),
        ).catch(swallowAs("Claude Code: record user stop", null));
      return { status: "silent", sessionId: session.id, stopped: true };
    }
    return {
      status: "refused",
      sessionId: session.id,
      ...(!userSaved ? { refusalKind: "claude_code_unsent" as const } : {}),
      reason: deadline?.aborted ? "Claude Code reached this turn's time limit." : errMessage(error),
    };
  }
}
