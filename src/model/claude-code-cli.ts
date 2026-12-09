import { claudeCodeHistoryEntryChars, claudeCodeHistoryPayload } from "./claude-code-history.ts";
import type { ReplyVerdict } from "../agent/agent.ts";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withAbort } from "../util/async.ts";
import { hashId } from "../util/crypto.ts";
import { countFullTokens } from "../util/tokens.ts";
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
  const { rmSync, writeFileSync, writeSync } = require("node:fs");
  const { dirname, join } = require("node:path");
  const [bin, ...args] = process.argv.slice(1);
  const cwd = process.cwd();
  let child;
  let finished = false;
  let signaled = false;
  let cleaned = false;
  const processGroup = process.platform !== "win32";
  function killCli() {
    if (!child?.pid || signaled) return;
    signaled = true;
    try {
      if (processGroup) process.kill(-child.pid, "SIGKILL");
      else if (!finished) child.kill("SIGKILL");
    } catch {}
  }
  function stop() {
    if (cleaned) return;
    cleaned = true;
    if (!finished) killCli();
    try {
      process.chdir(dirname(cwd));
      rmSync(cwd, { recursive: true, force: true });
    } catch (error) {
      const code = typeof error.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code : "UNKNOWN";
      try { writeSync(4, "[claude-code] supervisor could not remove its working directory (" + code + ")\\n"); } catch {}
    }
  }
  process.on("disconnect", stop);
  process.on("message", message => {
    if (!message?.stop) return;
    stop();
  });
  if (!process.connected) stop();
  else process.once("message", ({ guidance }) => {
    if (!process.connected) return stop();
    if (guidance) {
      const guidanceFile = join(cwd, "standing-guidance.txt");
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
    child = spawn(bin, args, { stdio: "inherit", detached: processGroup });
    child.once("spawn", () => {
      if (process.connected) process.send?.({ started: true });
    });
    child.on("error", error => {
      process.send?.({ spawnError: error.code });
    });
    function complete(code, signal) {
      if (finished) return;
      killCli();
      finished = true;
      if (signal && process.connected) process.send?.({ signal });
      process.exitCode = code ?? 1;
      if (process.connected) process.disconnect();
    }
    child.once("exit", complete);
    child.once("close", complete);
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
  let launchedClosed: Promise<void> | undefined;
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
          stdio: ["pipe", "pipe", "pipe", "ipc", process.stderr],
        });
        const { stdin, stdout, stderr: stderrStream } = child;
        const closed = Promise.withResolvers<void>();
        launchedClosed = closed.promise;
        let stopped: { reason: unknown } | undefined;
        const stop = (reason: unknown) => {
          if (stopped) return;
          stopped = { reason };
          cleanup();
          if (child.connected) child.send({ stop: true }, () => {});

          stdin!.destroy();
          stdout!.destroy();
          stderrStream!.destroy();
          started.resolve();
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
        let promptWriteError: string | undefined;
        let promptWritten = prompt === undefined;
        let cliSignal: string | undefined;
        let setupError: string | undefined;
        child.on("message", (message) => {
          const diagnostic = message as {
            started?: boolean;
            spawnError?: unknown;
            signal?: unknown;
            setupError?: unknown;
          } | null;
          if (diagnostic?.started && !stopped) {
            stdin!.end(prompt);
            started.resolve();
          }
          cliSpawnError ??= validatedErrorCode(diagnostic?.spawnError);
          cliSignal ??= validatedErrorCode(diagnostic?.signal);
          setupError ??= validatedErrorCode(diagnostic?.setupError);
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
          closed.resolve();
          if (stopped) return reject(stopped.reason);
          if (setupError) {
            console.warn("[claude-code] could not prepare the temporary working directory", { code: setupError });
            return reject(new ClaudeCodeError("Claude Code on this server could not prepare the request."));
          }
          if (!auth && lineBytes) recordLine("", true);
          if (spawnError || cliSpawnError || (code !== 0 && !(auth && code === 1 && output))) {
            const spawnCode = spawnError?.code ?? cliSpawnError;
            const result = auth ? undefined : terminalResult(output);
            const diagnostic =
              (spawnCode ? SPAWN_DIAGNOSTICS.get(spawnCode) : undefined) ??
              resultDiagnostic(result) ??
              cliDiagnostic(stderr);
            console.warn("[claude-code] process failed", {
              operation: auth ? "auth-status" : "chat",
              code: spawnCode ?? code,
              signal: cliSignal ?? killedBy,
              ...(diagnostic === "unsupported CLI option" ? { rejectedOption: rejectedCliOption(stderr, args) } : {}),
              diagnostic: diagnostic ?? (output && !auth ? "CLI returned an error result" : "unclassified CLI failure"),
              ...structuredFailure(result),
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
          if (promptWriteError || !promptWritten) {
            console.warn("[claude-code] could not write the complete prompt", { code: promptWriteError ?? "UNKNOWN" });
            return reject(new ClaudeCodeError("Claude Code on this server could not receive the request."));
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
        stdin!.once("finish", () => {
          promptWritten = true;
        });
        stdin!.on("error", (error: NodeJS.ErrnoException) => {
          if (!stopped && prompt !== undefined) promptWriteError = validatedErrorCode(error.code) ?? "UNKNOWN";
        });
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
    await launchedClosed;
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
  const message = resultError(result);
  return message ? cliDiagnostic(message) : undefined;
}

function resultError(result: CliResult): string | undefined {
  const message = Array.isArray(result.errors) ? result.errors.find((text) => typeof text === "string") : undefined;
  const text =
    message ??
    (result.is_error === true || (typeof result.subtype === "string" && result.subtype.startsWith("error_"))
      ? result.result
      : undefined);
  return typeof text === "string" ? text.slice(0, 1024) : undefined;
}

const CLI_RESULT_SUBTYPES = new Set([
  "success",
  "error_during_execution",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
]);

function structuredFailure(result: CliResult | undefined) {
  if (!result) return {};
  const error = resultError(result);
  return {
    ...(typeof result.subtype === "string"
      ? { resultSubtype: CLI_RESULT_SUBTYPES.has(result.subtype) ? result.subtype : "unrecognized" }
      : {}),
    ...(error ? { resultError: redactedCliDiagnostic(error), resultErrorId: hashId([error], 16) } : {}),
  };
}

const authChecks = new Map<string, Promise<void>>();

function authKey(config: Config): string {
  return JSON.stringify([config.bin, config.home, config.path]);
}

export function checkClaudeCodeAuth(config: Config): Promise<void> {
  const key = authKey(config);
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

const MAX_PROMPT_BYTES = 512 * 1024;

export async function claudeCodePrompt(
  history: AsyncIterable<ChatMessage> | readonly ChatMessage[],
  text: string,
  maxTokens: number,
  admitHistory: (messages: readonly string[]) => Promise<readonly string[]> = async (messages) => messages,
  historyScreenChars = Infinity,
  onHistoryLimit?: (limit: "screen" | "context" | "stdin") => void,
  maxBytes = MAX_PROMPT_BYTES,
): Promise<string | null> {
  const current = JSON.stringify({ role: "user", text });
  const envelope = (prior: readonly string[]) => `[${[...prior, current].join(",")}]`;
  const required = envelope([]);
  let bytes = Buffer.byteLength(required);
  if (bytes > maxBytes) return null;
  let tokens = countFullTokens(required);
  if (tokens > maxTokens) return null;
  const candidates: string[] = [];
  let screenChars = claudeCodeHistoryPayload([], current).length;
  for await (const item of history) {
    const message = JSON.stringify({ role: item.role, text: item.text });
    if (Number.isFinite(historyScreenChars)) {
      screenChars += claudeCodeHistoryEntryChars(message, candidates.length > 0);
      if (screenChars > historyScreenChars) {
        onHistoryLimit?.("screen");
        break;
      }
    }
    bytes += Buffer.byteLength(message) + 1;
    if (bytes > maxBytes) {
      onHistoryLimit?.("stdin");
      break;
    }
    tokens += countFullTokens(`${message},`);
    if (tokens > maxTokens) {
      onHistoryLimit?.("context");
      break;
    }
    candidates.push(message);
  }
  const chronological = candidates.reverse();
  const fits = (start: number) => countFullTokens(envelope(chronological.slice(start))) <= maxTokens;
  const start = fits(0) ? 0 : fittingHistoryStart(chronological.length, fits);
  if (start) onHistoryLimit?.("context");
  const prior = chronological.slice(start);
  return envelope(prior.length ? await admitHistory(prior) : prior);
}

export function claudeCodeRevisionPrompt(
  prepared: string,
  draft: string,
  verdict: ReplyVerdict,
  maxTokens: number,
  onHistoryLimit?: (limit: "context" | "stdin") => void,
  maxBytes = MAX_PROMPT_BYTES,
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
  const fits = (prompt: string) => Buffer.byteLength(prompt) <= maxBytes && countFullTokens(prompt) <= maxTokens;
  const full = envelope(0);
  if (fits(full)) return full;
  if (!fits(envelope(history.length))) return null;
  onHistoryLimit?.(Buffer.byteLength(full) > maxBytes ? "stdin" : "context");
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
  );
  const result = terminalResult(stdout);
  if (
    result?.subtype === "success" &&
    result.is_error === false &&
    typeof result.result === "string" &&
    result.result.trim()
  )
    return result.result;
  const diagnostic = resultDiagnostic(result);
  console.warn("[claude-code] chat returned no reply", {
    diagnostic: diagnostic ?? (result?.is_error ? "CLI returned an error result" : "missing reply"),
    ...structuredFailure(result),
  });
  if (diagnostic === "CLI authentication failed") throw new ClaudeCodeSignInError(CLAUDE_CODE_SIGN_IN);
  throw new ClaudeCodeError("Claude Code on this server did not return a reply.");
}
