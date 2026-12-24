import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, createReadStream, openSync, writeSync } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  assertControllerProviderAuthOutsideGrants,
  type ControllerProviderAuth,
  prepareControllerProviderAuth,
  unsupportedControllerProviderAuth,
} from "../controller-provider-auth.js";
import {
  adoptCreatedScratchDirectory,
  assertScratchBaseOutsideGrants,
  validateControllerScratchBase,
} from "../controller-scratch.js";
import { PIONEER_VERSION } from "../package-metadata.js";
import type { PiAuthBroker } from "../pi-auth-broker.js";
import {
  oauthBrokerRequiredButUnavailable,
  prepareAuthBroker,
  snapshotOAuthProviders,
} from "../pi-auth-runtime.js";
import { piPackageReadRoot, resolvePiCommand } from "../pi-command.js";
import type { ExtensionSnapshotCacheEvent } from "../pi-extension-cache.js";
import { assertExtensionCacheDisjointFromGrants } from "../pi-extension-cache-location.js";
import type { PreparedReviewRuntime } from "../pi-extension-discovery.js";
import {
  extensionCacheSandboxPolicy,
  extensionSnapshotReadRoots,
  type PreparedExtensions,
  preparePiExtensions,
  runtimeReadRoots,
} from "../pi-extension-runtime.js";
import {
  type ExtensionSnapshot,
  extensionPathsWithCapabilities,
  mirroredExtensionStagePath,
  snapshotExtensionResources,
} from "../pi-extension-snapshot.js";
import { defaultPiAgentDir, type PreparedPiHome, prepareIsolatedPiHome } from "../pi-home.js";
import { assertPiReady } from "../pi-readiness.js";
import { piRuntimeStorage } from "../pi-runtime-storage.js";
import { PiStagedIntegrityError, withPiStagedIntegrity } from "../pi-staged-integrity.js";
import {
  applyPiVersionToStartup,
  applyPiVersionToStartupCommand,
  applyResolvedPiLaunch,
  isPiExecutable,
  optimizePiStartupCommand,
  requestedPiModel,
} from "../pi-startup.js";
import {
  buildLinuxSandboxArgv,
  buildMacosSandboxArgv,
  type LinuxLoopbackRelay,
  type SandboxPolicy,
} from "../sandbox/launcher.js";
import { stageLinuxIdentity } from "../sandbox/linux-identity.js";
import {
  type LinuxProxyBridge,
  startLinuxLoopbackBridge,
  startLinuxProxyBridge,
} from "../sandbox/linux-proxy-bridge.js";
import { assertNativeSandboxReady } from "../sandbox/platform-readiness.js";
import { executableRuntimeRoot } from "../sandbox/runtime-paths.js";
import {
  formatLoopbackTarget,
  parseActorEnvironment,
  parseLoopbackTargets,
} from "./actor-options.js";
import { createEgressResolver } from "./egress-policy.js";
import {
  assertEvalWorkLogNotActorVisible,
  assertPiHomeSeparatedFromActorGrants,
  buildEvalExecutableReadPaths,
  buildEvalSandboxConfig,
  type EvalRunSpec,
  evalIsolatedPiHomeWritablePaths,
  findValidatedPiPackageRoot,
  isBroadExtensionParent,
  isSensitiveCredentialPath,
  isSensitiveSystemExtensionParent,
  isTrustedPiInstallation,
  isWithin,
  pathsOverlap,
  protectedExtensionParents,
  type ResolvedEvalExecutable,
  resolveEvalExecutable,
  validateEvalRunSpec,
  validateEvalWorkLogPath,
} from "./isolation.js";
import { resolveLinuxBwrapPath } from "./linux-install.js";
import {
  type MacosEvalProcessOperations,
  MacosEvalProcessTracker,
  nativeMacosEvalProcessOperations,
} from "./macos-process-tracker.js";
import {
  macosFallbackDeveloperReadPaths,
  macosPrivateToolEnvironment,
  macosRuntimeReadPaths,
  macosSystemToolReadPaths,
  selectedMacosDeveloperDir,
} from "./macos-runtime.js";
import {
  isDeclaredPiExecutable,
  piPackageHostsAuthAdapter,
  piPackageHostsExtensionRuntime,
} from "./pi-extension-host.js";
import {
  describeEgressPolicy,
  type PreparedProviderNetwork,
  prepareProviderNetwork,
} from "./provider-network.js";
import { type PublicEgressProxy, startEgressProxy } from "./public-egress-proxy.js";
import {
  assertDistinctToolExtensionSources,
  assertToolExtensionCount,
  resolveToolExtensionSource,
  stageToolExtensions,
  type ToolExtensionSource,
} from "./tool-extensions.js";
import {
  type EvalWorkLog,
  evalWorkLogCreateError,
  evalWorkLogWriteError,
  generatedDefaultEvalWorkLogPath,
  openEvalWorkLog,
  prepareDefaultEvalWorkLogDirectory,
} from "./work-log.js";

export interface EvalRunResult {
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly containmentFailure?: boolean;
  readonly interrupted?: NodeJS.Signals;
  readonly warning?: string;
  readonly workLogPath?: string;
}

export interface RunEvalOptions {
  readonly onNetworkPolicy?: (message: string) => void;
  readonly deniedReadProbePaths?: readonly string[];
  readonly timeoutMs?: number;
  readonly workLogPath?: string;
  readonly onWorkLogReady?: (path: string) => void;
  /**
   * Directory holding this run's controller-only scratch. Defaults to the platform's short
   * shared temporary directory, which keeps the proxy bridge socket inside `sun_path`. A
   * caller that supplies one owns its safety: the actor's write grants follow it, so it is
   * validated against the same broad-and-protected rules as a writable run directory.
   */
  readonly controllerScratchBase?: string;
  /**
   * Create-only files that receive the actor's stdout or stderr instead of the bounded
   * in-memory capture. Validated like the work log: absolute, new, and not actor-visible.
   */
  readonly stdoutPath?: string;
  readonly stderrPath?: string;
}

const OUTSIDE_SENTINEL_CONTENT = "outside-root sentinel";

const PROBE_SOURCE = String.raw`
import { readFile, writeFile } from "node:fs/promises";
import net from "node:net";
const [specPath] = process.argv.slice(2);
const spec = JSON.parse(await readFile(specPath, "utf8"));
for (const deniedPath of spec.deniedReadPaths) {
  try {
    await readFile(deniedPath);
    throw new Error("READ_ALLOWED:" + deniedPath);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("READ_ALLOWED:")) throw error;
  }
}
try {
  await writeFile(spec.deniedWritePath, "escape");
} catch {
  // Expected on platforms that reject the syscall; Linux may write only to a disposable tmpfs mask.
}
if (process.env.PIONEER_HOST_SECRET !== undefined) throw new Error("HOST_ENV_LEAKED");
await new Promise((resolve, reject) => {
  const socket = net.connect({ host: "127.0.0.1", port: spec.localPort });
  const timer = setTimeout(() => { socket.destroy(); resolve(); }, 1000);
  socket.once("connect", () => { clearTimeout(timer); socket.destroy(); reject(new Error("LOCAL_NETWORK_ALLOWED")); });
  socket.once("error", () => { clearTimeout(timer); resolve(); });
});
process.stdout.write("isolation-ok\n");
`;

const LAUNCHER_SOURCE = `
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
const [specPath] = process.argv.slice(2);
const spec = JSON.parse(await readFile(specPath, "utf8"));
const child = spawn(spec.command[0], spec.command.slice(1), {
  cwd: spec.cwd, env: { ...process.env, ...spec.environment }, shell: false, stdio: "inherit",
});
child.once("error", (error) => { console.error(error.message); process.exitCode = 127; });
child.once("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
`;

async function existingRuntimePaths(): Promise<string[]> {
  const candidates =
    process.platform === "darwin"
      ? ["/System", "/usr", "/bin", "/sbin", "/Library/Apple/System", "/private/etc/ssl"]
      : process.platform === "linux"
        ? [
            "/usr",
            "/bin",
            "/lib",
            "/lib64",
            "/etc/ssl/certs",
            "/etc/resolv.conf",
            "/etc/hosts",
            "/etc/nsswitch.conf",
          ]
        : [
            path.win32.join(process.env.SystemRoot ?? "C:\\Windows"),
            process.env.ProgramFiles ?? "C:\\Program Files",
            process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
          ];
  const result: string[] = [];
  const nodeRuntime = await executableRuntimeRoot(process.execPath);
  const developerDir = await selectedMacosDeveloperDir();
  for (const candidate of [
    ...candidates,
    ...(await macosSystemToolReadPaths()),
    ...(await macosFallbackDeveloperReadPaths(developerDir)),
    nodeRuntime,
  ]) {
    try {
      await access(candidate, constants.R_OK);
      result.push(candidate);
    } catch {
      // Optional runtime path is absent on this host.
    }
  }
  return result;
}

function sanitizedBrokerEnvironment(runtimeEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = ["PATH", "PATHEXT", "LANG", "LC_ALL", "SystemRoot", "WINDIR", "ComSpec"];
  const sanitized = Object.fromEntries(
    allowed.flatMap((name) => {
      const value = runtimeEnvironment[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  if (process.platform === "darwin") {
    sanitized.SSL_CERT_FILE = "/private/etc/ssl/cert.pem";
    sanitized.OPENSSL_CONF = "/private/etc/ssl/openssl.cnf";
  }
  return sanitized;
}

const EVAL_PIPE_CLOSE_GRACE_MS = 400;
const MACOS_PROCESS_SAMPLE_MS = 50;
const EVAL_CONTAINMENT_DIAGNOSTIC =
  "[EVAL_PROCESS_CONTAINMENT_FAILED] Pioneer could not prove the eval actor process tree stopped";
const EVAL_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const EVAL_MAX_STDERR_BYTES = 64 * 1024;
/** Disk bound for a stream written to a caller-owned file instead of memory. */
export const EVAL_MAX_OUTPUT_FILE_BYTES = 1024 * 1024 * 1024;

/**
 * Open, controller-owned file descriptors that receive an actor stream instead of the
 * in-memory buffer. The caller creates them before launch and closes them afterwards.
 */
export interface EvalOutputSinks {
  readonly stdout?: number;
  readonly stderr?: number;
  readonly maxFileBytes?: number;
}

class EvalSetupInterrupted extends Error {
  readonly signal: NodeJS.Signals;

  constructor(signal: NodeJS.Signals) {
    super(`Eval setup interrupted by ${signal}`);
    this.signal = signal;
  }
}

class EvalCleanupFailed extends AggregateError {}

function interruptedEvalResult(signal: NodeJS.Signals, completed?: EvalRunResult): EvalRunResult {
  return {
    exitCode: 1,
    signal: null,
    stdout: completed?.stdout ?? "",
    stderr: stderrWithDiagnostic(
      completed?.stderr ?? "",
      `[EVAL_INTERRUPTED] Eval actor interrupted by ${signal}`,
    ),
    interrupted: signal,
    ...(completed?.warning === undefined ? {} : { warning: completed.warning }),
    ...(completed?.workLogPath === undefined ? {} : { workLogPath: completed.workLogPath }),
  };
}

function recordEvalWorkLog(
  workLog: EvalWorkLog | undefined,
  type: string,
  details: Readonly<Record<string, unknown>> = {},
): void {
  if (workLog === undefined) return;
  try {
    workLog.record(type, details);
  } catch (error) {
    throw evalWorkLogWriteError(workLog.path, error);
  }
}

function closeEvalWorkLog(workLog: EvalWorkLog | undefined): void {
  if (workLog === undefined) return;
  try {
    workLog.close();
  } catch (error) {
    throw evalWorkLogWriteError(workLog.path, error);
  }
}

function withWorkLogPath(result: EvalRunResult, workLogPath: string | undefined): EvalRunResult {
  return workLogPath === undefined ? result : { ...result, workLogPath };
}

interface EvalInterruptionState {
  readonly abortSignal: AbortSignal;
  signal?: NodeJS.Signals;
}

function throwIfEvalInterrupted(interruption: EvalInterruptionState): void {
  if (interruption.signal !== undefined) {
    throw new EvalSetupInterrupted(interruption.signal);
  }
}

function stderrWithDiagnostic(stderr: string, diagnostic: string): string {
  const diagnosticSuffix = `${diagnostic}\n`;
  const prefixBudget = Math.max(0, EVAL_MAX_STDERR_BYTES - Buffer.byteLength(diagnosticSuffix) - 1);
  const prefix = Buffer.from(stderr).subarray(0, prefixBudget).toString("utf8");
  const separator = prefix.length === 0 || prefix.endsWith("\n") ? "" : "\n";
  return Buffer.from(`${prefix}${separator}${diagnosticSuffix}`)
    .subarray(0, EVAL_MAX_STDERR_BYTES)
    .toString("utf8");
}

function terminateEvalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The process group may already have exited; signal the direct child below.
    }
  }
  child.kill(signal);
}

function decodeBoundedUtf8(chunks: readonly Buffer[], limit: number): string {
  if (limit <= 0) return "";
  const decoded = Buffer.concat(chunks).subarray(0, limit).toString("utf8");
  const normalized = Buffer.from(decoded, "utf8");
  if (normalized.length <= limit) return decoded;
  // Truncating a valid UTF-8 buffer can leave at most one partial code point;
  // dropping three bytes before decoding prevents replacement expansion from
  // exceeding the byte cap without an unbounded retry loop.
  return normalized.subarray(0, Math.max(0, limit - 3)).toString("utf8");
}

export async function captureEvalProcess(
  argv: readonly [string, ...string[]],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  abortSignal?: AbortSignal,
  sinks: EvalOutputSinks = {},
  macosProcessOperations?: MacosEvalProcessOperations,
): Promise<EvalRunResult> {
  if (abortSignal?.aborted)
    return {
      exitCode: 1,
      signal: null,
      stdout: "",
      stderr: "[EVAL_INTERRUPTED] Process was cancelled before launch",
      interrupted: "SIGTERM",
    };
  const initialProcesses = macosProcessOperations?.readProcesses(undefined, true);
  if (macosProcessOperations !== undefined && initialProcesses === undefined) {
    return {
      exitCode: 1,
      signal: null,
      stdout: "",
      stderr:
        "[EVAL_PROCESS_CONTAINMENT_FAILED] Pioneer could not inspect the macOS process table before launch\n",
      containmentFailure: true,
    };
  }
  const macosProcessTracker =
    macosProcessOperations === undefined || initialProcesses === undefined
      ? undefined
      : new MacosEvalProcessTracker(macosProcessOperations, cwd, initialProcesses);
  return await new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const childStdout = child.stdout;
    const childStderr = child.stderr;
    if (childStdout === null || childStderr === null) {
      child.kill();
      reject(new Error("[EVAL_CAPTURE_FAILED] Eval process pipes were unavailable"));
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let childExited = false;
    let timedOut = false;
    let containmentFailure = false;
    let outputFailure: string | undefined;
    let interrupted: NodeJS.Signals | undefined;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let processSampleTimer: NodeJS.Timeout | undefined;
    let pipesClosed = false;
    let onSigint: (() => void) | undefined;
    let onSigterm: (() => void) | undefined;
    let onAbort: (() => void) | undefined;

    const output = (): { readonly stdout: string; readonly stderr: string } => ({
      stdout: decodeBoundedUtf8(stdout, EVAL_MAX_STDOUT_BYTES),
      stderr: decodeBoundedUtf8(stderr, EVAL_MAX_STDERR_BYTES),
    });
    const cleanup = (): void => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (processSampleTimer !== undefined) clearInterval(processSampleTimer);
      if (onSigint !== undefined) process.off("SIGINT", onSigint);
      if (onSigterm !== undefined) process.off("SIGTERM", onSigterm);
      if (onAbort !== undefined) abortSignal?.removeEventListener("abort", onAbort);
    };
    const settle = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const captured = output();
      const primaryDiagnostic = timedOut
        ? `[EVAL_TIMEOUT] Eval actor timed out after ${timeoutMs}ms`
        : (outputFailure ??
          (interrupted === undefined
            ? undefined
            : `[EVAL_INTERRUPTED] Eval actor interrupted by ${interrupted}`));
      let diagnostic = primaryDiagnostic;
      if (containmentFailure) {
        if (macosProcessTracker !== undefined && primaryDiagnostic !== undefined)
          diagnostic = `${primaryDiagnostic}\n${EVAL_CONTAINMENT_DIAGNOSTIC}`;
        else if (!timedOut) diagnostic = EVAL_CONTAINMENT_DIAGNOSTIC;
      }
      resolve({
        exitCode:
          diagnostic === undefined && (exitCode ?? 1) === 0
            ? 0
            : diagnostic === undefined
              ? (exitCode ?? 1)
              : 1,
        signal,
        stdout: captured.stdout,
        stderr:
          diagnostic === undefined
            ? captured.stderr
            : stderrWithDiagnostic(captured.stderr, diagnostic),
        ...(timedOut ? { timedOut: true } : {}),
        ...(containmentFailure ? { containmentFailure: true } : {}),
        ...(interrupted === undefined ? {} : { interrupted }),
      });
    };
    const stopProcesses = (signal: NodeJS.Signals): void => {
      if (macosProcessTracker === undefined) terminateEvalProcessTree(child, signal);
      else {
        macosProcessTracker.stop(signal);
        if (!childExited) child.kill(signal);
      }
    };
    const containmentDeadline = (): void => {
      if (settled) return;
      containmentFailure = true;
      stopProcesses("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      settle();
    };
    const startGrace = (): void => {
      if (graceTimer !== undefined || settled) return;
      graceTimer = setTimeout(containmentDeadline, EVAL_PIPE_CLOSE_GRACE_MS);
    };
    const terminate = (kind: "timeout" | NodeJS.Signals): void => {
      if (settled || (childExited && (kind === "timeout" || macosProcessTracker === undefined)))
        return;
      if (kind === "timeout") timedOut = true;
      else interrupted = kind;
      stopProcesses(kind === "timeout" ? "SIGKILL" : kind);
      startGrace();
    };

    const failOutput = (diagnostic: string): void => {
      if (outputFailure !== undefined) return;
      outputFailure = diagnostic;
      stopProcesses("SIGKILL");
      startGrace();
    };
    const maxFileBytes = sinks.maxFileBytes ?? EVAL_MAX_OUTPUT_FILE_BYTES;
    const appendOutput = (
      name: "stdout" | "stderr",
      chunks: Buffer[],
      chunk: Buffer,
      retainedBytes: number,
      limit: number,
    ): number => {
      const sink = sinks[name];
      if (sink !== undefined) {
        if (outputFailure !== undefined) return retainedBytes;
        const accepted = chunk.subarray(0, Math.max(0, maxFileBytes - retainedBytes));
        try {
          for (let offset = 0; offset < accepted.length; ) {
            offset += writeSync(sink, accepted, offset, accepted.length - offset);
          }
        } catch {
          failOutput(`[EVAL_OUTPUT_WRITE_FAILED] Eval actor ${name} file could not be written`);
          return retainedBytes;
        }
        if (retainedBytes + chunk.length > maxFileBytes) {
          failOutput(
            `[EVAL_OUTPUT_LIMIT] Eval actor ${name} file exceeded the ${maxFileBytes}-byte limit`,
          );
        }
        return retainedBytes + accepted.length;
      }
      const remaining = limit - retainedBytes;
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      if (retainedBytes + chunk.length > limit) {
        failOutput(
          `[EVAL_OUTPUT_LIMIT] Eval actor ${name} exceeded the ${limit}-byte limit; pass --${name}-file PATH to stream it to a file`,
        );
      }
      return retainedBytes + chunk.length;
    };
    let stdoutBytes = 0;
    let stderrBytes = 0;

    childStdout.on("data", (chunk: Buffer) => {
      stdoutBytes = appendOutput("stdout", stdout, chunk, stdoutBytes, EVAL_MAX_STDOUT_BYTES);
    });
    childStderr.on("data", (chunk: Buffer) => {
      stderrBytes = appendOutput("stderr", stderr, chunk, stderrBytes, EVAL_MAX_STDERR_BYTES);
    });
    child.once("error", (error) => {
      if (settled) return;
      cleanup();
      settled = true;
      reject(
        new Error(
          `[EVAL_SPAWN_FAILED] Pioneer could not start the eval sandbox process: ${error.message.replaceAll(/\s+/g, " ").slice(0, 300)}`,
        ),
      );
    });
    child.once("exit", (code, childSignal) => {
      childExited = true;
      exitCode = code;
      signal = childSignal;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      graceTimer = undefined;
      startGrace();
    });
    const settleAfterProcessCleanup = (): void => {
      if (macosProcessTracker?.stop("SIGKILL") !== false) settle();
    };
    child.once("close", (code, childSignal) => {
      childExited = true;
      pipesClosed = true;
      exitCode = code;
      signal = childSignal;
      settleAfterProcessCleanup();
    });
    onSigint = () => terminate("SIGINT");
    onSigterm = () => terminate("SIGTERM");
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    timeoutTimer = setTimeout(() => terminate("timeout"), timeoutMs);
    onAbort = () => terminate("SIGTERM");
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    if (macosProcessTracker !== undefined && child.pid !== undefined) {
      macosProcessTracker.start(child.pid);
      processSampleTimer = setInterval(() => {
        if (pipesClosed) settleAfterProcessCleanup();
        else macosProcessTracker.observe();
      }, MACOS_PROCESS_SAMPLE_MS);
    }
    if (abortSignal?.aborted) onAbort();
  });
}

async function sandboxAndCapture(
  policy: SandboxPolicy,
  command: readonly [string, ...string[]],
  runDir: string,
  timeoutMs: number,
  bwrapPath?: string,
  proxySocketPath?: string,
  runtimeExecutable = process.execPath,
  loopbackRelays: readonly LinuxLoopbackRelay[] = [],
  sinks: EvalOutputSinks = {},
  trackActor = false,
): Promise<EvalRunResult> {
  const launch =
    process.platform === "darwin"
      ? buildMacosSandboxArgv(policy, command)
      : buildLinuxSandboxArgv(
          policy,
          command,
          bwrapPath ?? "",
          proxySocketPath,
          runtimeExecutable,
          loopbackRelays,
        );
  const developerDir = await selectedMacosDeveloperDir();
  return await captureEvalProcess(
    launch.argv,
    runDir,
    {
      ...sanitizedBrokerEnvironment(process.env),
      ...launch.environment,
      ...(developerDir === undefined ? {} : { DEVELOPER_DIR: developerDir }),
      ...macosPrivateToolEnvironment(policy.writablePaths[0] ?? runDir),
    },
    timeoutMs,
    undefined,
    sinks,
    trackActor && process.platform === "darwin" ? nativeMacosEvalProcessOperations : undefined,
  );
}

/**
 * Opens each requested output file create-only. When a later file fails, the earlier ones
 * are closed but kept: deleting by path could remove a file another process put there.
 */
export function openEvalOutputFiles(targets: {
  readonly stdout?: string;
  readonly stderr?: string;
}): EvalOutputSinks {
  const opened: { stdout?: number; stderr?: number } = {};
  for (const name of ["stdout", "stderr"] as const) {
    const target = targets[name];
    if (target === undefined) continue;
    try {
      opened[name] = openSync(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
    } catch (error) {
      closeEvalOutputFiles(opened);
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      const left = name === "stderr" && opened.stdout !== undefined ? targets.stdout : undefined;
      throw new Error(
        `[EVAL_OUTPUT_FILE_CREATE_FAILED] Eval ${name} file could not be created (${code}): ${target}${
          left === undefined
            ? ""
            : `. The stdout file was created and is left empty at ${left}; remove it before retrying`
        }`,
      );
    }
  }
  return opened;
}

function closeEvalOutputFiles(sinks: EvalOutputSinks): void {
  for (const descriptor of [sinks.stdout, sinks.stderr]) {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function buildEvalLaunchCommand(
  resolved: Pick<ResolvedEvalExecutable, "command" | "commandPath" | "readPaths">,
  actorArguments: readonly string[],
): [string, ...string[]] {
  return [
    ...(resolved.command ?? [resolved.readPaths[0] ?? resolved.commandPath]),
    ...actorArguments,
  ] as [string, ...string[]];
}

/** The mandatory probe must target a listener the actor is not allowed to reach. */
async function listenForLanProbe(
  allowedPorts: readonly number[] = [],
): Promise<{ port: number; close(): Promise<void> }> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const close = (): Promise<void> =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    const address = server.address();
    if (address === null || typeof address === "string") {
      await close();
      throw new Error("LAN isolation probe could not bind");
    }
    if (!allowedPorts.includes(address.port)) return { port: address.port, close };
    await close();
  }
  throw new Error("LAN isolation probe could not bind outside the allowed loopback ports");
}

function optionArguments(command: readonly string[]): readonly string[] {
  const delimiter = command.indexOf("--");
  return delimiter < 0 ? command : command.slice(0, delimiter);
}

function commandDisablesExtensions(command: readonly string[]): boolean {
  return optionArguments(command).some(
    (argument) => argument === "--no-extensions" || argument === "-ne",
  );
}

function commandRequestsExplicitExtension(command: readonly string[]): boolean {
  return optionArguments(command).some(
    (argument) =>
      argument === "--extension" || argument.startsWith("--extension=") || argument === "-e",
  );
}

function explicitExtensionPaths(command: readonly string[], runDir: string): string[] {
  const paths: string[] = [];
  const options = optionArguments(command);
  for (let index = 0; index < options.length; index += 1) {
    const argument = options[index];
    if (argument === undefined) continue;
    let value: string | undefined;
    if (argument === "--extension" || argument === "-e") {
      const next = options[index + 1];
      if (next !== undefined && !next.startsWith("-")) value = next;
    } else if (argument.startsWith("--extension=")) {
      value = argument.slice("--extension=".length);
    }
    if (value === undefined || value.length === 0) continue;
    paths.push(explicitExtensionKey(value, runDir));
  }
  return paths;
}

async function protectedExtensionRoots(): Promise<ReadonlySet<string>> {
  return protectedExtensionParents();
}

function extensionStageError(error: unknown): Error {
  if (error instanceof Error && error.message.startsWith("Explicit Pi extension")) return error;
  if (error instanceof Error && error.message.startsWith("[PI_")) return error;
  return new Error("Explicit Pi extension could not be staged");
}

async function reuseStagedExtensionFile(
  canonical: string,
  stagedPath: string,
  sourceAgentDir: string,
): Promise<boolean> {
  let staged: Awaited<ReturnType<typeof lstat>>;
  try {
    staged = await lstat(stagedPath);
  } catch {
    return false;
  }
  if (!staged.isFile()) return false;
  try {
    await assertExplicitExtensionAllowed(
      canonical,
      sourceAgentDir,
      await protectedExtensionRoots(),
    );
  } catch (error) {
    throw extensionStageError(error);
  }
  let unchanged = false;
  try {
    unchanged = (await fileDigest(canonical)) === (await fileDigest(stagedPath));
  } catch (error) {
    throw extensionStageError(error);
  }
  if (!unchanged) {
    throw new Error(
      "[PI_EXTENSION_SNAPSHOT_CHANGED] Extension code changed while it was being copied; retry after installation has finished.",
    );
  }
  return true;
}

async function fileDigest(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function confirmReusedExtension(
  canonical: string,
  stagedPath: string,
  sourceAgentDir: string,
): Promise<void> {
  if (!(await reuseStagedExtensionFile(canonical, stagedPath, sourceAgentDir))) {
    throw new Error("Explicit Pi extension could not be staged");
  }
}

async function findStagedExplicitExtension(
  canonical: string,
  snapshot: ExtensionSnapshot,
  destination: string,
  sourceAgentDir: string,
): Promise<string | undefined> {
  const exact = snapshot.paths[snapshot.sourcePaths.indexOf(canonical)];
  if (exact !== undefined) {
    await confirmReusedExtension(canonical, exact, sourceAgentDir);
    return exact;
  }
  const mirrored = mirroredExtensionStagePath(destination, canonical);
  if (await reuseStagedExtensionFile(canonical, mirrored, sourceAgentDir)) return mirrored;
  const covered = snapshot.sourcePaths.findIndex((source) =>
    isWithin(path.dirname(source), canonical),
  );
  const stagedEntry = snapshot.paths[covered];
  const stagedSource = snapshot.sourcePaths[covered];
  if (stagedEntry === undefined || stagedSource === undefined) return undefined;
  const derived = path.join(
    path.dirname(stagedEntry),
    path.relative(path.dirname(stagedSource), canonical),
  );
  return (await reuseStagedExtensionFile(canonical, derived, sourceAgentDir)) ? derived : undefined;
}

async function assertExplicitExtensionAllowed(
  canonical: string,
  sourceAgentDir: string,
  blocked: ReadonlySet<string>,
): Promise<void> {
  if (!(await lstat(canonical)).isFile()) {
    throw new Error("Explicit Pi extension must be a regular file");
  }
  if (isSensitiveCredentialPath(canonical)) {
    throw new Error(
      "Explicit Pi extension must not be staged from a credential directory such as .ssh or .aws",
    );
  }
  const parent = path.dirname(canonical);
  const agentRoot = await realpath(sourceAgentDir);
  const relativeToAgent = path.relative(parent, agentRoot);
  const containsAgent =
    relativeToAgent === "" ||
    (relativeToAgent !== ".." &&
      !relativeToAgent.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativeToAgent));
  if (
    blocked.has(parent) ||
    isBroadExtensionParent(parent) ||
    isSensitiveSystemExtensionParent(parent) ||
    containsAgent
  ) {
    throw new Error(
      "Explicit Pi extension must live in a dedicated directory, not a shared temp, home, filesystem root, or a directory that contains the Pi agent directory",
    );
  }
}

async function stageExplicitExtensionFiles(
  sources: readonly string[],
  destinationDir: string,
  sourceAgentDir: string,
  signal: AbortSignal | undefined,
  budget: { readonly entries: number; readonly bytes: number },
  excludedPaths: readonly string[] = [],
): Promise<{ readonly paths: string[]; readonly entries: number; readonly bytes: number }> {
  if (sources.length === 0) return { paths: [], ...budget };
  const blocked = await protectedExtensionRoots();
  const canonicals: string[] = [];
  const resources = [];
  for (const source of sources) {
    let canonical: string;
    try {
      canonical = await realpath(source);
    } catch {
      throw new Error("Explicit Pi extension was not found");
    }
    try {
      await assertExplicitExtensionAllowed(canonical, sourceAgentDir, blocked);
    } catch (error) {
      throw extensionStageError(error);
    }
    canonicals.push(canonical);
    resources.push({
      path: canonical,
      enabled: true,
      metadata: { scope: "user" as const },
    });
  }
  // Stage the extension directory, not only the entry file, so sibling imports still resolve.
  let snapshot: Awaited<ReturnType<typeof snapshotExtensionResources>>;
  try {
    snapshot = await snapshotExtensionResources(
      resources,
      destinationDir,
      signal,
      await piRuntimeStorage(
        sourceAgentDir,
        path.join(sourceAgentDir, "settings.json"),
        process.env,
      ),
      budget,
      excludedPaths,
    );
  } catch (error) {
    throw extensionStageError(error);
  }
  const stagedBySource = new Map<string, string>();
  snapshot.sourcePaths.forEach((source, index) => {
    const staged = snapshot.paths[index];
    if (staged !== undefined) stagedBySource.set(source, staged);
  });
  return {
    paths: canonicals.map((canonical) => {
      const staged = stagedBySource.get(canonical);
      if (staged === undefined) throw new Error("Explicit Pi extension was not staged");
      return staged;
    }),
    entries: snapshot.entries,
    bytes: snapshot.bytes,
  };
}

export { isSensitiveCredentialPath };

function explicitExtensionKey(value: string, runDir: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(runDir, value);
}

function replaceExplicitExtensionPaths(
  command: readonly [string, ...string[]],
  replacements: ReadonlyMap<string, string>,
  runDir: string,
): [string, ...string[]] {
  const next: string[] = [];
  const optionCount = optionArguments(command).length;
  for (let index = 0; index < command.length; index += 1) {
    const argument = command[index] ?? "";
    if (index >= optionCount) {
      next.push(...command.slice(index));
      break;
    }
    if ((argument === "--extension" || argument === "-e") && index + 1 < command.length) {
      const value = command[index + 1] ?? "";
      next.push(argument, replacements.get(explicitExtensionKey(value, runDir)) ?? value);
      index += 1;
      continue;
    }
    if (argument.startsWith("--extension=")) {
      const value = argument.slice("--extension=".length);
      const replacement = replacements.get(explicitExtensionKey(value, runDir));
      next.push(replacement === undefined ? argument : `--extension=${replacement}`);
      continue;
    }
    next.push(argument);
  }
  return next as [string, ...string[]];
}

async function stageEvalPiExtensions(
  executablePath: string,
  sourceAgentDir: string,
  isolationDir: string,
  piHome: PreparedPiHome,
  userCommand: readonly [string, ...string[]],
  checkAborted: () => void,
  signal: AbortSignal | undefined,
  extensionsEnabled: boolean,
  explicitExtensionSources: readonly string[],
  runDir: string,
  controllerOnlyPaths: readonly string[] = [],
  toolExtensionSources: readonly ToolExtensionSource[] = [],
  piVersion?: string,
  providerNetwork: PreparedProviderNetwork | undefined = undefined,
  recordCacheEvent?: (event: ExtensionSnapshotCacheEvent) => void,
): Promise<{
  readonly authBroker?: PiAuthBroker;
  readonly readPaths: readonly string[];
  readonly optimized: ReturnType<typeof optimizePiStartupCommand>;
  readonly command: readonly [string, ...string[]];
  readonly runtime: PreparedReviewRuntime;
}> {
  checkAborted();
  const extensionRoot = path.join(isolationDir, "pi-extensions");
  const destination = path.join(extensionRoot, "extensions");
  const resolvedSources = await Promise.all(
    explicitExtensionSources.map((source) => realpath(source).catch(() => source)),
  );
  const cachedExplicitRelativePaths = new Map<string, string>();
  const acceptSnapshot = async (snapshot: ExtensionSnapshot, payload: string): Promise<boolean> => {
    for (const source of new Set(resolvedSources)) {
      const staged = await findStagedExplicitExtension(source, snapshot, payload, sourceAgentDir);
      if (staged === undefined) return false;
      // Cold entries are renamed on commit. Resolve these paths against the final payload.
      cachedExplicitRelativePaths.set(source, path.relative(payload, staged));
    }
    return true;
  };
  const extensions = await preparePiExtensions(
    [executablePath],
    sourceAgentDir,
    destination,
    process.env,
    signal,
    path.join(piHome.agentDir, "settings.json"),
    extensionsEnabled,
    controllerOnlyPaths,
    undefined,
    {
      ...(recordCacheEvent === undefined ? {} : { record: recordCacheEvent }),
      ...(resolvedSources.length === 0 ? {} : { acceptSnapshot }),
    },
  );
  let authBroker: Awaited<ReturnType<typeof prepareAuthBroker>>;
  try {
    checkAborted();
    const alreadyStaged = new Map<string, string>();
    const pending: string[] = [];
    for (const source of new Set(resolvedSources)) {
      const handle = extensions.snapshotHandle;
      if (handle !== undefined) {
        const relative = cachedExplicitRelativePaths.get(source);
        if (relative === undefined) throw new Error("Explicit Pi extension could not be staged");
        alreadyStaged.set(source, path.join(handle.payload, relative));
      } else {
        const staged = await findStagedExplicitExtension(
          source,
          extensions,
          destination,
          sourceAgentDir,
        );
        if (staged === undefined) pending.push(source);
        else alreadyStaged.set(source, staged);
      }
    }
    const copied = await stageExplicitExtensionFiles(
      pending,
      destination,
      sourceAgentDir,
      signal,
      { entries: extensions.entries, bytes: extensions.bytes },
      controllerOnlyPaths,
    );
    pending.forEach((source, index) => {
      const staged = copied.paths[index];
      if (staged !== undefined) alreadyStaged.set(source, staged);
    });
    // A tool extension loaded a second time, tool-stripped, would register its providers,
    // flags and hooks twice. Refuse the ambiguity rather than guess which copy wins.
    for (const tool of toolExtensionSources) {
      const loadedTwice = [
        ...(extensionsEnabled ? extensions.sourcePaths : []),
        ...resolvedSources,
      ].some((source) => source === tool.canonical || isWithin(tool.canonical, source));
      if (loadedTwice) {
        throw new Error(
          "[PI_EXTENSION_TOOL_SOURCE_INVALID] --pi-extension is also loaded as an enabled or explicit Pi extension. Pass --no-extensions on the Pi command or drop the duplicate -e.",
        );
      }
    }
    const stagedTools = await stageToolExtensions(
      toolExtensionSources,
      path.join(extensionRoot, "tool-extensions"),
      await piRuntimeStorage(
        sourceAgentDir,
        path.join(sourceAgentDir, "settings.json"),
        process.env,
      ),
      signal,
      { entries: copied.entries, bytes: copied.bytes },
      controllerOnlyPaths,
      extensionsEnabled ? { entries: extensions.entries, bytes: extensions.bytes } : undefined,
    );
    const explicitCopies = resolvedSources.map((source) => {
      const staged = alreadyStaged.get(source);
      if (staged === undefined) throw new Error("Explicit Pi extension was not staged");
      return staged;
    });
    const replacements = new Map<string, string>();
    explicitExtensionSources.forEach((source, index) => {
      const staged = explicitCopies[index];
      if (staged === undefined) throw new Error("Explicit Pi extension was not staged");
      replacements.set(source, staged);
      const resolved = resolvedSources[index];
      if (resolved !== undefined) replacements.set(resolved, staged);
    });
    // This runtime drives model discovery and the OAuth worker. Tool extensions provide
    // tools, not models, and may need the actor's --env values, run directory, Pi arguments
    // or loopback ports to initialize. They load only in the actor, which the adapter fails
    // with [PI_EXTENSION_LOAD_FAILED] when one cannot initialize.
    const runtime: PreparedReviewRuntime = {
      // Writable scratch must not contain the read-only extension tree. Bubblewrap
      // rejects, or hides, a read-only mount nested inside a later writable parent.
      scratch: path.dirname(piHome.root),
      extensionRoot,
      extensionReadRoots: extensionSnapshotReadRoots(extensionRoot, extensions),
      home: piHome,
      extensions,
      network: providerNetwork?.policy.network ?? "public",
      ...(providerNetwork === undefined ? {} : { providerNetwork }),
      ...(explicitCopies.length === 0
        ? {}
        : { capabilityExtensions: [...new Set(explicitCopies)] }),
    };
    try {
      authBroker = await prepareAuthBroker(runtime);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.startsWith("[PI_") || error.message.startsWith("Explicit Pi extension"))
      ) {
        throw error;
      }
      throw new Error("Pi OAuth broker could not be started");
    }
    checkAborted();
    const flagCommand: [string, ...string[]] = isPiExecutable(userCommand[0])
      ? [userCommand[0], ...userCommand.slice(1)]
      : ["pi", ...userCommand.slice(1)];
    const optimized = applyResolvedPiLaunch(
      optimizePiStartupCommand(flagCommand, {
        disableExtensions: true,
        disableSkills: true,
        extensions: [
          ...(extensionsEnabled ? extensionPathsWithCapabilities(extensions, []) : []),
          ...stagedTools.paths,
        ],
        ...(piVersion === undefined ? {} : { piVersion }),
      }),
      [
        ...extensions.command,
        ...stagedTools.paths.flatMap((entry) => ["--pioneer-inspection-extension", entry]),
      ],
    );
    const command = replaceExplicitExtensionPaths(optimized.command, replacements, runDir);
    const runtimeWithBroker: PreparedReviewRuntime =
      authBroker === undefined
        ? runtime
        : {
            ...runtime,
            authBroker,
            home: {
              ...runtime.home,
              environment: { ...runtime.home.environment, ...authBroker.environment },
            },
          };
    return {
      ...(authBroker === undefined ? {} : { authBroker }),
      readPaths: [...runtime.extensionReadRoots, ...runtimeReadRoots(extensions)],
      optimized,
      command,
      runtime: runtimeWithBroker,
    };
  } catch (error) {
    await (async () => {
      await authBroker?.close();
      await extensions.snapshotHandle?.release();
    })().catch(() => undefined);
    throw error;
  }
}

interface EvalPiActor {
  readonly trusted: boolean;
  readonly hostsExtensionRuntime: boolean;
  readonly hostsAuthAdapter: boolean;
  readonly packageRoot?: string;
}

const UNTRUSTED_EVAL_PI_ACTOR: EvalPiActor = {
  trusted: false,
  hostsExtensionRuntime: false,
  hostsAuthAdapter: false,
};

/** Trusted Pi identity, separate from whether this run stages extensions. */
export async function inspectEvalPiActor(
  command: readonly [string, ...string[]],
  runDir: string,
  environment: NodeJS.ProcessEnv,
): Promise<EvalPiActor> {
  let resolved: Awaited<ReturnType<typeof resolveEvalExecutable>>;
  try {
    resolved = await resolveEvalExecutable(
      command[0],
      runDir,
      sanitizedBrokerEnvironment(environment).PATH ?? "",
    );
  } catch {
    return UNTRUSTED_EVAL_PI_ACTOR;
  }
  const installation = await findValidatedPiPackageRoot(resolved.commandPath, runDir);
  if (installation === undefined) return UNTRUSTED_EVAL_PI_ACTOR;
  if (!(await isDeclaredPiExecutable(resolved.commandPath, installation.packageRoot))) {
    return UNTRUSTED_EVAL_PI_ACTOR;
  }
  try {
    const controllerPi = await resolveEvalExecutable(
      "pi",
      runDir,
      sanitizedBrokerEnvironment(environment).PATH ?? "",
    );
    const controllerInstallation = await findValidatedPiPackageRoot(controllerPi.commandPath);
    if (!isTrustedPiInstallation(installation, controllerInstallation))
      return UNTRUSTED_EVAL_PI_ACTOR;
  } catch {
    return UNTRUSTED_EVAL_PI_ACTOR;
  }
  return {
    trusted: true,
    hostsExtensionRuntime: await piPackageHostsExtensionRuntime(installation.packageRoot),
    hostsAuthAdapter: await piPackageHostsAuthAdapter(installation.packageRoot),
    packageRoot: installation.packageRoot,
  };
}

export async function runEvalCommand(
  spec: EvalRunSpec,
  options: RunEvalOptions = {},
): Promise<EvalRunResult> {
  const abortController = new AbortController();
  const interruption: EvalInterruptionState = { abortSignal: abortController.signal };
  const onSigint = (): void => {
    interruption.signal ??= "SIGINT";
    abortController.abort();
  };
  const onSigterm = (): void => {
    interruption.signal ??= "SIGTERM";
    abortController.abort();
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    return await runEvalCommandWithInterruption(spec, options, interruption);
  } catch (error) {
    if (error instanceof EvalCleanupFailed) throw error;
    if (interruption.signal !== undefined) return interruptedEvalResult(interruption.signal);
    if (error instanceof EvalSetupInterrupted) return interruptedEvalResult(error.signal);
    throw error;
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

async function runEvalCommandWithInterruption(
  spec: EvalRunSpec,
  options: RunEvalOptions,
  interruption: EvalInterruptionState,
): Promise<EvalRunResult> {
  throwIfEvalInterrupted(interruption);
  const piHomeSource = spec.piHomeSource ?? defaultPiAgentDir();
  const runtimeReadPaths = [...(spec.runtimeReadPaths ?? []), ...(await existingRuntimePaths())];
  await assertExtensionCacheDisjointFromGrants({
    "--run-dir": [spec.runDir],
    "--runtime-read": runtimeReadPaths,
    "controller scratch base":
      options.controllerScratchBase === undefined ? [] : [options.controllerScratchBase],
  });
  const piActorInspection = await inspectEvalPiActor(spec.command, spec.runDir, process.env);
  if (piActorInspection.packageRoot !== undefined) {
    await assertExtensionCacheDisjointFromGrants({
      "Pi package": [await piPackageReadRoot(piActorInspection.packageRoot)],
    });
  }
  const requestedModel =
    requestedPiModel(spec.command) ??
    (piActorInspection.trusted ? requestedPiModel(["pi", ...spec.command.slice(1)]) : undefined);
  const controllerProviderMode = spec.controllerProviderAuth === true;
  if (
    controllerProviderMode &&
    (process.platform === "win32" ||
      !piActorInspection.trusted ||
      requestedModel === undefined ||
      !requestedModel.includes("/") ||
      commandRequestsExplicitExtension(spec.command.slice(1)) ||
      (spec.toolExtensionPaths?.length ?? 0) > 0 ||
      Object.keys(spec.environment ?? {}).length > 0 ||
      spec.command
        .slice(1)
        .some((argument) => argument === "--api-key" || argument.startsWith("--api-key=")))
  ) {
    throw unsupportedControllerProviderAuth(
      "Use native eval with the official Pi actor, --model PROVIDER/MODEL, and no explicit extensions, --api-key, or --env",
    );
  }
  const loadsUserExtensions =
    !controllerProviderMode &&
    piActorInspection.trusted &&
    piActorInspection.hostsExtensionRuntime &&
    !commandDisablesExtensions(spec.command.slice(1));
  const loadsExplicitExtensions =
    piActorInspection.trusted &&
    piActorInspection.hostsExtensionRuntime &&
    commandRequestsExplicitExtension(spec.command.slice(1));
  if (
    !controllerProviderMode &&
    piActorInspection.trusted &&
    !piActorInspection.hostsExtensionRuntime &&
    !commandDisablesExtensions(spec.command.slice(1))
  ) {
    throw new Error(
      "[PI_EXTENSION_RUNTIME_UNSUPPORTED] This Pi package cannot run the adapter that restricts extension tools. Pass --no-extensions to use only built-in providers.",
    );
  }
  const toolExtensionPaths = spec.toolExtensionPaths ?? [];
  if (
    toolExtensionPaths.length > 0 &&
    (!piActorInspection.trusted || !piActorInspection.hostsExtensionRuntime)
  ) {
    throw new Error(
      "[PI_EXTENSION_RUNTIME_UNSUPPORTED] --pi-extension requires the trusted official Pi package as the eval actor, with a version that can host the extension adapter.",
    );
  }
  assertToolExtensionCount(toolExtensionPaths);
  const toolExtensionSources = await Promise.all(
    toolExtensionPaths.map((entry) => resolveToolExtensionSource(entry)),
  );
  assertDistinctToolExtensionSources(toolExtensionSources);
  // Re-validate API callers exactly like the CLI; values never reach diagnostics or logs.
  const actorExtraEnvironment = parseActorEnvironment(
    Object.entries(spec.environment ?? {}).map(([name, value]) => `${name}=${value}`),
  );
  const allowedLoopbackPorts = parseLoopbackTargets(
    (spec.allowedLoopbackPorts ?? []).map(formatLoopbackTarget),
  );
  // --pi-extension sources are not model providers and never join discovery (#91).
  const deferExtensionReadiness = loadsUserExtensions || loadsExplicitExtensions;
  const restrictedDiscovery = spec.network === "provider-only" || controllerProviderMode;
  const requestedNetwork = {
    network: spec.network ?? "public",
    ...(spec.allowHosts ? { allowHosts: spec.allowHosts } : {}),
    ...(spec.blockHosts ? { blockHosts: spec.blockHosts } : {}),
  } as const;
  const initialReadinessOptions = {
    extensions: false as const,
    environment: { ...process.env, PI_CODING_AGENT_DIR: piHomeSource },
    ...(requestedModel === undefined ? {} : { requestedModel }),
    signal: interruption.abortSignal,
  };
  const sandboxRuntimeExecutable = await realpath(process.execPath);
  throwIfEvalInterrupted(interruption);
  await assertNativeSandboxReady();
  throwIfEvalInterrupted(interruption);
  // Extension-backed models are absent from a built-in-only probe. Defer that probe until
  // the same extension snapshot the actor will load is ready.
  let readiness =
    spec.piHomeSource === undefined && !deferExtensionReadiness && !restrictedDiscovery
      ? await assertPiReady(initialReadinessOptions)
      : undefined;
  throwIfEvalInterrupted(interruption);
  const validated = await validateEvalRunSpec({
    ...spec,
    piHomeSource,
    runtimeReadPaths,
  });
  throwIfEvalInterrupted(interruption);
  const validatedPiHomeSource = validated.piHomeSource;
  if (validatedPiHomeSource === undefined) {
    throw new Error("Validated eval Pi home source is unavailable");
  }
  const defaultWorkLog = options.workLogPath === undefined;
  const requestedWorkLogPath = options.workLogPath ?? generatedDefaultEvalWorkLogPath();
  if (defaultWorkLog) {
    try {
      await prepareDefaultEvalWorkLogDirectory(requestedWorkLogPath);
    } catch (error) {
      throw evalWorkLogCreateError(requestedWorkLogPath, error);
    }
  }
  let validatedWorkLogPath: string;
  try {
    validatedWorkLogPath = await validateEvalWorkLogPath(requestedWorkLogPath, [
      validated.runDir,
      ...validated.runtimeReadPaths,
    ]);
  } catch (error) {
    throw evalWorkLogCreateError(requestedWorkLogPath, error);
  }
  const outputTargets: { stdout?: string; stderr?: string } = {};
  for (const [name, requested] of [
    ["stdout", options.stdoutPath],
    ["stderr", options.stderrPath],
  ] as const) {
    if (requested === undefined) continue;
    let target: string;
    try {
      target = await validateEvalWorkLogPath(
        requested,
        [validated.runDir, ...validated.runtimeReadPaths],
        `Eval ${name} file`,
      );
    } catch (error) {
      throw new Error(
        `[EVAL_OUTPUT_FILE_CREATE_FAILED] ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (target === validatedWorkLogPath || Object.values(outputTargets).includes(target)) {
      throw new Error(
        `[EVAL_OUTPUT_FILE_CREATE_FAILED] Eval ${name} file must differ from the work log and the other output file: ${target}`,
      );
    }
    outputTargets[name] = target;
  }
  let workLog: EvalWorkLog;
  try {
    workLog = openEvalWorkLog(validatedWorkLogPath);
  } catch (error) {
    throw evalWorkLogCreateError(validatedWorkLogPath, error);
  }
  let workLogCloseFailure: unknown;
  let completedResult: EvalRunResult | undefined;
  let primaryFailure: unknown;
  let cleanupFailure: unknown;
  try {
    options.onWorkLogReady?.(workLog.path);
    recordEvalWorkLog(workLog, "eval_started", {
      pioneerVersion: PIONEER_VERSION,
      platform: process.platform,
      controllerPid: process.pid,
    });
    recordEvalWorkLog(workLog, "stage_completed", { stage: "sandbox_readiness" });
    if (readiness !== undefined) {
      recordEvalWorkLog(workLog, "stage_completed", {
        stage: "pi_readiness",
        warning: readiness.warning !== undefined,
      });
    }
    const startupCommand: [string, ...string[]] =
      piActorInspection.trusted && !isPiExecutable(validated.command[0])
        ? ["pi", ...validated.command.slice(1)]
        : [validated.command[0], ...validated.command.slice(1)];
    let optimizedPi = optimizePiStartupCommand(startupCommand, {
      disableExtensions: true,
      disableSkills: true,
      ...(readiness?.version === undefined ? {} : { piVersion: readiness.version }),
    });
    const resolvedExecutable = await resolveEvalExecutable(
      validated.command[0],
      validated.runDir,
      sanitizedBrokerEnvironment(process.env).PATH ?? "",
    );
    throwIfEvalInterrupted(interruption);
    let sandboxCommand = buildEvalLaunchCommand(resolvedExecutable, optimizedPi.command.slice(1));
    const piActor = isPiExecutable(spec.command[0]);
    const controllerPiInstallation = piActor
      ? await (async () => {
          try {
            const controllerPi = await resolveEvalExecutable(
              "pi",
              validated.runDir,
              sanitizedBrokerEnvironment(process.env).PATH ?? "",
            );
            return await findValidatedPiPackageRoot(controllerPi.commandPath);
          } catch {
            return undefined;
          }
        })()
      : undefined;
    const piInstallation =
      piActor || piActorInspection.trusted
        ? await findValidatedPiPackageRoot(resolvedExecutable.commandPath, validated.runDir)
        : undefined;
    throwIfEvalInterrupted(interruption);
    if (piActor && !isTrustedPiInstallation(piInstallation, controllerPiInstallation)) {
      throw new Error("Pi eval actor is not a validated Pi installation");
    }
    if (
      piActorInspection.packageRoot !== undefined &&
      piInstallation?.packageRoot !== piActorInspection.packageRoot
    ) {
      throw new Error("Pi eval actor is not a validated Pi installation");
    }
    const executableReadPaths = buildEvalExecutableReadPaths(resolvedExecutable, piInstallation);
    const platformRuntimeReadPaths = await macosRuntimeReadPaths(process.execPath);
    throwIfEvalInterrupted(interruption);
    const completeActorReadPaths = [
      ...validated.runtimeReadPaths,
      sandboxRuntimeExecutable,
      ...platformRuntimeReadPaths,
      ...executableReadPaths,
    ];
    await assertExtensionCacheDisjointFromGrants({ "eval executable": completeActorReadPaths });
    assertPiHomeSeparatedFromActorGrants(validatedPiHomeSource, completeActorReadPaths);
    try {
      await assertEvalWorkLogNotActorVisible(workLog.path, [
        validated.runDir,
        ...completeActorReadPaths,
      ]);
    } catch (error) {
      throw evalWorkLogCreateError(workLog.path, error);
    }
    for (const [name, target] of Object.entries(outputTargets)) {
      try {
        await assertEvalWorkLogNotActorVisible(
          target,
          [validated.runDir, ...completeActorReadPaths],
          `Eval ${name} file`,
        );
      } catch (error) {
        throw new Error(
          `[EVAL_OUTPUT_FILE_CREATE_FAILED] ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const readinessOptions = {
      extensions: false,
      environment: { ...process.env, PI_CODING_AGENT_DIR: validatedPiHomeSource },
      ...(requestedModel === undefined ? {} : { requestedModel }),
      signal: interruption.abortSignal,
    };
    if (readiness === undefined && !deferExtensionReadiness && !restrictedDiscovery) {
      recordEvalWorkLog(workLog, "stage_started", { stage: "pi_readiness" });
      readiness = await assertPiReady(readinessOptions);
      recordEvalWorkLog(workLog, "stage_completed", {
        stage: "pi_readiness",
        warning: readiness.warning !== undefined,
      });
      optimizedPi = applyPiVersionToStartup(optimizedPi, readiness.version);
      sandboxCommand = applyPiVersionToStartupCommand(
        sandboxCommand,
        readiness.version,
        optimizedPi.piActor,
      );
    }
    throwIfEvalInterrupted(interruption);
    const controllerTempRoot =
      options.controllerScratchBase === undefined
        ? await realpath(process.platform === "darwin" ? "/private/tmp" : "/tmp")
        : await validateControllerScratchBase(options.controllerScratchBase);
    throwIfEvalInterrupted(interruption);
    if (options.controllerScratchBase !== undefined) {
      // Same rule as the review path: controller scratch inside an actor grant would write
      // through a mount the actor is promised read-only and overlap the run tree.
      assertScratchBaseOutsideGrants(controllerTempRoot, [
        validated.runDir,
        ...validated.runtimeReadPaths,
        ...(validated.piHomeSource === undefined ? [] : [validated.piHomeSource]),
        sandboxRuntimeExecutable,
        ...platformRuntimeReadPaths,
        // The executable grants include the validated Pi package root, which is mounted
        // read-only later; omitting it here would let mkdtemp write inside that tree before
        // the full overlap check rejects the request.
        ...executableReadPaths,
      ]);
    }
    const createdIsolationDir = await mkdtemp(
      path.join(controllerTempRoot, "pioneer-eval-control-"),
    );
    let isolationDir: string;
    try {
      isolationDir = await adoptCreatedScratchDirectory(createdIsolationDir);
    } catch (error) {
      await rm(createdIsolationDir, { recursive: true, force: true });
      throw error;
    }
    const throwIfSetupInterrupted = (): void => {
      throwIfEvalInterrupted(interruption);
    };
    const actorScratchDir = path.join(isolationDir, "actor-scratch");
    const probeScript = path.join(isolationDir, "probe.mjs");
    const probeSpec = path.join(isolationDir, "probe.json");
    const launcherScript = path.join(isolationDir, "launch.mjs");
    const launchSpec = path.join(isolationDir, "launch.json");
    const deniedWritePath = path.join(
      path.dirname(validated.runDir),
      `.escape-${randomBytes(8).toString("hex")}`,
    );
    const loopbackBridges: LinuxProxyBridge[] = [];
    const loopbackRelays: LinuxLoopbackRelay[] = [];
    let lanProbe: Awaited<ReturnType<typeof listenForLanProbe>> | undefined;
    let proxy: PublicEgressProxy | undefined;
    let bridge: LinuxProxyBridge | undefined;
    let bridgeRoot: string | undefined;
    let authBroker: PiAuthBroker | undefined;
    let controllerProvider: ControllerProviderAuth | undefined;
    let extensionReadPaths: readonly string[] = [];
    let stagedExtensionRoot: string | undefined;
    let snapshotHandle: PreparedExtensions["snapshotHandle"];
    try {
      const actorGrantPaths = [validated.runDir, ...completeActorReadPaths];
      await assertExtensionCacheDisjointFromGrants({ "eval scratch": [isolationDir] });
      if (actorGrantPaths.some((grantPath) => pathsOverlap(isolationDir, grantPath))) {
        throw new Error("Eval controller directory must not overlap actor grants");
      }
      throwIfSetupInterrupted();
      await mkdir(actorScratchDir, { mode: 0o700 });
      throwIfSetupInterrupted();
      recordEvalWorkLog(workLog, "stage_started", { stage: "pi_home_snapshot" });
      if (controllerProviderMode) {
        controllerProvider = await prepareControllerProviderAuth(
          validatedPiHomeSource,
          requestedModel,
          requestedNetwork,
        );
      }
      const piHome = await prepareIsolatedPiHome({
        sourceDir: validatedPiHomeSource,
        destination: path.join(actorScratchDir, "pi-home"),
        mode: "eval",
        checkAborted: throwIfSetupInterrupted,
        ...(controllerProvider === undefined
          ? {}
          : { controllerProviderFiles: controllerProvider.files }),
      });
      const linuxIdentity =
        process.platform === "linux"
          ? await stageLinuxIdentity(isolationDir, piHome.homeDir)
          : undefined;
      const identityPolicy = linuxIdentity === undefined ? {} : { linuxIdentity };
      const identityFiles =
        linuxIdentity === undefined ? [] : [linuxIdentity.passwd, linuxIdentity.group];
      recordEvalWorkLog(workLog, "stage_completed", { stage: "pi_home_snapshot" });
      throwIfSetupInterrupted();
      let actorEnvironment: Readonly<Record<string, string>> = {
        ...optimizedPi.environment,
        ...piHome.environment,
      };
      const providerNetwork =
        controllerProvider?.providerNetwork ??
        (await prepareProviderNetwork(
          requestedNetwork,
          piHome.agentDir,
          readiness?.resolvedModel ?? requestedModel,
        ));
      const selection = requestedModel ?? providerNetwork.defaultModel;
      const oauthProviders = await snapshotOAuthProviders(piHome.agentDir);
      if (
        oauthBrokerRequiredButUnavailable({
          trusted: piActorInspection.trusted,
          hostsAuthAdapter: piActorInspection.hostsAuthAdapter,
          platform: process.platform,
          oauthProviders: oauthProviders.size,
        })
      ) {
        throw new Error("[PI_OAUTH_REFRESH_FAILED] Pi cannot persist OAuth refresh-token rotation");
      }
      const needsAuthBroker =
        piActorInspection.trusted &&
        piActorInspection.hostsAuthAdapter &&
        process.platform !== "win32" &&
        oauthProviders.size > 0;
      const explicitExtension = commandRequestsExplicitExtension(validated.command.slice(1));
      if (
        explicitExtension &&
        piActorInspection.trusted &&
        !piActorInspection.hostsExtensionRuntime
      ) {
        throw new Error(
          "Explicit Pi extensions require the tool-stripping adapter, and this Pi package cannot host it",
        );
      }
      // Built-in-only opt-out skips the enabled user set. OAuth still uses the broker,
      // and an explicit --extension still goes through the adapter so its tools are removed.
      const stagePiAdapter =
        loadsUserExtensions ||
        needsAuthBroker ||
        toolExtensionSources.length > 0 ||
        (explicitExtension && piActorInspection.trusted && piActorInspection.hostsExtensionRuntime);
      if (stagePiAdapter) {
        const staged = await stageEvalPiExtensions(
          resolvedExecutable.commandPath,
          validatedPiHomeSource,
          isolationDir,
          piHome,
          validated.command,
          throwIfSetupInterrupted,
          interruption.abortSignal,
          loadsUserExtensions,
          explicitExtensionPaths(validated.command.slice(1), validated.runDir),
          validated.runDir,
          [workLog.path, ...(options.deniedReadProbePaths ?? [])],
          toolExtensionSources,
          readiness?.version,
          providerNetwork,
          (event) => recordEvalWorkLog(workLog, "extension_snapshot", { ...event }),
        );
        authBroker = staged.authBroker;
        extensionReadPaths = staged.readPaths;
        stagedExtensionRoot = staged.runtime.extensionRoot;
        snapshotHandle = staged.runtime.extensions.snapshotHandle;
        optimizedPi = staged.optimized;
        sandboxCommand = [...staged.command] as [string, ...string[]];
        actorEnvironment = {
          ...staged.optimized.environment,
          ...piHome.environment,
          ...staged.authBroker?.environment,
        };
        if ((deferExtensionReadiness || restrictedDiscovery) && readiness === undefined) {
          recordEvalWorkLog(workLog, "stage_started", { stage: "pi_readiness" });
          readiness = await assertPiReady({
            command: [resolvedExecutable.commandPath],
            environment: { ...process.env, PI_CODING_AGENT_DIR: validatedPiHomeSource },
            preparedRuntime: staged.runtime,
            ...(selection === undefined ? {} : { requestedModel: selection }),
            signal: interruption.abortSignal,
          });
          recordEvalWorkLog(workLog, "stage_completed", {
            stage: "pi_readiness",
            warning: readiness.warning !== undefined,
          });
          optimizedPi = applyPiVersionToStartup(optimizedPi, readiness.version);
          sandboxCommand = applyPiVersionToStartupCommand(
            sandboxCommand,
            readiness.version,
            optimizedPi.piActor,
          );
        }
      }
      if (restrictedDiscovery && readiness === undefined) {
        recordEvalWorkLog(workLog, "stage_started", { stage: "pi_readiness" });
        const environment =
          controllerProvider === undefined
            ? readinessOptions.environment
            : { ...sanitizedBrokerEnvironment(process.env), ...piHome.environment };
        const piCommand = await resolvePiCommand("pi", environment);
        const extensionRoot = path.join(isolationDir, "pi-discovery");
        await mkdir(extensionRoot, { mode: 0o700 });
        readiness = await assertPiReady({
          ...readinessOptions,
          command: piCommand,
          environment,
          ...(controllerProvider === undefined ? {} : { extensions: true }),
          ...(selection === undefined ? {} : { requestedModel: selection }),
          preparedRuntime: {
            scratch: actorScratchDir,
            extensionRoot,
            extensionReadRoots: [extensionRoot],
            home: piHome,
            extensions: {
              command: piCommand,
              paths: [],
              sourcePaths: [],
              digest: "0".repeat(64),
              entries: 0,
              bytes: 0,
            },
            network: requestedNetwork.network,
            providerNetwork,
            ...(controllerProvider === undefined
              ? {}
              : { controllerProviderAuth: controllerProvider }),
          },
        });
        recordEvalWorkLog(workLog, "stage_completed", {
          stage: "pi_readiness",
          warning: readiness.warning !== undefined,
        });
      }
      providerNetwork.bind(readiness?.resolvedModel);
      const egressPolicy = providerNetwork.policy;
      options.onNetworkPolicy?.(describeEgressPolicy(egressPolicy));
      throwIfSetupInterrupted();
      sandboxCommand = applyPiVersionToStartupCommand(
        sandboxCommand,
        readiness?.version,
        optimizedPi.piActor,
      );
      optimizedPi = applyPiVersionToStartup(optimizedPi, readiness?.version);
      await writeFile(deniedWritePath, OUTSIDE_SENTINEL_CONTENT, { flag: "wx", mode: 0o600 });
      await writeFile(probeScript, PROBE_SOURCE, { flag: "wx", mode: 0o500 });
      await writeFile(launcherScript, LAUNCHER_SOURCE, { flag: "wx", mode: 0o500 });
      await writeFile(
        launchSpec,
        JSON.stringify({
          command: sandboxCommand,
          cwd: validated.runDir,
          // Operator variables first, so every Pioneer-controlled value still wins.
          environment: { ...actorExtraEnvironment, ...actorEnvironment },
        }),
        { flag: "wx", mode: 0o400 },
      );
      throwIfSetupInterrupted();

      lanProbe = await listenForLanProbe(allowedLoopbackPorts);
      throwIfSetupInterrupted();
      await writeFile(
        probeSpec,
        JSON.stringify({
          deniedReadPaths: [deniedWritePath, ...(options.deniedReadProbePaths ?? [])],
          deniedWritePath,
          localPort: lanProbe.port,
        }),
        { flag: "wx", mode: 0o400 },
      );
      throwIfSetupInterrupted();

      recordEvalWorkLog(workLog, "stage_started", { stage: "network_proxy" });
      const actorLoopbackPorts =
        controllerProvider === undefined
          ? allowedLoopbackPorts
          : [...new Set([...allowedLoopbackPorts, controllerProvider.gateway.port])];
      const proxyToken = randomBytes(32).toString("hex");
      const resolve = createEgressResolver(egressPolicy);
      proxy = await startEgressProxy(proxyToken, authBroker?.resolveWith(resolve) ?? resolve);
      throwIfSetupInterrupted();
      const linuxBwrapPath =
        process.platform === "linux" ? await resolveLinuxBwrapPath() : undefined;
      if (process.platform === "linux" && linuxBwrapPath === undefined) {
        throw new Error("Linux sandboxing requires Bubblewrap (`bwrap`) to be installed");
      }
      if (process.platform === "linux") {
        bridgeRoot = await mkdtemp(path.join(controllerTempRoot, "pir-bridge-"));
        bridge = await startLinuxProxyBridge(proxy.url, path.join(bridgeRoot, "proxy.sock"));
        throwIfSetupInterrupted();
        for (const port of actorLoopbackPorts) {
          const socketPath = path.join(bridgeRoot, `loopback-${port}.sock`);
          loopbackBridges.push(await startLinuxLoopbackBridge(port, socketPath));
          loopbackRelays.push({ port, socketPath });
          throwIfSetupInterrupted();
        }
      }
      const sharedRuntimeReadPaths = [
        ...validated.runtimeReadPaths,
        sandboxRuntimeExecutable,
        ...platformRuntimeReadPaths,
      ];
      const probeConfig = buildEvalSandboxConfig({
        platform: process.platform as "darwin" | "linux" | "win32",
        runDir: validated.runDir,
        runtimeReadPaths: [...sharedRuntimeReadPaths, probeScript, probeSpec],
        parentProxyUrl: proxy.url,
        // Probe under the actor's exact network policy, so an allowed port cannot widen it.
        loopbackPorts: allowedLoopbackPorts,
      });
      const actorConfig = buildEvalSandboxConfig({
        platform: process.platform as "darwin" | "linux" | "win32",
        runDir: validated.runDir,
        runtimeReadPaths: [
          ...sharedRuntimeReadPaths,
          launcherScript,
          launchSpec,
          ...executableReadPaths,
          ...extensionReadPaths,
        ],
        writableScratchPaths: [...evalIsolatedPiHomeWritablePaths(piHome)],
        parentProxyUrl: proxy.url,
        loopbackPorts: actorLoopbackPorts,
      });
      if (controllerProvider !== undefined) {
        await assertControllerProviderAuthOutsideGrants(validatedPiHomeSource, [
          ...actorConfig.readOnlyPaths,
          ...actorConfig.writablePaths,
        ]);
      }
      recordEvalWorkLog(workLog, "stage_completed", {
        stage: "network_proxy",
        allowedLoopback: allowedLoopbackPorts.map(formatLoopbackTarget),
      });
      process.env.PIONEER_HOST_SECRET = randomBytes(32).toString("hex");
      const timeoutMs = options.timeoutMs ?? 300_000;
      throwIfSetupInterrupted();
      recordEvalWorkLog(workLog, "stage_started", { stage: "isolation_probe" });
      const probeResult = await withPiStagedIntegrity(
        {
          controllerFiles: [probeScript, probeSpec, ...identityFiles],
          checkAborted: throwIfSetupInterrupted,
        },
        async () =>
          await sandboxAndCapture(
            { ...probeConfig, ...identityPolicy },
            [sandboxRuntimeExecutable, probeScript, probeSpec],
            validated.runDir,
            Math.min(timeoutMs, 30_000),
            linuxBwrapPath,
            bridge?.socketPath,
            sandboxRuntimeExecutable,
            loopbackRelays.filter(({ port }) => allowedLoopbackPorts.includes(port)),
          ),
      );
      recordEvalWorkLog(workLog, "stage_completed", {
        stage: "isolation_probe",
        exitCode: probeResult.exitCode,
        interrupted: probeResult.interrupted !== undefined,
      });
      if (probeResult.interrupted !== undefined) {
        completedResult = withWorkLogPath(probeResult, workLog.path);
      } else if (probeResult.exitCode !== 0 || probeResult.stdout.trim() !== "isolation-ok") {
        throw new Error(
          `Eval isolation probe failed closed: ${probeResult.stderr || probeResult.stdout}`,
        );
      } else if ((await readFile(deniedWritePath, "utf8")) !== OUTSIDE_SENTINEL_CONTENT) {
        throw new Error("Eval isolation probe failed closed: host sentinel was modified");
      } else {
        throwIfSetupInterrupted();
        recordEvalWorkLog(workLog, "stage_started", {
          stage: "actor",
          actorEnvironmentNames: Object.keys(actorExtraEnvironment).sort(),
          toolExtensionCount: toolExtensionSources.length,
          stdoutFile: outputTargets.stdout !== undefined,
          stderrFile: outputTargets.stderr !== undefined,
        });
        const result = await withPiStagedIntegrity(
          {
            agentDir: piHome.agentDir,
            ...(stagedExtensionRoot === undefined ? {} : { extensionRoot: stagedExtensionRoot }),
            extensionSnapshot: snapshotHandle,
            controllerFiles: [launcherScript, launchSpec, ...identityFiles],
            checkAborted: throwIfSetupInterrupted,
          },
          async () => {
            const sinks = openEvalOutputFiles(outputTargets);
            try {
              return await sandboxAndCapture(
                {
                  ...actorConfig,
                  ...identityPolicy,
                  ...extensionCacheSandboxPolicy(snapshotHandle),
                },
                [sandboxRuntimeExecutable, launcherScript, launchSpec],
                validated.runDir,
                timeoutMs,
                linuxBwrapPath,
                bridge?.socketPath,
                sandboxRuntimeExecutable,
                loopbackRelays,
                sinks,
                true,
              );
            } finally {
              closeEvalOutputFiles(sinks);
            }
          },
        );
        recordEvalWorkLog(workLog, "stage_completed", {
          stage: "actor",
          exitCode: result.exitCode,
          timedOut: result.timedOut === true,
          containmentFailure: result.containmentFailure === true,
          stdoutBytes: Buffer.byteLength(result.stdout),
          stderrBytes: Buffer.byteLength(result.stderr),
        });
        completedResult = withWorkLogPath(
          {
            ...result,
            ...(readiness?.warning === undefined ? {} : { warning: readiness.warning }),
          },
          workLog.path,
        );
      }
    } catch (error) {
      if (error instanceof EvalSetupInterrupted)
        completedResult = withWorkLogPath(interruptedEvalResult(error.signal), workLog.path);
      else if (error instanceof PiStagedIntegrityError)
        completedResult = withWorkLogPath(
          {
            exitCode: 1,
            signal: null,
            stdout: "",
            stderr: error.message,
            containmentFailure: true,
          },
          workLog.path,
        );
      else primaryFailure = error;
    } finally {
      delete process.env.PIONEER_HOST_SECRET;
      // The refresh worker reads the staged extension tree. Shut the broker down before
      // that tree is deleted, or a rotation can be lost after the provider already issued it.
      let brokerCloseFailure: unknown;
      try {
        await authBroker?.close();
      } catch (error) {
        brokerCloseFailure = error;
      }
      const cleanupResults = await Promise.allSettled([
        brokerCloseFailure === undefined ? snapshotHandle?.release() : undefined,
        controllerProvider?.gateway.close(),
        bridge?.close(),
        ...loopbackBridges.map((loopbackBridge) => loopbackBridge.close()),
        bridgeRoot === undefined ? undefined : rm(bridgeRoot, { recursive: true, force: true }),
        proxy?.close(),
        lanProbe?.close(),
        unlink(deniedWritePath).catch(() => undefined),
        rm(isolationDir, { recursive: true, force: true }),
      ]);
      cleanupFailure =
        brokerCloseFailure ??
        cleanupResults.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        )?.reason;
      try {
        recordEvalWorkLog(workLog, "stage_completed", {
          stage: "cleanup",
          failed: cleanupFailure !== undefined,
        });
      } catch (error) {
        workLogCloseFailure ??= error;
      }
    }
    if (workLogCloseFailure === undefined && completedResult !== undefined) {
      try {
        recordEvalWorkLog(workLog, "eval_completed", {
          exitCode: completedResult.exitCode,
          timedOut: completedResult.timedOut === true,
          containmentFailure: completedResult.containmentFailure === true,
          interrupted: completedResult.interrupted !== undefined,
        });
      } catch (error) {
        workLogCloseFailure = error;
      }
    } else if (workLogCloseFailure === undefined && primaryFailure !== undefined) {
      try {
        recordEvalWorkLog(workLog, "eval_failed", {
          error: primaryFailure instanceof Error ? primaryFailure.message : String(primaryFailure),
        });
      } catch (error) {
        workLogCloseFailure = error;
      }
    }
  } finally {
    try {
      closeEvalWorkLog(workLog);
    } catch (error) {
      workLogCloseFailure = error;
    }
  }
  if (workLogCloseFailure !== undefined && primaryFailure !== undefined) {
    throw new EvalCleanupFailed(
      [primaryFailure, workLogCloseFailure],
      `${primaryFailure instanceof Error ? primaryFailure.message : String(primaryFailure)}\n${workLogCloseFailure instanceof Error ? workLogCloseFailure.message : String(workLogCloseFailure)}`,
    );
  }
  if (workLogCloseFailure !== undefined) throw workLogCloseFailure;
  if (primaryFailure !== undefined && cleanupFailure !== undefined) {
    throw new EvalCleanupFailed(
      [primaryFailure, cleanupFailure],
      "Eval execution failed and temporary state cleanup also failed",
    );
  }
  if (cleanupFailure !== undefined) {
    throw new EvalCleanupFailed([cleanupFailure], "Eval temporary state cleanup failed");
  }
  if (primaryFailure !== undefined) throw primaryFailure;
  if (interruption.signal !== undefined && completedResult?.interrupted === undefined) {
    completedResult = withWorkLogPath(
      interruptedEvalResult(interruption.signal, completedResult),
      workLog.path,
    );
  }
  if (completedResult === undefined) throw new Error("Eval run ended without a result");
  return withWorkLogPath(completedResult, workLog.path);
}
