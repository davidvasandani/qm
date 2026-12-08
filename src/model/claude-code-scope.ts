import { claudeCodeForTenant } from "../config.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { appEditSlug } from "../../plugins/chassis/src/app-edit.ts";
import { meetingIdOf } from "../api/meeting-header.ts";
import { freshWebThread, ownsWebThread, personIds, samePerson } from "../directory/person.ts";
import { hashId } from "../util/crypto.ts";
import { uuidSchema } from "../util/ids.ts";
import { personalScope, type Session, type TurnRequest } from "../types.ts";

export function allowsClaudeCode(
  owner: string,
  actor: string,
  scope: string,
  input: Pick<
    TurnRequest,
    | "clientSurface"
    | "origin"
    | "botActor"
    | "sessionSenderId"
    | "delegatingRunId"
    | "personaId"
    | "proactiveOpener"
    | "attachments"
    | "fireAndForget"
    | "conversationHeader"
    | "surfaceOrigin"
    | "surfaceBriefing"
  > & { surface?: string; conversation: Pick<TurnRequest["conversation"], "kind" | "threadRef" | "audience"> },
): boolean {
  const { threadRef, kind, audience } = input.conversation;
  const welcome = personIds(actor).some((id) => {
    const prefix = `web:${id}:welcome:`;
    return threadRef.startsWith(prefix) && uuidSchema.safeParse(threadRef.slice(prefix.length)).success;
  });
  return (
    samePerson(actor, owner) &&
    scope === personalScope(actor) &&
    input.surface === "web" &&
    input.clientSurface === "browser" &&
    input.origin?.kind === "human" &&
    kind === "dm" &&
    ownsWebThread(threadRef, actor) &&
    (freshWebThread(threadRef, actor) || welcome || threadRef === `web:${actor}:default`) &&
    (!audience || audience.every((person) => samePerson(person.externalId, actor))) &&
    !appEditSlug(threadRef, actor) &&
    !meetingIdOf(threadRef) &&
    !input.botActor &&
    !input.sessionSenderId &&
    !input.delegatingRunId &&
    !input.personaId &&
    !input.proactiveOpener &&
    !input.attachments?.length &&
    !input.fireAndForget &&
    !input.conversationHeader &&
    !input.surfaceBriefing &&
    !input.surfaceOrigin
  );
}

export function isPinnedPrivateClaudeCodeChat(session: Session, scope: string): boolean {
  return (
    session.claudeCodeChat === true && session.scopeId === scope && session.type === "dm" && session.surface === "web"
  );
}

export function isPersonalClaudeCodeSession(session: Session, scope: string): boolean {
  return (
    session.scopeId === scope &&
    session.type === "dm" &&
    session.surface === "web" &&
    !session.parentSessionId &&
    !session.sideChat &&
    !session.fireAndForget &&
    !session.personaId &&
    !session.meetingId &&
    !session.botWork
  );
}

export async function usesClaudeCodeRoute(
  sessions: SessionStore,
  stored: Session | null,
  scope: string,
  includeEmpty = true,
) {
  if (!stored) return includeEmpty;
  if (!isPersonalClaudeCodeSession(stored, scope)) return false;
  if (stored.claudeCodeChat !== undefined) return stored.claudeCodeChat;
  if (!includeEmpty) return false;
  const [first] = await sessions.getItems(stored.id, {
    messagesOnly: true,
    transcript: true,
    oldestFirst: true,
    limit: 1,
  });
  return !first;
}

export async function claudeCodeRoute(
  sessions: SessionStore,
  tenantId: string,
  user: string,
  turn: Parameters<typeof allowsClaudeCode>[3] & { regularChat?: boolean },
  stored: Session | null,
) {
  const scope = personalScope(user);
  if (turn.regularChat || !allowsClaudeCode(user, user, scope, turn)) {
    if (
      stored &&
      isPinnedPrivateClaudeCodeChat(stored, scope) &&
      turn.surface === "web" &&
      turn.clientSurface === "browser" &&
      turn.origin?.kind === "human" &&
      turn.conversation.kind === "dm"
    )
      return "incompatible";
    return "regular";
  }
  const configured = samePerson(claudeCodeForTenant(tenantId)?.owner, user);
  if (!(await usesClaudeCodeRoute(sessions, stored, scope, configured)))
    return stored && isPinnedPrivateClaudeCodeChat(stored, scope) ? "incompatible" : "regular";
  return configured ? "configured" : "unavailable";
}

export const claudeCodeApprovalDigest = (text: string): string => hashId([text], 64);
