import { startSignalPoll } from "../../runs/run-signal-store.ts";
import type { ReplyVerdict } from "../../agent/agent.ts";
import { GatewayDecisionBudgetError, type InvokeGatewayDecision } from "../../decisions/decisions.ts";
import { estimateCostUsd } from "../../ratelimit/budget.ts";
import { resolveModel } from "../../model/pi-models.ts";
import { USER_STOP } from "../../sessions/session-syscalls.ts";
import { REPLY_CHECK_LIMITS } from "../../agent/agent.ts";
import type { AuditEvent } from "../../audit/audit-log.ts";
import { CONFIG_DEFAULTS, type claudeCodeForTenant } from "../../config.ts";
import {
  CLAUDE_CODE_MODEL,
  ClaudeCodeError,
  claudeCodePrompt,
  claudeCodeRevisionPrompt,
  runClaudeCode,
} from "../../model/claude-code-cli.ts";
import {
  claudeCodeHistory,
  claudeCodeHistoryPayload,
  claudeCodeHistoryWindow,
  screenClaudeCodeHistory,
} from "../../model/claude-code-history.ts";
import { samePerson } from "../../directory/person.ts";
import { claudeCodeApprovalDigest, withPrivateClaudeCodeSession } from "../../model/claude-code-scope.ts";
import {
  MAX_SCREEN_CHARS,
  type ResolvedSecurityPolicy,
  type SecurityScreenVerdict,
} from "../../security/security-posture.ts";
import { claudeCodeDisplayReply, type Item } from "../../sessions/items.ts";
import {
  ChatRouteConflict,
  type ApprovedChatInput,
  type SessionFacts,
  type SessionWriter,
} from "../../sessions/session-store.ts";
import type { Tenant } from "../../tenants/context.ts";
import type { ScopeId, Session, TurnResult } from "../../types.ts";
import { withAbort } from "../../util/async.ts";
import { errMessage, reportFailure, swallowAs } from "../../util/errors.ts";
import { countFullTokens } from "../../util/tokens.ts";
import { pgTextSafe } from "../../util/text.ts";
import { MAX_DOCUMENT_TEXT_CHARS } from "../documents.ts";
import { MAX_CONTEXT_TOKENS } from "./compaction.ts";
import { applyTurnApprovals, createApprovalDecisions, type ApprovalDecisionTurn } from "./approvals.ts";
import type { turnGuidance } from "./reply-check.ts";
import type { OrchestratorDeps, OrchestratorInput } from "./types.ts";

export class ClaudeCodeSetupCancelled extends Error {
  readonly result: TurnResult;

  constructor(result: TurnResult) {
    super(result.reason ?? "Claude Code stopped during setup.");
    this.result = result;
  }
}

export function startClaudeCodeLifecycle(
  deps: Pick<OrchestratorDeps, "signals" | "defaultTurnWallClockMs" | "runMaxAgeMs">,
  input: OrchestratorInput,
) {
  const stop = new AbortController();
  const stopPolling = input.runId
    ? startSignalPoll(
        deps.signals,
        input.runId,
        {
          onSteer: async () => false,
          onAbort: async () => stop.abort(),
        },
        { onError: swallowAs("orchestrator: Claude Code run signals", undefined) },
      )
    : undefined;
  const cancel = input.cancel ? AbortSignal.any([input.cancel, stop.signal]) : stop.signal;
  const timeLimit =
    input.turnWallClockMs && input.turnWallClockMs > 0 ? input.turnWallClockMs : deps.defaultTurnWallClockMs;
  const deadline = AbortSignal.timeout(
    Math.min(
      2_147_483_647,
      Math.max(1, Math.ceil(timeLimit > 0 ? timeLimit : (deps.runMaxAgeMs ?? CONFIG_DEFAULTS.runMaxAgeMs))),
    ),
  );
  const signal = AbortSignal.any(input.shutdown ? [cancel, input.shutdown, deadline] : [cancel, deadline]);
  const result = (sessionId: string | undefined, userSaved: boolean, error: unknown = signal.reason): TurnResult => {
    if (input.shutdown?.aborted) return { status: "queued", sessionId };
    if (cancel.aborted) return { status: "silent", sessionId, stopped: true };
    return {
      status: "refused",
      sessionId,
      ...(!userSaved ? { refusalKind: "claude_code_unsent" as const } : {}),
      reason: deadline.aborted ? "Claude Code reached this turn's time limit." : errMessage(error),
    };
  };
  return {
    signal,
    cancel,
    result,
    async duringSetup<T>(read: () => Promise<T>, sessionId: string | undefined, userSaved: boolean): Promise<T> {
      try {
        return await withAbort(read, signal);
      } catch (error) {
        if (!signal.aborted) throw error;
        throw new ClaudeCodeSetupCancelled(result(sessionId, userSaved));
      }
    },
    async [Symbol.asyncDispose]() {
      await stopPolling?.();
    },
  };
}

interface ClaudeCodeTurn {
  deps: Pick<
    OrchestratorDeps,
    | "sessions"
    | "advisoryLock"
    | "runs"
    | "securityScreener"
    | "securityScreenTimeoutMs"
    | "replyCheck"
    | "budget"
    | "turnStream"
  >;
  input: OrchestratorInput;
  claudeCode: NonNullable<ReturnType<typeof claudeCodeForTenant>>;
  lifecycle: ReturnType<typeof startClaudeCodeLifecycle>;
  tenant: Tenant;
  actorId: string;
  scopeId: ScopeId;
  threadRef: string;
  storedSession: Session | null;
  priorUser?: Item;
  sessionMode: Pick<SessionFacts, "ephemeral" | "ephemeralOwner" | "fireAndForget">;
  securityPolicy: ResolvedSecurityPolicy;
  recoveredApproval: boolean;
  guidance: ReturnType<typeof turnGuidance>;
  meteredSpendBlock?: () => Promise<string | undefined>;
  serialMeteredCheck?: <T>(check: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  recordMeteredScopeSpend?: (tokens: number, costUsd?: number, outputTokens?: number) => Promise<void> | undefined;
  bindScreenSession: (sessionId: string) => Promise<void>;
  applyApprovals: (
    session: Session,
    writer: SessionWriter,
    approvedChatInput?: ApprovedChatInput,
  ) => Promise<TurnResult | undefined>;
  classifyHistory: (
    payload: string,
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<SecurityScreenVerdict | undefined>;
  titleSession: (session: Session) => Promise<void>;
  audit: (event: Omit<AuditEvent, "at" | "principalId" | "scopeLabel">) => void;
}

export function recoveredClaudeCodeApproval(input: OrchestratorInput, actorId: string, items: readonly Item[]) {
  const approval = input.approval;
  return (
    !!approval?.approved &&
    (input.attempt ?? 1) > 1 &&
    items.some(
      (item) =>
        item.kind === "ElicitationResponse" &&
        item.approved === true &&
        item.elicitId === approval.requestId &&
        item.body.command === "security-screen" &&
        item.body.claudeCodeApprovalDigest === claudeCodeApprovalDigest(input.text) &&
        samePerson(item.author, actorId),
    )
  );
}

export function applyClaudeCodeApprovalDecisions(
  context: Omit<ApprovalDecisionTurn, "commandUses" | "approvedCalls" | "turnEvents" | "setReleasedToolOutput">,
) {
  const turn: ApprovalDecisionTurn = {
    ...context,
    commandUses: new Map(),
    approvedCalls: [],
    turnEvents: [],
    setReleasedToolOutput: () => undefined,
  };
  return applyTurnApprovals(turn, createApprovalDecisions(turn));
}

export async function holdClaudeCodeInput<T>(
  context: Pick<ClaudeCodeTurn, "deps" | "tenant" | "scopeId" | "actorId" | "input" | "applyApprovals"> & {
    signal: AbortSignal;
  },
  session: Session,
  writer: SessionWriter,
  hold: () => Promise<T>,
) {
  return withPrivateClaudeCodeSession(
    context.deps,
    context.tenant,
    session.id,
    context.scopeId,
    context.actorId,
    context.signal,
    async () => {
      if (context.input.declinePendingApprovals && !context.input.approval)
        await context.applyApprovals(session, writer);
      return hold();
    },
  );
}

export async function handleClaudeCodeTurn(turn: ClaudeCodeTurn): Promise<TurnResult> {
  const {
    deps,
    input,
    claudeCode,
    lifecycle,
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
    meteredSpendBlock,
    serialMeteredCheck,
    recordMeteredScopeSpend,
    bindScreenSession,
    applyApprovals,
    classifyHistory,
    titleSession,
    audit,
  } = turn;
  const { signal } = lifecycle;
  const enforceScreen = securityPolicy.screening === "enforce";
  const session =
    storedSession ??
    (await lifecycle.duringSetup(
      () => deps.sessions.getOrCreateByThread(threadRef, "dm", scopeId, undefined, "web", sessionMode, tenant),
      undefined,
      !!priorUser,
    ));
  const whilePrivate = <T>(fn: () => Promise<T>) =>
    withPrivateClaudeCodeSession(deps, tenant, session.id, scopeId, actorId, signal, fn);
  const writer: SessionWriter = {
    sessionId: session.id,
    ...(input.runId ? { turnId: input.runId } : {}),
    ...(input.runLeaseToken ? { runLeaseToken: input.runLeaseToken } : {}),
  };
  let userSaved = !!priorUser;
  let approvedInput: ApprovedChatInput | undefined;
  const historyObservation = new AbortController();
  let observingHistory: Promise<unknown> | undefined;
  try {
    if (!(await whilePrivate(async () => true))) {
      return {
        status: "refused",
        sessionId: session.id,
        ...(!userSaved ? { refusalKind: "claude_code_route_changed" as const } : {}),
        reason: "Claude Code requires a private personal chat.",
      };
    }
    await withAbort(() => deps.sessions.addParticipant(session.id, actorId), signal);
    await withAbort(() => bindScreenSession(session.id), signal);
    const standingGuidance = await withAbort(guidance, signal);
    const promptBudget = MAX_CONTEXT_TOKENS - countFullTokens(standingGuidance?.trim() ?? "");
    let historyUnavailable = false;
    let historyScreenLimited = false;
    let historyContextLimited = false;
    let historyStdinLimited = false;
    const maxStdinBytes = claudeCode.brokerStdin ? undefined : Infinity;
    let historyFlagged = false;
    let historyDeferred = false;
    const screenChars = MAX_SCREEN_CHARS;
    const prepared = await withAbort(
      () =>
        claudeCodePrompt(
          claudeCodeHistory(deps.sessions, tenant, session.id, priorUser?.seq, signal),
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
            const screeningSignal = AbortSignal.any([signal, screeningDeadline, historyObservation.signal]);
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
                !!deps.securityScreener,
              );
            if (!enforceScreen) {
              observingHistory = reviewHistory().catch(
                swallowAs("orchestrator: observed Claude Code history", undefined),
              );
              return messages;
            }
            const screened = await reviewHistory();
            historyUnavailable = screened.unavailable;
            historyDeferred = screened.deferred === true;
            historyFlagged = !historyDeferred && screened.allowed.length < window.length;
            return screened.allowed;
          },
          enforceScreen ? screenChars : Infinity,
          (limit) => {
            if (limit === "screen") historyScreenLimited = true;
            else if (limit === "stdin") historyStdinLimited = true;
            else historyContextLimited = true;
          },
          maxStdinBytes,
        ),
      signal,
    );
    if (!prepared)
      return {
        status: "refused",
        sessionId: session.id,
        ...(!priorUser ? { refusalKind: "claude_code_unsent" as const } : {}),
        reason: claudeCode.brokerStdin
          ? "This message exceeds the Claude Code context budget or 512 KiB request limit."
          : "This message exceeds the Claude Code context budget.",
      };
    if (historyUnavailable)
      return {
        status: "refused",
        sessionId: session.id,
        ...(!priorUser ? { refusalKind: "claude_code_unsent" as const } : {}),
        reason: "QM could not screen earlier messages for Claude Code.",
      };
    const gatewayBlock = async (): Promise<string | undefined> => {
      try {
        const capBlock = await meteredSpendBlock?.();
        if (capBlock) return capBlock;
        if ((await deps.budget?.check(tenant, actorId))?.allowed === false) return "The user budget is exhausted.";
      } catch (error) {
        reportFailure("Claude Code reply-check budget", error);
        throw new GatewayDecisionBudgetError("QM could not verify the reply-check budget.", { cause: error });
      }
    };
    const invokeGateway: InvokeGatewayDecision = (invoke, decisionSignal) => {
      const check = async () => {
        decisionSignal.throwIfAborted();
        const blocked = await withAbort(gatewayBlock, decisionSignal);
        if (blocked) throw new GatewayDecisionBudgetError(blocked);
        decisionSignal.throwIfAborted();
        return invoke();
      };
      return serialMeteredCheck ? serialMeteredCheck(check, decisionSignal) : check();
    };
    const replyCheck = await withAbort(
      async () =>
        deps.replyCheck?.({
          surfaceName: "web",
          classifyMeteredProviders: true,
          guidance: async () => standingGuidance,
          input: input.text,
          turn: {
            tenant,
            actorId: actorId,
            scopeLabel: scopeId,
            sessionId: session.id,
            runId: input.runId,
            cancel: signal,
            invokeGateway,
            ...(recordMeteredScopeSpend
              ? {
                  recordGatewayUsage: async (tokens, usage) => {
                    const model =
                      (usage?.servedModel ? resolveModel(usage.servedModel) : undefined) ??
                      (usage ? resolveModel(usage.model) : undefined);
                    const output = usage?.outputTokens ?? 0;
                    const cost = model
                      ? estimateCostUsd(tokens, model.cost.input) + estimateCostUsd(output, model.cost.output)
                      : estimateCostUsd(tokens + output);
                    await recordMeteredScopeSpend(tokens, cost, output);
                  },
                }
              : {}),
          },
        }),
      signal,
    );
    const replyCheckBudgetBlock = async (): Promise<string | undefined> => {
      if (!replyCheck?.usesMetered) return undefined;
      try {
        return await gatewayBlock();
      } catch (error) {
        if (!(error instanceof GatewayDecisionBudgetError)) throw error;
        return error.message;
      }
    };
    const replyCheckBudgetRefusal = (why: string): TurnResult => ({
      status: "refused",
      sessionId: session.id,
      reason: `QM's reply check requires metered model access. ${why}`,
    });
    if (replyCheck?.requiresMetered) {
      const block = await withAbort(replyCheckBudgetBlock, signal);
      if (block)
        return {
          ...replyCheckBudgetRefusal(block),
          ...(!priorUser && !input.approval ? { refusalKind: "claude_code_unsent" as const } : {}),
        };
    }
    approvedInput = {
      message: {
        kind: "UserMessage",
        author: actorId,
        text: pgTextSafe(input.text),
        body: { speakerId: actorId, model: CLAUDE_CODE_MODEL },
      },
    };
    if (!recoveredApproval && (input.approval || input.declinePendingApprovals)) {
      const outcome = await whilePrivate(() =>
        applyApprovals(session, writer, input.approval?.approved && !priorUser ? approvedInput : undefined),
      );
      if (outcome === null)
        return {
          status: "refused",
          sessionId: session.id,
          ...(!priorUser ? { refusalKind: "claude_code_route_changed" as const } : {}),
          reason: "Claude Code requires a private personal chat.",
        };
      if (outcome) return outcome;
    }
    const user =
      priorUser ??
      approvedInput.saved ??
      (await whilePrivate(() => deps.sessions.append({ ...writer, claudeCodeChat: true }, approvedInput!.message)));
    if (!user)
      return {
        status: "refused",
        sessionId: session.id,
        refusalKind: "claude_code_route_changed",
        reason: "Claude Code requires a private personal chat.",
      };
    userSaved = true;
    if (input.runId && deps.runs) await withAbort(() => deps.runs!.noteTurnUserSeq(input.runId!, user.seq), signal);
    if (!session.title && !session.ephemeral) await withAbort(() => titleSession(session), signal);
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
                } else await spawn();
                return true;
              });
              if (!dispatched) throw new ClaudeCodeError("Claude Code requires a private personal chat.");
            },
          });
          return reply;
        },
        signal,
      );
    let reply = pgTextSafe(await ask(prepared));
    if (replyCheck?.enforce) {
      const checked = { retry: 0, prod: 0 };
      for (;;) {
        let verdict: ReplyVerdict | undefined;
        try {
          verdict = await withAbort(() => replyCheck.check(reply), signal);
        } catch (error) {
          if (error instanceof GatewayDecisionBudgetError) return replyCheckBudgetRefusal(error.message);
          throw error;
        }
        if (!verdict) break;
        const prompt =
          checked[verdict.action] < REPLY_CHECK_LIMITS[verdict.action]
            ? claudeCodeRevisionPrompt(
                prepared,
                reply,
                verdict,
                promptBudget,
                (limit) => {
                  if (limit === "stdin") historyStdinLimited = true;
                  else historyContextLimited = true;
                },
                maxStdinBytes,
              )
            : null;
        if (!prompt) {
          if (verdict.action === "prod") break;
          return {
            status: "refused",
            sessionId: session.id,
            reason: "QM's reply check could not get a passing revision. Try rephrasing your request.",
          };
        }
        checked[verdict.action]++;
        reply = pgTextSafe(await ask(prompt));
      }
    }
    const historyNotice = [
      historyDeferred && "QM omitted some earlier messages because history screening ran out of time.",
      historyFlagged && "QM omitted some earlier messages that did not pass screening.",
      historyScreenLimited && "QM omitted some earlier messages because they did not fit within one screening request.",
      historyStdinLimited && "QM omitted some earlier messages to fit the Claude Code stdin limit.",
      historyContextLimited && "QM omitted some earlier messages to fit Claude Code’s context limit.",
    ]
      .filter(Boolean)
      .join("\n\n");
    signal.throwIfAborted();
    const answer = await whilePrivate(async () => {
      const saved = await deps.sessions.append(
        { ...writer, claudeCodeReplySaved: true },
        {
          kind: "AgentMessage",
          text: reply,
          body: { model: CLAUDE_CODE_MODEL, ...(historyNotice ? { claudeCodeHistoryNotice: historyNotice } : {}) },
        },
      );
      if (input.runId) {
        deps.turnStream.publish(input.runId, claudeCodeDisplayReply(saved));
        if (deps.turnStream.startOffset(input.runId) === 0) deps.turnStream.markReplyDone(input.runId);
      }
      return saved;
    });
    audit({ action: "model.claude-code", resource: session.id, status: answer ? "ok" : "refused" });
    if (!answer)
      return {
        status: "refused",
        sessionId: session.id,
        reason: "Claude Code requires a private personal chat.",
      };
    const observeReply = replyCheck?.enforce ? replyCheck.observe : replyCheck?.check;
    if (replyCheck && observeReply) {
      const metered = replyCheck.enforce ? replyCheck.observesMetered : replyCheck.usesMetered;
      const observe = async () => {
        const block = metered ? await withAbort(gatewayBlock, signal).catch(() => "Budget unavailable.") : undefined;
        signal.throwIfAborted();
        await observeReply(reply, !block);
      };
      const failure = swallowAs("orchestrator: observed reply check", undefined);
      if (metered) await observe().catch(failure);
      else void withAbort(observe, signal).catch(failure);
    }
    return {
      status: "ok",
      sessionId: session.id,
      reply: claudeCodeDisplayReply(answer),
      sourceUserSeq: user.seq,
      sourceAssistantEntrySeq: answer.seq,
    };
  } catch (error) {
    userSaved ||= !!approvedInput?.saved;
    if (error instanceof ChatRouteConflict)
      return {
        status: "refused",
        sessionId: session.id,
        refusalKind: "claude_code_route_changed",
        reason: error.message,
      };
    if (!signal.aborted && !(error instanceof ClaudeCodeError)) throw error;
    audit({ action: "model.claude-code", resource: session.id, status: "refused" });
    if (!input.shutdown?.aborted && lifecycle.cancel.aborted && userSaved)
      await withPrivateClaudeCodeSession(
        deps,
        tenant,
        session.id,
        scopeId,
        actorId,
        input.shutdown ?? new AbortController().signal,
        () => deps.sessions.append(writer, { kind: "Stop", body: { reason: USER_STOP } }),
      ).catch(swallowAs("Claude Code: record user stop", null));
    return lifecycle.result(session.id, userSaved, error);
  } finally {
    historyObservation.abort();
    await observingHistory;
    if (input.runId) deps.turnStream.end(input.runId);
  }
}
