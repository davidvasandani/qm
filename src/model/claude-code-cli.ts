import { claudeCodeHistoryEntryChars, claudeCodeHistoryPayload } from "./claude-code-history.ts";
import type { ReplyVerdict } from "../agent/agent.ts";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withAbort } from "../util/async.ts";
import { hashId } from "../util/crypto.ts";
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

type Dispatch = (start: () => Promise<void>) => Promise<void>;

const CLAUDE_CODE_SUPERVISOR = `
  const { spawn } = require("node:child_process");
  const { rmSync, writeFileSync } = require("node:fs");
  const { join } = require("node:path");
  const [bin, ...args] = process.argv.slice(1);
  let child;
  let guidanceFile;
  let finished = false;
  function removeGuidance() {
    if (!guidanceFile) return;
    try { rmSync(guidanceFile, { force: true }); } catch (error) {
      if (process.connected) process.send?.({ cleanupError: error.code });
    }
  }
  function stop() {
    removeGuidance();
    if (finished) return;
    if (process.platform !== "win32") process.kill(-process.pid, "SIGKILL");
    else child?.kill("SIGKILL");
  }
  process.on("disconnect", stop);
  if (!process.connected) stop();
  else process.once("message", ({ guidance }) => {
    if (!process.connected) return stop();
    if (guidance) {
      guidanceFile = join(process.cwd(), "standing-guidance.txt");
      try {
        writeFileSync(guidanceFile, guidance, { mode: 0o600 });
        args.push("--append-system-prompt-file", guidanceFile);
      } catch (error) {
        process.send?.({ setupError: error.code });
        process.exitCode = 1;
        finished = true;
        return process.disconnect();
      }
    }
    child = spawn(bin, args, { stdio: "inherit" });
    child.once("spawn", () => {
      if (process.connected) process.send?.({ started: true });
    });
    child.on("error", error => {
      process.send?.({ spawnError: error.code });
    });
    child.on("close", (code, signal) => {
      finished = true;
      if (signal) process.send?.({ signal });
      process.exitCode = code ?? 1;
      if (process.connected) process.disconnect();
    });
  });
`;

function validatedErrorCode(code: unknown): string | undefined {
  return typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : undefined;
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
  const outputLimit = 4 * 1024 * 1024;
  try {
    let stopLaunched: ((reason: unknown) => void) | undefined;
    let pendingDispatch: Promise<void> | undefined;
    const response = new Promise<string>((resolve, reject) => {
      const launch = () => {
        signal?.throwIfAborted();
        const started = Promise.withResolvers<void>();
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
          started.resolve();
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
        let output = "";
        let line = "";
        let lineBytes = 0;
        let oversize = false;
        let stderr = "";
        let spawnError: NodeJS.ErrnoException | undefined;
        let cliSpawnError: string | undefined;
        let cliSignal: string | undefined;
        let setupError: string | undefined;
        child.on("message", (message) => {
          const diagnostic = message as {
            started?: boolean;
            spawnError?: unknown;
            signal?: unknown;
            setupError?: unknown;
            cleanupError?: unknown;
          } | null;
          if (diagnostic?.started && !stopped) {
            stdin!.end(prompt);
            started.resolve();
          }
          cliSpawnError ??= validatedErrorCode(diagnostic?.spawnError);
          cliSignal ??= validatedErrorCode(diagnostic?.signal);
          setupError ??= validatedErrorCode(diagnostic?.setupError);
          if (diagnostic?.cleanupError)
            console.warn("[claude-code] could not remove temporary guidance", {
              code: validatedErrorCode(diagnostic.cleanupError) ?? "UNKNOWN",
            });
        });
        function recordLine(part: string, end: boolean) {
          lineBytes += Buffer.byteLength(part);
          if (lineBytes <= outputLimit) line += part;
          if (!end) return;
          if (lineBytes > outputLimit) oversize = true;
          else if (terminalResult(line)) output = line;
          line = "";
          lineBytes = 0;
        }
        stdout!.setEncoding("utf8").on("data", (chunk: string) => {
          if (auth) {
            if (output.length + chunk.length <= outputLimit) output += chunk;
            else oversize = true;
            return;
          }
          const parts = chunk.split("\n");
          const tail = parts.pop()!;
          for (const part of parts) recordLine(part, true);
          recordLine(tail, false);
        });
        stderrStream!.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk.slice(0, Math.max(0, 4096 - stderr.length));
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          spawnError = error;
        });
        child.on("close", (code, killedBy) => {
          stopLaunched = undefined;
          cleanup();
          started.resolve();
          if (stopped) return;
          if (setupError) {
            console.warn("[claude-code] could not prepare the temporary working directory", { code: setupError });
            return reject(new ClaudeCodeError("Claude Code on this server could not prepare the request."));
          }
          if (!auth && lineBytes) recordLine("", true);
          if (spawnError || cliSpawnError || (code !== 0 && !(auth && code === 1 && output))) {
            const spawnCode = spawnError?.code ?? cliSpawnError;
            const diagnostic =
              (spawnCode ? SPAWN_DIAGNOSTICS.get(spawnCode) : undefined) ??
              resultDiagnostic(terminalResult(output)) ??
              cliDiagnostic(stderr);
            console.warn("[claude-code] process failed", {
              operation: auth ? "auth-status" : "chat",
              code: spawnCode ?? code,
              signal: cliSignal ?? killedBy,
              ...(diagnostic === "unsupported CLI option" ? { rejectedOption: rejectedCliOption(stderr, args) } : {}),
              diagnostic: diagnostic ?? (output && !auth ? "CLI returned an error result" : "unclassified CLI failure"),
              ...(!diagnostic && stderr
                ? {
                    redactedDiagnostic: redactedCliDiagnostic(stderr),
                    diagnosticId: hashId([stderr.slice(0, 1024)], 16),
                  }
                : {}),
            });
            return reject(
              !auth && diagnostic === "CLI authentication failed"
                ? new ClaudeCodeSignInError(CLAUDE_CODE_SIGN_IN)
                : new ClaudeCodeError("Claude Code on this server did not complete the request."),
            );
          }
          if (oversize && (auth || !output))
            return reject(new ClaudeCodeError("Claude Code exceeded QM’s 4 MiB response limit."));
          resolve(output);
        });
        child.send({ guidance: guidance?.trim() }, (error) => {
          if (error && !stopped && child.pid) {
            console.warn("[claude-code] supervisor IPC could not start", {
              code: validatedErrorCode((error as NodeJS.ErrnoException).code) ?? "UNKNOWN",
            });
            stop(new ClaudeCodeError("Claude Code on this server could not prepare the request."));
          }
        });
        stdin!.on("error", () => undefined);
        return started.promise;
      };
      if (!dispatch) pendingDispatch = launch();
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

const OPERATOR_DIAGNOSTIC_WORDS = new Set(
  (
    "abort aborted authentication binary certificate command configuration connect connection credentials " +
    "decrypt directory discover dns download endpoint error exception exec executable exit expired failed " +
    "fetch filesystem format handshake hook installation invalid io json key library local managed mcp " +
    "missing module network node oauth open parse path permission plugin policy profile quota read " +
    "refused rejected revoked sandbox settings shell signal socket spawn token timeout tls transport " +
    "unavailable unsupported version wrapper write"
  ).split(" "),
);

function redactedCliDiagnostic(stderr: string): string {
  const words =
    stderr
      .slice(0, 1024)
      .toLowerCase()
      .match(/[a-z][a-z0-9_-]*/g) ?? [];
  const diagnostic = words.map((word) => (OPERATOR_DIAGNOSTIC_WORDS.has(word) ? word : "[redacted]"));
  return diagnostic
    .filter((word, i) => word !== "[redacted]" || diagnostic[i - 1] !== word)
    .slice(0, 24)
    .join(" ");
}

const SPAWN_DIAGNOSTICS = new Map([
  ["ENOENT", "CLI executable or input file missing"],
  ["EACCES", "CLI local access denied"],
  ["EPERM", "CLI local access denied"],
  ["EISDIR", "CLI wrapper or input file could not be opened"],
]);

function rejectedCliOption(stderr: string, args: readonly string[]): string | undefined {
  const option = /(?:unknown|unrecognized) option\s+['"`]?(-{1,2}[a-z][a-z0-9-]*)/i.exec(stderr.slice(0, 1024))?.[1];
  return option && args.includes(option) ? option : undefined;
}

function cliDiagnostic(stderr: string): string | undefined {
  const message = stderr.slice(0, 1024).toLowerCase();
  const includes = (...parts: string[]) => parts.some((part) => message.includes(part));
  if (message.includes("unknown option") || message.includes("unrecognized option")) return "unsupported CLI option";
  if (message.includes("not logged in") || message.includes("authentication") || message.includes("unauthorized"))
    return "CLI authentication failed";
  if (message.includes("rate limit") || message.includes("quota") || message.includes("usage limit"))
    return "CLI usage limit reached";
  if (message.includes("overloaded") || message.includes("service unavailable")) return "CLI service unavailable";
  if (
    includes(
      "invalid configuration",
      "invalid settings",
      "failed to parse",
      "malformed configuration",
      "malformed settings",
    )
  )
    return "CLI settings could not be parsed";
  if (includes("permission denied", "access denied", "eacces")) return "CLI local access denied";
  if (includes("cannot open", "cannot read", "eisdir")) return "CLI wrapper or input file could not be opened";
  if (includes("command not found", "module not found", "err_module_not_found", "cannot find module"))
    return "CLI installation or dependency missing";
  if (includes("no such file or directory", "enoent")) return "CLI executable or input file missing";
  if (message.includes("connection") || message.includes("network")) return "CLI connection failed";
  return undefined;
}

type CliResult = { type?: string; subtype?: string; is_error?: boolean; result?: string; errors?: unknown };

function terminalResult(stdout: string): CliResult | undefined {
  for (const line of stdout.trim().split("\n").reverse()) {
    try {
      const event = JSON.parse(line) as CliResult | null;
      if (event?.type === "result") return event;
    } catch {
      continue;
    }
  }
  return undefined;
}

function resultDiagnostic(result: CliResult | undefined): string | undefined {
  if (!result) return undefined;
  if (result.subtype === "error_max_budget_usd" || result.subtype === "error_max_turns")
    return "CLI usage limit reached";
  const message = Array.isArray(result.errors) ? result.errors.find((text) => typeof text === "string") : result.result;
  return typeof message === "string" ? cliDiagnostic(message) : undefined;
}

const authChecks = new Map<string, Promise<void>>();
const AUTH_REUSE_MS = 30_000;
let recentAuth: { key: string; expiresAt: number } | undefined;

function authKey(config: Config): string {
  return JSON.stringify([config.bin, config.home, config.path]);
}

function forgetAuth(key: string): void {
  if (recentAuth?.key === key) recentAuth = undefined;
}

export function checkClaudeCodeAuth(config: Config, reuseRecent = false): Promise<void> {
  const key = authKey(config);
  const existing = authChecks.get(key);
  if (existing) return existing;
  if (reuseRecent && recentAuth?.key === key && recentAuth.expiresAt > Date.now()) return Promise.resolve();
  forgetAuth(key);
  const check = probeClaudeCodeAuth(config)
    .then(() => {
      recentAuth = { key, expiresAt: Date.now() + AUTH_REUSE_MS };
    })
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
  const stdout = await invoke(config, ["auth", "status"], 10_000);
  const status = parseCliJson(stdout);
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
  let tokens = countTokens(required);
  if (tokens > maxTokens) return null;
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
    tokens += countTokens(`${message},`);
    if (tokens > maxTokens) break;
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
  const stdout = await invoke(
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
  ).catch((error: unknown) => {
    forgetAuth(authKey(config));
    throw error;
  });
  const result = terminalResult(stdout);
  if (
    result?.subtype === "success" &&
    result.is_error === false &&
    typeof result.result === "string" &&
    result.result.trim()
  )
    return result.result;
  const diagnostic = resultDiagnostic(result);
  forgetAuth(authKey(config));
  console.warn("[claude-code] chat returned no reply", {
    diagnostic: diagnostic ?? (result?.is_error ? "CLI returned an error result" : "missing reply"),
  });
  if (diagnostic === "CLI authentication failed") throw new ClaudeCodeSignInError(CLAUDE_CODE_SIGN_IN);
  throw new ClaudeCodeError("Claude Code on this server did not return a reply.");
}
