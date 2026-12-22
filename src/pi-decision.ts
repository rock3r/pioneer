import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NetworkTier } from "./eval-run/egress-policy.js";
import { piPackageReadRoot, resolvePiCommand } from "./pi-command.js";
import {
  cleanupReviewRuntime,
  type PreparedReviewRuntime,
  prepareReviewRuntime,
  runPreparedPiCommand,
} from "./pi-extension-discovery.js";
import { installedPiRoot } from "./pi-extension-runtime.js";
import { defaultPiAgentDir } from "./pi-home.js";
import { reviewRuntimeEnvironment } from "./pi-readiness.js";
import { validatePiVersion } from "./pi-version-policy.js";

const CATALOG_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Covers both attempts and the longest retry delay of one request. */
const REQUEST_BUDGET_MS = 30_000;
const STARTUP_BUDGET_MS = 20_000;
const CONCURRENCY = 4;

/** Compiled worker modules staged in the run's private read-only directory. */
export const DECISION_WORKER_FILES: readonly (readonly [string, string])[] = [
  ["pi-decision-worker.js", "decision-worker.mjs"],
  ["pi-decision-close.js", "pi-decision-close.js"],
  ["pi-auth-client.js", "pi-auth-client.js"],
  ["pi-provider-id.js", "pi-provider-id.js"],
];

export interface PiDecisionModel {
  readonly provider: string;
  readonly id: string;
  /** Pi has usable credentials for this model. */
  readonly available: boolean;
}

export interface PiDecisionQuestion {
  readonly type: "bool";
  readonly instructions: string;
  readonly criteria: { readonly true: string; readonly false: string };
}

export type PiDecisionOutcome =
  | { readonly probabilities: Readonly<Record<string, number>> }
  | { readonly status?: number };

export interface PiDecisionRuntime {
  readonly version: string;
  readonly models: readonly PiDecisionModel[];
  /** Returns one outcome per state, in order. */
  classify(
    model: PiDecisionModel,
    states: readonly unknown[],
    questions: Readonly<Record<string, PiDecisionQuestion>>,
  ): Promise<readonly PiDecisionOutcome[]>;
  close(): Promise<void>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Catalog names reach the terminal, so control characters and line separators are invalid. */
function printableName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}

function invalidOutput(): Error {
  return new Error("[PI_DECISION_WORKER_INVALID] Pi's decision worker returned invalid output");
}

function parseRecords(stdout: string): Record<string, unknown>[] {
  return stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      let value: Record<string, unknown> | undefined;
      try {
        value = record(JSON.parse(line));
      } catch {
        throw invalidOutput();
      }
      if (value === undefined) throw invalidOutput();
      return value;
    });
}

/** Returns undefined when the installed Pi has no decision-model API. */
export function parseDecisionCatalog(stdout: string): readonly PiDecisionModel[] | undefined {
  const [result, ...extra] = parseRecords(stdout);
  if (result === undefined || extra.length > 0) throw invalidOutput();
  if (result.type === "unsupported") return undefined;
  if (result.type === "invalid-config")
    throw new Error(
      "[PI_MODELS_CONFIG_INVALID] Pi could not load models.json. Fix the file and retry.",
    );
  if (result.type !== "catalog" || !Array.isArray(result.models)) throw invalidOutput();
  return result.models.map((entry: unknown) => {
    const model = record(entry);
    if (
      !printableName(model?.provider) ||
      !printableName(model?.id) ||
      typeof model.available !== "boolean"
    )
      throw invalidOutput();
    return { provider: model.provider, id: model.id, available: model.available };
  });
}

export function parseDecisionOutcomes(
  stdout: string,
  count: number,
  questions: readonly string[],
): readonly PiDecisionOutcome[] {
  const outcomes = new Map<number, PiDecisionOutcome>();
  for (const result of parseRecords(stdout)) {
    const { index } = result;
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= count ||
      outcomes.has(index)
    )
      throw invalidOutput();
    if (result.type === "failure") {
      const { status } = result;
      const valid =
        typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
      outcomes.set(index, valid ? { status } : {});
      continue;
    }
    const answers = record(result.answers);
    if (result.type !== "answers" || answers === undefined) throw invalidOutput();
    const probabilities: Record<string, number> = {};
    for (const question of questions) {
      const answer = record(answers[question]);
      const probability = answer?.probability;
      if (
        answer?.type !== "bool" ||
        typeof probability !== "number" ||
        !Number.isFinite(probability) ||
        probability < 0 ||
        probability > 1
      )
        throw invalidOutput();
      probabilities[question] = probability;
    }
    outcomes.set(index, { probabilities });
  }
  return Array.from({ length: count }, (_, index) => {
    const outcome = outcomes.get(index);
    if (outcome === undefined) throw invalidOutput();
    return outcome;
  });
}

/**
 * Prepares one private, extension-free Pi runtime whose sandboxed worker calls Pi's native
 * decision-model API. Returns undefined when the installed Pi has no such API.
 */
export async function openPiDecisionRuntime(options: {
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly requestedModel?: string;
  readonly network: NetworkTier;
  readonly signal?: AbortSignal;
}): Promise<PiDecisionRuntime | undefined> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new Error(
      "[PI_DECISION_UNSUPPORTED_PLATFORM] Pi decision models require a native macOS or Linux sandbox",
    );
  const source = options.environment ?? process.env;
  const environment = reviewRuntimeEnvironment(source);
  const launcher = await resolvePiCommand("pi", environment);
  let root: string;
  try {
    root = await installedPiRoot(launcher, environment);
  } catch {
    // Only the official Node package exposes the model runtime.
    return undefined;
  }
  const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
    version?: unknown;
  };
  if (typeof version !== "string") return undefined;
  const { error } = validatePiVersion(version);
  if (error !== undefined) throw new Error(error);
  const prepared = await prepareReviewRuntime(
    launcher,
    source.PI_CODING_AGENT_DIR ?? defaultPiAgentDir(source),
    environment,
    "/tmp",
    undefined,
    false,
    options.network,
    signal,
    [],
    undefined,
    options.requestedModel,
    false,
    "classification",
  );
  try {
    const directory = path.join(prepared.extensionRoot, "decision");
    await mkdir(directory, { mode: 0o700 });
    for (const [file, target] of DECISION_WORKER_FILES)
      await copyFile(
        fileURLToPath(new URL(`./${file}`, import.meta.url)),
        path.join(directory, target),
      );
    await writeFile(path.join(directory, "package.json"), '{"type":"module"}', { mode: 0o600 });
    const runtime: PreparedReviewRuntime = {
      ...prepared,
      extensions: {
        ...prepared.extensions,
        runtimeRoot: root,
        runtimeReadRoot: await piPackageReadRoot(root),
      },
    };
    let requests = 0;
    const run = async (request: unknown, timeoutMs: number): Promise<string> => {
      requests += 1;
      // The evidence travels in a private file, so it never appears in process arguments.
      const file = path.join(directory, `request-${requests}.json`);
      await writeFile(file, JSON.stringify(request), { flag: "wx", mode: 0o600 });
      const result = await runPreparedPiCommand(
        runtime,
        [process.execPath, path.join(directory, "decision-worker.mjs"), root, file],
        timeoutMs,
        signal,
      );
      signal?.throwIfAborted();
      if (result.stderr.includes("[EVAL_TIMEOUT]"))
        throw new Error("[PI_DECISION_WORKER_TIMEOUT] Pi's decision worker timed out");
      if (result.exitCode !== 0)
        throw new Error("[PI_DECISION_WORKER_FAILED] Pi's decision worker failed");
      return result.stdout;
    };
    const models = parseDecisionCatalog(await run({ mode: "catalog" }, CATALOG_TIMEOUT_MS));
    if (models === undefined) {
      await cleanupReviewRuntime(prepared);
      return undefined;
    }
    return {
      version,
      models,
      classify: async (model, states, questions) => {
        prepared.providerNetwork?.bind(`${model.provider}/${model.id}`);
        const stdout = await run(
          {
            mode: "classify",
            model: { provider: model.provider, id: model.id },
            questions,
            states,
            concurrency: CONCURRENCY,
            timeoutMs: REQUEST_TIMEOUT_MS,
          },
          STARTUP_BUDGET_MS + Math.ceil(states.length / CONCURRENCY) * REQUEST_BUDGET_MS,
        );
        return parseDecisionOutcomes(stdout, states.length, Object.keys(questions));
      },
      close: async () => await cleanupReviewRuntime(prepared),
    };
  } catch (error) {
    await cleanupReviewRuntime(prepared).catch(() => undefined);
    throw error;
  }
}
