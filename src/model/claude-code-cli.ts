import { claudeCodeHistoryEntryChars, claudeCodeHistoryPayload } from "./claude-code-history.ts";
import type { ReplyVerdict } from "../agent/agent.ts";
import { COMPACT_KEEP_PERCENT } from "../agent/context-compaction.ts";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { withAbort } from "../util/async.ts";
import { countTokens } from "../util/tokens.ts";
import type { claudeCodeConfig } from "../config.ts";

type Config = NonNullable<ReturnType<typeof claudeCodeConfig>>;

export const CLAUDE_CODE_MODEL = "claude-code";
export const AUTOMATIC_CLAUDE_CODE_MODEL = "claude-code:auto";

export const isClaudeCodeModel = (model: string | undefined): boolean =>
  model === CLAUDE_CODE_MODEL || model === AUTOMATIC_CLAUDE_CODE_MODEL;
const CLAUDE_CODE_SIGN_IN = "Sign in to Claude Code on this server to continue.";

export class ClaudeCodeError extends Error {}

export class ClaudeCodeSignInError extends ClaudeCodeError {}

type Dispatch = (spawn: () => void) => Promise<void>;

const CLAUDE_CODE_SUPERVISOR = `
  const { spawn } = require("node:child_process");
  const [bin, ...args] = process.argv.slice(1);
  let child;
  let finished = false;
  function stop() {
    if (finished) return;
    if (process.platform !== "win32") process.kill(-process.pid, "SIGKILL");
    else child?.kill("SIGKILL");
  }
  process.on("disconnect", stop);
  if (!process.connected) stop();
  else {
    child = spawn(bin, args, { stdio: "inherit" });
    child.on("error", error => {
      process.send?.({ spawnError: error.code });
    });
    child.on("close", (code, signal) => {
      finished = true;
      if (signal) process.send?.({ signal });
      process.exitCode = code ?? 1;
      if (process.connected) process.disconnect();
    });
  }
`;

function validatedErrorCode(code: unknown): string | undefined {
  return typeof code === "string" && (Object.hasOwn(constants.errno, code) || Object.hasOwn(constants.signals, code))
    ? code
    : undefined;
}

function cliSetupFailure(error: unknown): never {
  console.warn("[claude-code] could not prepare the temporary working directory", {
    code: validatedErrorCode((error as NodeJS.ErrnoException | null)?.code) ?? "UNKNOWN",
  });
  throw new ClaudeCodeError("Claude Code on this server could not prepare the request.");
}

async function invoke(
  config: Config,
  args: string[],
  timeout: number | undefined,
  signal?: AbortSignal,
  prompt?: string,
  dispatch?: Dispatch,
  guidance?: string,
) {
  const cwd = await mkdtemp(join(tmpdir(), "qm-claude-")).catch(cliSetupFailure);
  const auth = args[0] === "auth";
  try {
    if (guidance?.trim()) {
      const guidanceFile = join(cwd, "standing-guidance.txt");
      await writeFile(guidanceFile, guidance.trim(), { mode: 0o600 }).catch(cliSetupFailure);
      args = [...args, "--append-system-prompt-file", guidanceFile];
    }
    let stopLaunched: ((reason: unknown) => void) | undefined;
    let pendingDispatch: Promise<void> | undefined;
    const response = new Promise<{ authOutput: string; result?: CliResult }>((resolve, reject) => {
      const launch = () => {
        signal?.throwIfAborted();
        const processGroup = process.platform !== "win32";
        const child = spawn(process.execPath, ["-e", CLAUDE_CODE_SUPERVISOR, "--", config.bin, ...args], {
          cwd,
          env: { HOME: config.home, PATH: config.path, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
          detached: processGroup,
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        });
        const { stdin, stdout, stderr: stderrStream } = child;
        let stopped = false;
        const stop = (reason: unknown) => {
          stopped = true;
          cleanup();
          try {
            if (processGroup && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
          stdin!.destroy();
          stdout!.destroy();
          stderrStream!.destroy();
          reject(reason);
        };
        stopLaunched = stop;
        const abort = () => stop(signal?.reason);
        const timer =
          timeout &&
          setTimeout(() => {
            stop(new ClaudeCodeError("Claude Code sign-in check timed out."));
          }, timeout);
        function cleanup() {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        }
        signal?.addEventListener("abort", abort, { once: true });
        if (timer) timer.unref();
        let authOutput = "";
        let result: CliResult | undefined;
        const stderrHash = createHash("sha256");
        let stderrBytes = 0;
        let spawnError: NodeJS.ErrnoException | undefined;
        let cliSpawnError: string | undefined;
        let cliSignal: string | undefined;
        child.on("message", (message) => {
          const diagnostic = message as { spawnError?: unknown; signal?: unknown } | null;
          cliSpawnError ??= validatedErrorCode(diagnostic?.spawnError);
          cliSignal ??= validatedErrorCode(diagnostic?.signal);
        });
        if (auth) {
          stdout!.setEncoding("utf8").on("data", (chunk: string) => {
            authOutput += chunk;
          });
        } else {
          const lines = createInterface({ input: stdout!, crlfDelay: Infinity });
          lines.on("line", (line) => {
            result = terminalResult(line) ?? result;
          });
          lines.on("error", (error: NodeJS.ErrnoException) => {
            spawnError ??= error;
          });
        }
        stderrStream!.on("data", (chunk: Buffer) => {
          stderrBytes += chunk.length;
          stderrHash.update(chunk);
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          spawnError = error;
        });
        child.on("close", (code, killedBy) => {
          stopLaunched = undefined;
          cleanup();
          if (stopped) return;
          if (spawnError || cliSpawnError || (code !== 0 && !(auth && code === 1 && authOutput))) {
            const spawnCode = validatedErrorCode(spawnError?.code) ?? cliSpawnError;
            console.warn("[claude-code] process failed", {
              operation: auth ? "auth-status" : "chat",
              code: spawnCode ?? code,
              signal: cliSignal ?? killedBy,
              diagnostic:
                (spawnCode ? SPAWN_DIAGNOSTICS.get(spawnCode) : undefined) ??
                resultDiagnostic(result) ??
                "unclassified CLI failure",
              ...(stderrBytes ? { stderrBytes, diagnosticId: stderrHash.digest("hex").slice(0, 16) } : {}),
            });
            return reject(new ClaudeCodeError("Claude Code on this server did not complete the request."));
          }
          resolve({ authOutput, result });
        });
        stdin!.on("error", () => undefined);
        stdin!.end(prompt);
      };
      if (!dispatch) launch();
      else
        pendingDispatch = Promise.resolve()
          .then(() => dispatch(launch))
          .catch((error: unknown) => {
            stopLaunched?.(error);
            throw error;
          });
    });
    const [output] = await Promise.all([response, pendingDispatch]);
    return output;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
      console.warn("[claude-code] could not remove the temporary working directory", {
        code: validatedErrorCode(error.code) ?? "UNKNOWN",
      });
    });
  }
}

const SPAWN_DIAGNOSTICS = new Map([
  ["ENOENT", "CLI executable or input file missing"],
  ["EACCES", "CLI local access denied"],
  ["EPERM", "CLI local access denied"],
  ["EISDIR", "CLI wrapper or input file could not be opened"],
]);

type CliResult = { type?: string; subtype?: string; is_error?: boolean; result?: string };

function terminalResult(line: string): CliResult | undefined {
  try {
    const event = JSON.parse(line) as CliResult | null;
    return event?.type === "result" ? event : undefined;
  } catch {
    return undefined;
  }
}

function resultDiagnostic(result: CliResult | undefined): string | undefined {
  switch (result?.subtype) {
    case "error_max_budget_usd":
    case "error_max_turns":
      return "CLI usage limit reached";
    case "error_during_execution":
      return "CLI execution failed";
    default:
      return result?.is_error ? "CLI returned an error result" : undefined;
  }
}

const authChecks = new Map<string, Promise<void>>();

export function checkClaudeCodeAuth(config: Config): Promise<void> {
  const key = JSON.stringify([config.bin, config.home, config.path]);
  const existing = authChecks.get(key);
  if (existing) return existing;
  const check = probeClaudeCodeAuth(config)
    .catch((error: unknown) => {
      if (!(error instanceof ClaudeCodeError)) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        console.warn("[claude-code] could not run sign-in check", {
          code: validatedErrorCode(code) ?? "UNKNOWN",
        });
      }
      throw error;
    })
    .finally(() => authChecks.delete(key));
  authChecks.set(key, check);
  return check;
}

async function probeClaudeCodeAuth(config: Config) {
  const { authOutput } = await invoke(config, ["auth", "status"], 10_000);
  const status = parseCliJson(authOutput);
  if (typeof status?.loggedIn !== "boolean") {
    console.warn("[claude-code] auth status returned an invalid response");
    throw new ClaudeCodeError("Claude Code on this server returned an invalid response.");
  }
  if (
    status?.loggedIn !== true ||
    status.apiProvider !== "firstParty" ||
    (status.authMethod !== "claude.ai" && status.authMethod !== "oauth_token")
  )
    throw new ClaudeCodeSignInError(CLAUDE_CODE_SIGN_IN);
}

function parseCliJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    console.warn("[claude-code] auth status returned invalid JSON");
    throw new ClaudeCodeError("Claude Code on this server returned an invalid response.");
  }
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
): Promise<string | null> {
  const current = JSON.stringify({ role: "user", text });
  const envelope = (prior: readonly string[]) => `[${[...prior, current].join(",")}]`;
  const required = envelope([]);
  const currentTokens = countTokens(required);
  if (currentTokens > maxTokens) return null;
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
    historyTokens += countTokens(`${message},`);
    if (historyTokens > historyBudget) break;
    candidates.push(message);
  }
  const chronological = candidates.reverse();
  const fits = (start: number) => countTokens(envelope(chronological.slice(start))) <= maxTokens;
  const prior = fits(0) ? chronological : chronological.slice(fittingHistoryStart(chronological.length, fits));
  return envelope(prior.length ? await admitHistory(prior) : prior);
}

export function claudeCodeRevisionPrompt(prepared: string, draft: string, verdict: ReplyVerdict, maxTokens: number) {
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
  const fits = (prompt: string) => countTokens(prompt) <= maxTokens;
  const full = envelope(0);
  if (fits(full)) return full;
  if (!fits(envelope(history.length))) return null;
  return envelope(fittingHistoryStart(history.length, (start) => fits(envelope(start))));
}

export async function runClaudeCode(
  config: Config,
  prompt: string,
  {
    signal,
    dispatch,
    authChecked,
    guidance,
  }: {
    signal: AbortSignal;
    dispatch: Dispatch;
    authChecked?: boolean;
    guidance?: string;
  },
) {
  if (!authChecked) await withAbort(() => checkClaudeCodeAuth(config), signal);
  const { result } = await invoke(
    config,
    [
      "--print",
      "--verbose",
      "--output-format",
      "stream-json",
      "--tools",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--setting-sources",
      "",
      "--settings",
      '{"disableAllHooks":true,"enabledPlugins":{},"autoMemoryEnabled":false}',
      "--permission-mode",
      "dontAsk",
      "--disable-slash-commands",
      "--no-session-persistence",
    ],
    undefined,
    signal,
    prompt,
    dispatch,
    guidance,
  );
  if (
    result?.subtype === "success" &&
    result.is_error === false &&
    typeof result.result === "string" &&
    result.result.trim()
  )
    return result.result;
  console.warn("[claude-code] chat returned no reply", {
    diagnostic: resultDiagnostic(result) ?? (result?.is_error ? "CLI returned an error result" : "missing reply"),
  });
  throw new ClaudeCodeError("Claude Code on this server did not return a reply.");
}
