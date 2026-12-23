import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { launchSandboxedToolActor } from "../deep-review/actor-executor.js";
import { MAX_RPC_OUTPUT_BYTES } from "../review/rpc-limits.js";
import { createReviewScratchDirectory } from "../review/runner.js";
import type { ThinkingLevel } from "../thinking-level.js";
import { startToolGateway } from "./gateway.js";
import type { CritiqueActor } from "./runner.js";
import { critiqueTools } from "./tools.js";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..", "..");

/** The extension entry first, then every file its module loader reads. */
export function deviceExtensionFiles(packageRoot = PACKAGE_ROOT): readonly [string, ...string[]] {
  const dist = path.join(packageRoot, "dist");
  return [
    path.join(dist, "ui-critique", "device-extension.js"),
    path.join(dist, "ui-critique", "tools.js"),
    path.join(dist, "ui-critique", "contract.js"),
    path.join(dist, "ui-critique", "driver.js"),
    path.join(dist, "deep-review", "validate.js"),
    path.join(packageRoot, "package.json"),
  ];
}

export interface PiCritiqueActorOptions {
  readonly thinking?: ThinkingLevel;
  readonly piHomeSource?: string;
}

/** Runs each seat as a sandboxed Pi actor whose only capability is the tool gateway. */
export function createPiCritiqueActor(options: PiCritiqueActorOptions = {}): CritiqueActor {
  return async (request) => {
    if (process.platform === "win32") {
      throw new Error("[UI_CRITIQUE_PLATFORM_UNSUPPORTED] UI critique needs macOS or Linux");
    }
    const { seat } = request;
    const root = await createReviewScratchDirectory("/tmp");
    const gateway = await startToolGateway(request.call);
    try {
      const actorScratchDir = path.join(root, "actor");
      // Reviewers judge the product, not its code, so their working directory is empty.
      const sourceDir = path.join(root, "source");
      await mkdir(actorScratchDir, { mode: 0o700 });
      await mkdir(sourceDir, { mode: 0o700 });
      const files = deviceExtensionFiles();
      await launchSandboxedToolActor(
        {
          member: {
            id: seat.id,
            model: seat.model,
            ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
          },
          prompt: request.prompt,
          sourceDir,
          actorScratchDir,
          timeoutMs: request.timeoutMs,
          extension: { path: files[0], readPaths: files },
          tools: critiqueTools(seat.role).map(({ name }) => name),
          environment: (base, home) => ({
            ...base,
            PI_CODING_AGENT_DIR: home.piHomeDir,
            HOME: home.homeDir,
            TMPDIR: home.tmpDir,
            PI_OFFLINE: "1",
            PI_TELEMETRY: "0",
            PIONEER_UI_CRITIQUE_PORT: String(gateway.port),
            PIONEER_UI_CRITIQUE_TOKEN: gateway.token,
            PIONEER_UI_CRITIQUE_ROLE: seat.role,
          }),
          loopbackPort: gateway.port,
          maxRpcOutputBytes: MAX_RPC_OUTPUT_BYTES,
          workLog: {
            path: "",
            runId: seat.id,
            // Tool calls are already logged by the controller; keep only the transport outcome.
            record: (type, details = {}) => {
              if (/^pi_(rpc_|timeout|termination|process_exit)/.test(type)) {
                request.record(type, details);
              }
            },
            close: () => {},
          },
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
        options.piHomeSource === undefined ? {} : { piHomeSource: options.piHomeSource },
      );
      if (gateway.blindModel()) throw new Error("blind");
    } catch (error) {
      if (!gateway.blindModel()) throw error;
      throw new Error(
        `[UI_CRITIQUE_MODEL_BLIND] ${seat.model} cannot see images. Choose a model with image input.`,
      );
    } finally {
      await gateway.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}
