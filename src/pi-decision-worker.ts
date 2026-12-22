import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installAuthBrokerClient } from "./pi-auth-client.js";
import { closeDecisionRuntime } from "./pi-decision-close.js";

// Runs in the native sandbox with no session, tools, extensions or reviewed source. It asks the
// installed Pi for its decision-model catalog or answers fixed questions about the evidence in the
// controller's read-only request file. Each stdout line is one JSON record.
type DecisionModel = { provider: string; id: string };
type ClassifyOptions = {
  timeoutMs: number;
  maxRetries: number;
  onResponse(response: { status: number }): void;
};
type Runtime = {
  getError(): string | undefined;
  getModelsOfType?(type: "classifier"): readonly DecisionModel[];
  getAvailableOfType?(type: "classifier"): Promise<readonly DecisionModel[]>;
  classify?(
    model: DecisionModel,
    context: { state: unknown; questions: unknown },
    options: ClassifyOptions,
  ): Promise<{ stopReason: string; answers: unknown }>;
  dispose?(): Promise<void>;
};
type Request =
  | { mode: "catalog" }
  | {
      mode: "classify";
      model: DecisionModel;
      questions: unknown;
      states: readonly unknown[];
      concurrency: number;
      timeoutMs: number;
    };

const [root, requestFile] = process.argv.slice(2);
if (root === undefined || requestFile === undefined)
  throw new Error("Invalid decision worker request");
// Stdout carries only protocol records.
console.log = console.error;
const emit = async (record: unknown): Promise<void> =>
  await new Promise((resolve, reject) =>
    process.stdout.write(`${JSON.stringify(record)}\n`, (error) =>
      error ? reject(error) : resolve(),
    ),
  );

async function loadRuntime(piRoot: string): Promise<Runtime | undefined> {
  const file = path.join(piRoot, "dist/core/model-runtime.js");
  try {
    await access(file);
  } catch {
    return undefined;
  }
  await installAuthBrokerClient(piRoot);
  const { configureHttpDispatcher } = (await import(
    pathToFileURL(path.join(piRoot, "dist/core/http-dispatcher.js")).href
  )) as { configureHttpDispatcher(): void };
  configureHttpDispatcher();
  const { ModelRuntime } = (await import(pathToFileURL(file).href)) as {
    ModelRuntime: { create(): Promise<Runtime> };
  };
  return await ModelRuntime.create();
}

async function run(request: Request, runtime: Runtime | undefined): Promise<void> {
  if (
    runtime?.getModelsOfType === undefined ||
    runtime.getAvailableOfType === undefined ||
    runtime.classify === undefined
  ) {
    await emit({ type: "unsupported" });
    return;
  }
  const models = runtime.getModelsOfType("classifier");
  if (request.mode === "catalog") {
    if (/models\.json/.test(runtime.getError() ?? "")) {
      await emit({ type: "invalid-config" });
      return;
    }
    const available = new Set(
      (await runtime.getAvailableOfType("classifier")).map((model) =>
        JSON.stringify([model.provider, model.id]),
      ),
    );
    await emit({
      type: "catalog",
      models: models.map(({ provider, id }) => ({
        provider,
        id,
        available: available.has(JSON.stringify([provider, id])),
      })),
    });
    return;
  }
  const { model: selected, questions, states, concurrency, timeoutMs } = request;
  const model = models.find(
    ({ provider, id }) => provider === selected.provider && id === selected.id,
  );
  if (model === undefined) throw new Error("Decision model disappeared");
  let next = 0;
  const classifyStates = async (): Promise<void> => {
    while (next < states.length) {
      const index = next;
      next += 1;
      let status: number | undefined;
      const result = await runtime.classify?.(
        model,
        { state: states[index], questions },
        {
          timeoutMs,
          maxRetries: 1,
          onResponse: (response) => {
            status = response.status;
          },
        },
      );
      // Provider error text can contain credentials or evidence. Report only the HTTP status.
      await emit(
        result?.stopReason === "stop"
          ? { type: "answers", index, answers: result.answers }
          : { type: "failure", index, ...(status === undefined ? {} : { status }) },
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, states.length) }, () => classifyStates()),
  );
}

let runtime: Runtime | undefined;
try {
  const request = JSON.parse(await readFile(requestFile, "utf8")) as Request;
  runtime = await loadRuntime(root);
  await run(request, runtime);
} catch {
  process.stderr.write("[PI_DECISION_WORKER_FAILED] Pi decision worker failed.\n");
  process.exitCode = 1;
} finally {
  // Pi 1.11.0+ ModelRuntime.dispose() waits for credential writes, then idle connections must not
  // keep the sandbox open. Older Pi versions have no dispose(); skip it.
  await closeDecisionRuntime(runtime).catch(() => undefined);
  process.exit(process.exitCode ?? 0);
}
