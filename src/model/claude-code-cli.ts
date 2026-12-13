import type { Query, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { withAbort } from "../util/async.ts";
import type { claudeCodeConfig } from "../config.ts";

type Profile = NonNullable<ReturnType<typeof claudeCodeConfig>>;
type Config = Omit<Profile, "transport"> & { transport?: Profile["transport"] };
type CliResult = { subtype?: string; is_error?: boolean; result?: string };

const CHAT_SYSTEM_PROMPT =
  "You are an assistant in a private QM chat. Read the JSON conversation in order and respond to the final user message.";
const CHAT_SETTINGS = { disableAllHooks: true, enabledPlugins: {}, autoMemoryEnabled: false };
const EMPTY_MCP = '{"mcpServers":{}}';

// Matches MAX_PROMPT in homelab’s packages/qm/claude-broker.py, enforced by the client and server.
export const CLAUDE_CODE_BROKER_MAX_PROMPT_BYTES = 512 * 1024;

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

async function inCliDirectory<T>(work: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "qm-claude-")).catch(cliSetupFailure);
  try {
    return await work(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
      console.warn("[claude-code] could not remove the temporary working directory", {
        code: validatedErrorCode(error.code) ?? "UNKNOWN",
      });
    });
  }
}

function cliEnvironment(config: Config) {
  return { HOME: config.home, PATH: config.path, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
}

function launchSupervised(config: Config, args: string[], cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, ["-e", CLAUDE_CODE_SUPERVISOR, "--", config.bin, ...args], {
    cwd,
    env: cliEnvironment(config),
    detached: true,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  }) as ChildProcessWithoutNullStreams;
  const stderrHash = createHash("sha256");
  let stderrBytes = 0;
  let stderrPrefix = "";
  let spawnCode: string | undefined;
  let cliSignal: string | undefined;
  child.on("message", (message) => {
    const diagnostic = message as { spawnError?: unknown; signal?: unknown } | null;
    spawnCode ??= validatedErrorCode(diagnostic?.spawnError);
    cliSignal ??= validatedErrorCode(diagnostic?.signal);
  });
  child.on("error", (error: NodeJS.ErrnoException) => {
    spawnCode ??= validatedErrorCode(error.code) ?? "UNKNOWN";
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    stderrHash.update(chunk);
    if (stderrPrefix.length < 1024) stderrPrefix += chunk.toString("utf8").slice(0, 1024 - stderrPrefix.length);
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
  });

  function stop(): void {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }

  function failed(operation: "auth-status" | "chat", result?: CliResult): never {
    const option = rejectedOption(stderrPrefix, args);
    console.warn("[claude-code] process failed", {
      operation,
      code: spawnCode ?? child.exitCode,
      signal: cliSignal ?? child.signalCode,
      diagnostic:
        (spawnCode ? SPAWN_DIAGNOSTICS.get(spawnCode) : undefined) ??
        resultDiagnostic(result) ??
        (option ? "unsupported CLI option" : stderrDiagnostic(stderrPrefix)),
      ...(option ? { rejectedOption: option } : {}),
      ...(stderrBytes ? { stderrBytes, diagnosticId: stderrHash.digest("hex").slice(0, 16) } : {}),
    });
    throw new ClaudeCodeError("Claude Code on this server did not complete the request.");
  }

  return { child, closed, stop, failed };
}

const SPAWN_DIAGNOSTICS = new Map([
  ["ENOENT", "CLI executable or input file missing"],
  ["EACCES", "CLI local access denied"],
  ["EPERM", "CLI local access denied"],
  ["EISDIR", "CLI wrapper or input file could not be opened"],
]);

function rejectedOption(stderr: string, args: readonly string[]): string | undefined {
  for (const line of stderr.split("\n")) {
    for (const prefix of ["error: unknown option ", "error: unrecognized option "]) {
      if (!line.startsWith(prefix)) continue;
      const name = line.slice(prefix.length).trim().split(" ")[0]?.replaceAll("'", "").replaceAll('"', "");
      if (name?.startsWith("--") && args.includes(name)) return name;
    }
  }
  return undefined;
}

function stderrDiagnostic(stderr: string): string {
  const message = stderr.toLowerCase();
  if (message.includes("authentication") || message.includes("not logged in")) return "CLI authentication failed";
  if (message.includes("certificate") || message.includes("enotfound") || message.includes("econnrefused"))
    return "CLI network connection failed";
  if (message.includes("settings") || message.includes("configuration")) return "CLI configuration failed";
  return "unclassified CLI failure";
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

export function checkClaudeCodeAuth(config: Config, turnSignal?: AbortSignal): Promise<void> {
  if (turnSignal) return probeClaudeCodeAuth(config, turnSignal);
  const key = JSON.stringify([config.bin, config.home, config.path]);
  const existing = authChecks.get(key);
  if (existing) return existing;
  const check = probeClaudeCodeAuth(config, AbortSignal.timeout(10_000))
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

async function probeClaudeCodeAuth(config: Config, signal: AbortSignal) {
  const authOutput = await inCliDirectory(async (cwd) => {
    const process = launchSupervised(config, ["auth", "status"], cwd, signal);
    let output = "";
    process.child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    process.child.stdin.on("error", () => undefined);
    process.child.stdin.end();
    try {
      const code = await withAbort(() => process.closed, signal);
      if (code !== 0 && !(code === 1 && output)) process.failed("auth-status");
      return output;
    } finally {
      process.stop();
    }
  });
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

function replyText(result: CliResult | undefined): string {
  if (
    result?.subtype === "success" &&
    result.is_error === false &&
    typeof result.result === "string" &&
    result.result.trim()
  )
    return result.result;
  console.warn("[claude-code] chat returned no reply", {
    diagnostic: resultDiagnostic(result) ?? "missing reply",
    ...(result?.subtype === "success" ? { resultSubtype: "success" } : {}),
  });
  throw new ClaudeCodeError("Claude Code on this server did not return a reply.");
}

async function runTextChat(
  config: Config,
  cwd: string,
  prompt: string,
  signal: AbortSignal,
  dispatch: Dispatch,
  guidanceFile?: string,
): Promise<string> {
  const args = [
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    ...(config.transport === "broker-v1" ? [] : ["--system-prompt", CHAT_SYSTEM_PROMPT]),
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    EMPTY_MCP,
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify(CHAT_SETTINGS),
    "--permission-mode",
    "dontAsk",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(guidanceFile ? ["--append-system-prompt-file", guidanceFile] : []),
  ];
  const output = Promise.withResolvers<string>();
  let process: ReturnType<typeof launchSupervised> | undefined;
  async function readReply(child: NonNullable<typeof process>): Promise<string> {
    let result: CliResult | undefined;
    for await (const line of createInterface({ input: child.child.stdout, crlfDelay: Infinity })) {
      try {
        const event = JSON.parse(line) as (CliResult & { type?: string }) | null;
        if (event?.type === "result") result = event;
      } catch {
        continue;
      }
    }
    if ((await child.closed) !== 0) child.failed("chat", result);
    return replyText(result);
  }
  try {
    const [reply] = await withAbort(
      () =>
        Promise.all([
          output.promise,
          Promise.resolve().then(() =>
            dispatch(() => {
              process = launchSupervised(config, args, cwd, signal);
              process.child.stdin.on("error", () => undefined);
              void readReply(process).then(output.resolve, output.reject);
              process.child.stdin.end(prompt);
            }),
          ),
        ]),
      signal,
    );
    return reply;
  } finally {
    process?.stop();
  }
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
  if (config.transport === "broker-v1" && guidance?.trim())
    throw new ClaudeCodeError("The Claude Code broker does not support standing guidance.");
  if (config.transport === "broker-v1" && Buffer.byteLength(prompt) > CLAUDE_CODE_BROKER_MAX_PROMPT_BYTES)
    throw new ClaudeCodeError("This message exceeds the Claude Code broker’s 512 KiB prompt limit.");
  if (!authChecked) await checkClaudeCodeAuth(config, signal);
  return inCliDirectory(async (cwd) => {
    const guidanceFile = guidance?.trim() ? join(cwd, "standing-guidance.txt") : undefined;
    if (guidanceFile) await writeFile(guidanceFile, guidance!.trim(), { mode: 0o600 }).catch(cliSetupFailure);
    if (config.transport !== "sdk") return runTextChat(config, cwd, prompt, signal, dispatch, guidanceFile);
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const controller = new AbortController();
    let active: Query | undefined;
    let process: ReturnType<typeof launchSupervised> | undefined;
    let inDispatch = false;
    const output = Promise.withResolvers<string>();

    async function readReply(stream: Query): Promise<string> {
      let result: SDKResultMessage | undefined;
      try {
        for await (const message of stream) if (message.type === "result") result = message;
        if ((await process?.closed) !== 0) throw new ClaudeCodeError();
      } catch {
        if (signal.aborted) throw signal.reason;
        if (process) {
          await process.closed;
          process.failed("chat", result);
        }
        throw new ClaudeCodeError("Claude Code on this server did not complete the request.");
      }
      return replyText(result as CliResult | undefined);
    }

    function launch(): void {
      signal.throwIfAborted();
      inDispatch = true;
      try {
        active = query({
          prompt,
          options: {
            pathToClaudeCodeExecutable: config.bin,
            cwd,
            env: cliEnvironment(config),
            abortController: controller,
            systemPrompt: CHAT_SYSTEM_PROMPT,
            tools: [],
            settingSources: [],
            mcpServers: {},
            mcpServersDelivery: "argv",
            strictMcpConfig: true,
            settingsDelivery: "argv",
            settings: CHAT_SETTINGS,
            permissionMode: "dontAsk",
            persistSession: false,
            extraArgs: {
              "disable-slash-commands": null,
              "mcp-config": EMPTY_MCP,
              ...(guidanceFile ? { "append-system-prompt-file": guidanceFile } : {}),
            },
            spawnClaudeCodeProcess({ args }) {
              if (!inDispatch || process) throw new ClaudeCodeError("Claude Code launch escaped the turn dispatch.");
              process = launchSupervised(config, args, cwd, signal);
              return process.child;
            },
          },
        });
        if (!process) throw new ClaudeCodeError("Claude Code did not start within the turn dispatch.");
        void readReply(active).then(output.resolve, output.reject);
      } catch (error) {
        if (error instanceof ClaudeCodeError || signal.aborted) throw error;
        throw new ClaudeCodeError("Claude Code on this server did not complete the request.");
      } finally {
        inDispatch = false;
      }
    }

    try {
      const [reply] = await withAbort(
        () => Promise.all([output.promise, Promise.resolve().then(() => dispatch(launch))]),
        signal,
      );
      return reply;
    } finally {
      process?.stop();
      controller.abort();
      active?.close();
    }
  });
}
