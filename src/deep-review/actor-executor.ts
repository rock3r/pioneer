import { copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { validateControllerScratchBase } from "../controller-scratch.js";
import { resolveLinuxBwrapPath } from "../eval-run/linux-install.js";
import { macosRuntimeReadPaths } from "../eval-run/macos-runtime.js";
import { resolvePublicTarget, startEgressProxy } from "../eval-run/public-egress-proxy.js";
import { resolvePiCommand } from "../pi-command.js";
import { cleanupReviewRuntime, prepareReviewRuntime } from "../pi-extension-discovery.js";
import {
  extensionCacheSandboxPolicy,
  runtimeReadRoots,
  withNoForkSandbox,
} from "../pi-extension-runtime.js";
import { extensionPathsWithCapabilities } from "../pi-extension-snapshot.js";
import {
  extensionPackageNames,
  subprocessDenialWarnings,
} from "../pi-extension-subprocess-guard.js";
import { defaultPiAgentDir } from "../pi-home.js";
import { assertPiReady, reviewRuntimeEnvironment } from "../pi-readiness.js";
import { withPiStagedIntegrity } from "../pi-staged-integrity.js";
import {
  applyPiVersionToStartup,
  applyResolvedPiLaunch,
  optimizePiStartupCommand,
} from "../pi-startup.js";
import { buildReviewSandboxConfig, validateReviewPaths } from "../review/isolation.js";
import {
  createReviewScratchDirectory,
  piRuntimePaths,
  reviewProcessEnvironment,
  runReviewRpc,
} from "../review/runner.js";
import type { ReviewWorkLog } from "../review/work-log.js";
import { buildLinuxSandboxArgv, buildMacosSandboxArgv } from "../sandbox/launcher.js";
import {
  type LinuxProxyBridge,
  startLinuxLoopbackBridge,
  startLinuxProxyBridge,
} from "../sandbox/linux-proxy-bridge.js";
import { assertNativeSandboxReady } from "../sandbox/platform-readiness.js";
import { resolveSelectedCapabilityExtensions } from "./capability-profile.js";
import type { CouncilMemberV1, DeepReviewConfigV1 } from "./config.js";
import type { PresidentOutputV1, WorkerOutputV1 } from "./finding.js";
import { parsePresidentOutputV1, parseWorkerOutputV1 } from "./finding.js";
import {
  bundledDeepReviewInspectionExtensionPath,
  bundledDeepReviewInspectionRuntimeReadPaths,
  deepReviewActorTools,
} from "./inspection-extension.js";
import { maximumModelOutputBytes } from "./result-output.js";
import type {
  DeepReviewActorExecutor,
  DeepReviewPresidentActorRequest,
  DeepReviewWorkerActorRequest,
} from "./runner.js";
import {
  buildStructuredActorPiCommand,
  deepReviewActorEnvironment,
  parseStructuredActorOutput,
} from "./structured-actor.js";

export interface CreateDeepReviewActorExecutorOptions {
  readonly onExtensionSnapshot?: (
    memberId: string,
    event: import("../pi-extension-cache.js").ExtensionSnapshotCacheEvent,
  ) => void;
  readonly piHomeSource?: string;
  readonly packageRoot?: string;
  readonly config: DeepReviewConfigV1;
  /** Receives each controller-validated actor warning with the council member that raised it. */
  readonly onActorWarning?: (memberId: string, warning: string) => void;
}

async function stageActorStoreFile(
  sourcePath: string,
  actorScratchDir: string,
  fileName: string,
): Promise<string> {
  const destination = path.join(actorScratchDir, fileName);
  await copyFile(sourcePath, destination);
  return destination;
}

interface ActorHome {
  readonly piHomeDir: string;
  readonly homeDir: string;
  readonly tmpDir: string;
}

export interface SandboxedToolActorRequest {
  readonly member: Pick<CouncilMemberV1, "id" | "model" | "thinking">;
  readonly prompt: string;
  readonly sourceDir: string;
  readonly actorScratchDir: string;
  readonly timeoutMs: number;
  /** The bundled extension that supplies the actor's only tools. */
  readonly extension: { readonly path: string; readonly readPaths: readonly string[] };
  readonly tools: readonly string[];
  readonly environment: (
    base: Readonly<Record<string, string>>,
    home: ActorHome,
  ) => Readonly<Record<string, string>>;
  readonly capabilityExtensions?: readonly string[];
  /** One exact controller loopback port the actor may reach directly. */
  readonly loopbackPort?: number;
  readonly maxRpcOutputBytes?: number;
  readonly workLog?: ReviewWorkLog;
  readonly signal?: AbortSignal;
}

export interface SandboxedToolActorOptions {
  readonly piHomeSource?: string;
  readonly onExtensionSnapshot?: CreateDeepReviewActorExecutorOptions["onExtensionSnapshot"];
  readonly onActorWarning?: CreateDeepReviewActorExecutorOptions["onActorWarning"];
}

async function launchStructuredActor(
  request: {
    readonly member: CouncilMemberV1;
    readonly prompt: string;
    readonly packetPath: string;
    readonly sourceDir: string;
    readonly actorScratchDir: string;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
    readonly includePresidentTools: boolean;
    readonly candidateStorePath?: string;
    readonly signal?: AbortSignal;
  },
  options: CreateDeepReviewActorExecutorOptions,
): Promise<string> {
  if (process.platform === "win32") {
    throw new Error("[DEEP_REVIEW_WORKER_FAILED] deep review is unsupported on Windows");
  }
  const { sourceDir } = await validateReviewPaths({ sourceDir: request.sourceDir });
  const piHomeSource = await realpath(options.piHomeSource ?? defaultPiAgentDir());
  const capabilityExtensions = await resolveSelectedCapabilityExtensions(options.config, [
    sourceDir,
    piHomeSource,
  ]);
  const packetPath = await stageActorStoreFile(
    request.packetPath,
    request.actorScratchDir,
    "packet.json",
  );
  const candidateStorePath =
    request.candidateStorePath === undefined
      ? undefined
      : await stageActorStoreFile(
          request.candidateStorePath,
          request.actorScratchDir,
          "candidates.json",
        );
  return await launchSandboxedToolActor(
    {
      member: request.member,
      prompt: request.prompt,
      sourceDir,
      actorScratchDir: request.actorScratchDir,
      timeoutMs: request.timeoutMs,
      extension: {
        path: bundledDeepReviewInspectionExtensionPath(options.packageRoot),
        readPaths: bundledDeepReviewInspectionRuntimeReadPaths(options.packageRoot),
      },
      tools: deepReviewActorTools(request.includePresidentTools),
      environment: (base, home) =>
        deepReviewActorEnvironment(base, {
          ...home,
          packetPath,
          sourceDir,
          ...(candidateStorePath === undefined ? {} : { candidateStorePath }),
        }),
      capabilityExtensions,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    },
    options,
  );
}

/** Runs one Pi actor in the native sandbox with only the tools of a bundled extension. */
export async function launchSandboxedToolActor(
  request: SandboxedToolActorRequest,
  options: SandboxedToolActorOptions = {},
): Promise<string> {
  const validatedPaths = await validateReviewPaths({ sourceDir: request.sourceDir });
  const piHomeSource = await realpath(options.piHomeSource ?? defaultPiAgentDir());
  const capabilityExtensions = request.capabilityExtensions ?? [];
  const inspectionExtension = request.extension.path;
  const extensionPaths = [...capabilityExtensions, ...request.extension.readPaths];

  const piEnvironment = { ...process.env, PI_CODING_AGENT_DIR: piHomeSource };
  const command = await resolvePiCommand("pi", piEnvironment);
  const runtime = await prepareReviewRuntime(
    command,
    piHomeSource,
    reviewRuntimeEnvironment(piEnvironment),
    path.dirname(request.actorScratchDir),
    undefined,
    true,
    "public",
    request.signal,
    capabilityExtensions,
    {
      repositorySource: validatedPaths.sourceDir,
      cache: {
        record: (event) => options.onExtensionSnapshot?.(request.member.id, event),
      },
    },
  );
  try {
    const readiness = await assertPiReady({
      command,
      preparedRuntime: runtime,
      environment: { ...process.env, PI_CODING_AGENT_DIR: piHomeSource },
      requestedModel: request.member.model,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    // Discovery may already have contained a subprocess denial that the actor never repeats.
    const extensionPackages = extensionPackageNames([
      ...runtime.extensions.paths,
      ...runtime.extensions.sourcePaths,
    ]);
    for (const warning of subprocessDenialWarnings(readiness.warning ?? "", extensionPackages)) {
      options.onActorWarning?.(request.member.id, warning);
    }
    await assertNativeSandboxReady();

    const runtimeReadPaths = [
      ...runtime.extensionReadRoots,
      ...runtimeReadRoots(runtime.extensions),
      ...(await piRuntimePaths("pi")),
      ...(await piRuntimePaths("node")),
      ...(await macosRuntimeReadPaths(process.execPath)),
      ...extensionPaths,
    ];

    const scratchDir = request.actorScratchDir;
    const piHome = runtime.home;
    const sessionDir = await mkdtemp(path.join(scratchDir, "session-"));

    const baseCommand = buildStructuredActorPiCommand("pi", {
      model: request.member.model,
      ...(request.member.thinking === undefined ? {} : { thinking: request.member.thinking }),
      tools: request.tools,
      extensionPath: inspectionExtension,
      piHomeDir: piHome.agentDir,
      sessionDir,
      actorEnvironment: {},
    });

    const optimized = applyPiVersionToStartup(
      applyResolvedPiLaunch(
        optimizePiStartupCommand(baseCommand, {
          disableExtensions: true,
          disableSkills: true,
          extensions: extensionPathsWithCapabilities(runtime.extensions, capabilityExtensions),
          noSession: false,
          sessionDir,
          tools: request.tools,
          ...(readiness.version === undefined ? {} : { piVersion: readiness.version }),
        }),
        [
          ...withNoForkSandbox(runtime.extensions),
          "--pioneer-inspection-extension",
          inspectionExtension,
        ],
      ),
      readiness.version,
    );

    const actorEnvironment = request.environment(
      { ...optimized.environment, ...piHome.environment },
      { piHomeDir: piHome.agentDir, homeDir: piHome.homeDir, tmpDir: piHome.tmpDir },
    );

    const environment = {
      ...actorEnvironment,
      ...(process.platform === "darwin"
        ? {
            OPENSSL_CONF: "/private/etc/ssl/openssl.cnf",
            SSL_CERT_FILE: "/private/etc/ssl/cert.pem",
          }
        : {}),
    };

    let proxy: Awaited<ReturnType<typeof startEgressProxy>> | undefined;
    let bridge: LinuxProxyBridge | undefined;
    let loopbackBridge: LinuxProxyBridge | undefined;
    let bridgeRoot: string | undefined;

    try {
      proxy = await startEgressProxy(
        crypto.randomUUID(),
        runtime.authBroker?.resolveWith(resolvePublicTarget) ?? resolvePublicTarget,
      );
      const bwrapPath = process.platform === "linux" ? await resolveLinuxBwrapPath() : undefined;
      if (process.platform === "linux" && bwrapPath === undefined) {
        throw new Error("Linux sandboxing requires Bubblewrap (`bwrap`) to be installed");
      }
      if (process.platform === "linux" && proxy !== undefined) {
        const scratchBase = "/tmp";
        bridgeRoot = await mkdtemp(path.join(scratchBase, "pdr-bridge-"));
        bridge = await startLinuxProxyBridge(proxy.url, path.join(bridgeRoot, "proxy.sock"));
        if (request.loopbackPort !== undefined) {
          loopbackBridge = await startLinuxLoopbackBridge(
            request.loopbackPort,
            path.join(bridgeRoot, "tools.sock"),
          );
        }
      }

      const reviewConfig = buildReviewSandboxConfig({
        platform: process.platform as "darwin" | "linux",
        ...validatedPaths,
        scratchDir,
        runtimeReadPaths,
        network: "public",
        parentProxyUrl: proxy.url,
        sessionDir,
      });
      const sandboxConfig =
        request.loopbackPort === undefined
          ? reviewConfig
          : { ...reviewConfig, loopbackPorts: [request.loopbackPort] };
      const launch =
        process.platform === "darwin"
          ? buildMacosSandboxArgv(
              {
                ...sandboxConfig,
                writablePaths: [...sandboxConfig.writablePaths, runtime.scratch],
                allowProcessFork: false,
              },
              optimized.command,
            )
          : buildLinuxSandboxArgv(
              {
                ...sandboxConfig,
                ...extensionCacheSandboxPolicy(runtime.extensions.snapshotHandle),
                writablePaths: [...sandboxConfig.writablePaths, runtime.scratch],
              },
              optimized.command,
              bwrapPath ?? "",
              bridge?.socketPath,
              undefined,
              request.loopbackPort === undefined || loopbackBridge === undefined
                ? []
                : [{ port: request.loopbackPort, socketPath: loopbackBridge.socketPath }],
            );

      return await withPiStagedIntegrity(
        {
          agentDir: runtime.home.agentDir,
          extensionRoot: runtime.extensionRoot,
          extensionSnapshot: runtime.extensions.snapshotHandle,
        },
        async () =>
          await runReviewRpc(
            launch.argv,
            validatedPaths.sourceDir,
            reviewProcessEnvironment(launch.environment, environment),
            request.prompt,
            request.timeoutMs,
            {
              onActorWarning: (warning) => options.onActorWarning?.(request.member.id, warning),
              extensionPackages,
              ...(request.maxRpcOutputBytes === undefined
                ? {}
                : { maxRpcOutputBytes: request.maxRpcOutputBytes }),
              ...(request.signal === undefined ? {} : { signal: request.signal }),
              ...(request.workLog === undefined ? {} : { workLog: request.workLog }),
            },
          ),
      );
    } finally {
      await loopbackBridge?.close();
      await bridge?.close();
      if (bridgeRoot !== undefined) {
        await rm(bridgeRoot, { recursive: true, force: true });
      }
      await proxy?.close();
    }
  } finally {
    await cleanupReviewRuntime(runtime);
  }
}

export function createDeepReviewActorExecutor(
  options: CreateDeepReviewActorExecutorOptions,
): DeepReviewActorExecutor {
  return {
    async runWorker(request: DeepReviewWorkerActorRequest): Promise<WorkerOutputV1> {
      const assistantText = await launchStructuredActor(
        {
          member: request.member,
          prompt: request.prompt,
          packetPath: request.packetPath,
          sourceDir: request.sourceDir,
          actorScratchDir: request.actorScratchDir,
          timeoutMs: request.timeoutMs,
          maxOutputBytes: request.maxOutputBytes,
          includePresidentTools: false,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        options,
      );
      return parseStructuredActorOutput(assistantText, {
        maxOutputBytes: request.maxOutputBytes,
        parse: parseWorkerOutputV1,
      });
    },
    async runPresident(request: DeepReviewPresidentActorRequest): Promise<PresidentOutputV1> {
      const assistantText = await launchStructuredActor(
        {
          member: request.member,
          prompt: request.prompt,
          packetPath: request.packetPath,
          sourceDir: request.sourceDir,
          actorScratchDir: request.actorScratchDir,
          timeoutMs: request.timeoutMs,
          maxOutputBytes: request.maxOutputBytes,
          includePresidentTools: true,
          candidateStorePath: request.candidateStorePath,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        options,
      );
      return parseStructuredActorOutput(assistantText, {
        maxOutputBytes: request.maxOutputBytes,
        parse: parsePresidentOutputV1,
      });
    },
  };
}

export function defaultDeepReviewMaxOutputBytes(
  config: CreateDeepReviewActorExecutorOptions["config"],
): number {
  return maximumModelOutputBytes(config);
}

export async function createDeepReviewActorScratch(scratchBase: string): Promise<string> {
  const base = await validateControllerScratchBase(scratchBase);
  return createReviewScratchDirectory(base);
}
