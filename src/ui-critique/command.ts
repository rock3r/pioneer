import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliUsageError } from "../diagnostics.js";
import { reviewWorkLogDirectory } from "../review/work-log.js";
import { assertNativeSandboxReady } from "../sandbox/platform-readiness.js";
import { createStableDirectory } from "../stable-directory.js";
import { isThinkingLevel, type ThinkingLevel } from "../thinking-level.js";
import { createPiCritiqueActor } from "./actor.js";
import { parsePreviousCritique } from "./contract.js";
import { runCommand } from "./driver.js";
import { loadEarlierRun } from "./earlier-run.js";
import { PERSONAS, QUICK_PANEL } from "./personas.js";
import type { UiCritiqueResult } from "./report.js";
import { runUiCritique } from "./runner.js";
import type { Material, Situation } from "./session.js";
import { availableTargets, critiqueSource, parseTarget } from "./target.js";

export const UI_CRITIQUE_USAGE = `Usage:
  pioneer ui-critique --target TARGET --model PROVIDER/MODEL [options]
  pioneer ui-critique targets

Targets:
  http://localhost:3000            A website in headless Chrome
  android:PACKAGE[@SERIAL]         An installed app. Name the serial for a physical device.
  ios:BUNDLE_ID[@UDID]             An installed app. Needs AXe.
  macos:BUNDLE_ID                  An installed Mac app. Pioneer opens its own copy.
  macos:/absolute/Name.app         A built Mac app.
  desktop:PID                      A running Compose Desktop app. Needs Spectre.
  desktop:/absolute/launcher       A launcher that Pioneer starts and stops. Needs Spectre.

Name two targets to review a product that spans two devices, such as a Mac and a phone.

Options:
  --model PROVIDER/MODEL           Reviewer model. Repeat it to mix models across the panel.
  --director-model PROVIDER/MODEL  Model that decides. Defaults to the first --model.
  --thinking LEVEL                 Thinking level for every seat.
  --panel full|quick|SEAT,...      Seats: ${PERSONAS.map(({ id }) => id).join(", ")}.
                                   quick is ${QUICK_PANEL.join(", ")}.
  --brief FILE                     What the product is, who it is for, and what is test data.
  --task TEXT                      Something people come to do. Repeatable.
  --avoid TEXT                     Something reviewers must leave alone. Repeatable.
  --situation TEXT                 A state to cover, such as a failed setup. Repeatable. The seats divide them.
  --situation-arg TEXT             Launch argument that opens the situation before it, for a macos target.
  --known-fault TEXT               A fault of this build that reviewers must not blame on the product. Repeatable.
  --project DIR                    Offer PRODUCT.md, DESIGN.md and MOTION.md from this directory.
  --reference FILE                 Offer a text file or image, such as a reference screen. Repeatable.
  --log FILE                       A log that people of this product can see. Reviewers read its end
                                   again when they need it. Repeatable.
  --previous FILE                  result.json of an earlier critique to check for fixes.
  --continue DIR                   Output of an earlier run that did not finish. Its finished reviews
                                   are used again. Give the other options again too.
  --output DIR                     New directory for the result. Defaults to a private one.
  --platform macos|windows|gnome|kde  Conventions for a desktop target.
  --allow-real-input               Let a macos or desktop target take over the pointer and keyboard.
  --app-arg TEXT                   Launch argument for a macos target. Repeatable.
  --dark-arg TEXT                  Launch argument that makes a macos app dark. Repeatable.
  --reset-data                     Clear an Android app's data and permissions before each seat and
                                   situation. Emulators only.
  --reset-command FILE             Program that resets your server or test data. It runs before each seat
                                   and situation, with PIONEER_SITUATION set to the situation's text.
  --max-must-fix N                 Limit on must-fix issues, 1 to 20. Defaults to 7.
  --timeout-minutes N              Limit for each seat, 1 to 60. Defaults to 15.
  --pi-home DIR                    Pi configuration to use.

Exit codes: 0 ship, 1 changes recommended, 2 wrong command, 3 no complete decision.`;

export interface CritiqueArguments {
  readonly targets: readonly string[];
  readonly models: readonly string[];
  readonly directorModel: string;
  readonly thinking?: ThinkingLevel;
  readonly panel: readonly string[];
  readonly brief?: string;
  readonly tasks: readonly string[];
  readonly avoid: readonly string[];
  readonly project?: string;
  readonly references: readonly string[];
  readonly logs: readonly string[];
  readonly resetCommand?: string;
  readonly continue?: string;
  readonly previous?: string;
  readonly output?: string;
  readonly platform?: string;
  readonly allowRealInput: boolean;
  readonly appArguments: readonly string[];
  readonly darkArguments: readonly string[];
  readonly resetData: boolean;
  readonly situations: readonly Omit<Situation, "id">[];
  readonly knownFaults: readonly string[];
  readonly maximumMustFix?: number;
  readonly timeoutMinutes?: number;
  readonly piHome?: string;
}

const VALUE_OPTIONS = new Set([
  "--target",
  "--model",
  "--director-model",
  "--thinking",
  "--panel",
  "--brief",
  "--task",
  "--avoid",
  "--project",
  "--reference",
  "--previous",
  "--log",
  "--reset-command",
  "--continue",
  "--output",
  "--platform",
  "--app-arg",
  "--dark-arg",
  "--situation",
  "--situation-arg",
  "--known-fault",
  "--max-must-fix",
  "--timeout-minutes",
  "--pi-home",
]);
const REPEATABLE = new Set([
  "--target",
  "--model",
  "--task",
  "--avoid",
  "--reference",
  "--log",
  "--app-arg",
  "--dark-arg",
  "--situation",
  "--known-fault",
]);
/** Launch arguments usually start with a dash themselves. */
const LAUNCH_ARGUMENTS = new Set(["--app-arg", "--dark-arg", "--situation-arg"]);
const MAXIMUM_SITUATIONS = 40;

function usage(problem: string): never {
  throw new CliUsageError(`${problem}\n\n${UI_CRITIQUE_USAGE}`);
}

export function parseCritiqueArgs(args: readonly string[]): CritiqueArguments {
  const values = new Map<string, string[]>();
  let allowRealInput = false;
  let resetData = false;
  const situations: { text: string; arguments: string[] }[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index] ?? "";
    if (name === "--allow-real-input") {
      allowRealInput = true;
      continue;
    }
    if (name === "--reset-data") {
      resetData = true;
      continue;
    }
    const value = args[index + 1];
    if (!VALUE_OPTIONS.has(name)) usage(`Unknown option ${name}`);
    const dashed = value?.startsWith("--") === true && !LAUNCH_ARGUMENTS.has(name);
    if (value === undefined || dashed || !value.trim()) {
      usage(`${name} needs a value`);
    }
    if (name === "--situation-arg") {
      const situation = situations.at(-1) ?? usage("--situation-arg must follow a --situation");
      situation.arguments.push(value);
      index += 1;
      continue;
    }
    if (name === "--situation") situations.push({ text: value, arguments: [] });
    const existing = values.get(name) ?? [];
    if (existing.length > 0 && !REPEATABLE.has(name)) usage(`${name} was given twice`);
    values.set(name, [...existing, value]);
    index += 1;
  }
  const one = (name: string): string | undefined => values.get(name)?.[0];
  const many = (name: string): readonly string[] => values.get(name) ?? [];
  const integer = (name: string, maximum: number): number | undefined => {
    const text = one(name);
    if (text === undefined) return undefined;
    const value = Number(text);
    if (!Number.isInteger(value) || value < 1 || value > maximum) {
      usage(`${name} must be a whole number from 1 to ${maximum}`);
    }
    return value;
  };
  const targets = many("--target");
  if (targets.length === 0) usage("--target is required");
  if (targets.length > 2) usage("--target accepts one or two targets");
  if (situations.length > MAXIMUM_SITUATIONS) {
    usage(`--situation can be given ${MAXIMUM_SITUATIONS} times at most`);
  }
  const models = many("--model");
  const firstModel = models[0] ?? usage("--model is required");
  const thinking = one("--thinking");
  if (thinking !== undefined && !isThinkingLevel(thinking))
    usage("--thinking is not a known level");
  const requested = one("--panel") ?? "full";
  const all = PERSONAS.map(({ id }) => id);
  const panel =
    requested === "full" ? all : requested === "quick" ? QUICK_PANEL : requested.split(",");
  if (panel.some((id) => !all.includes(id)) || new Set(panel).size !== panel.length) {
    usage(`--panel accepts full, quick, or each of ${all.join(", ")} at most once`);
  }
  const maximumMustFix = integer("--max-must-fix", 20);
  const timeoutMinutes = integer("--timeout-minutes", 60);
  const optional = {
    brief: one("--brief"),
    project: one("--project"),
    previous: one("--previous"),
    output: one("--output"),
    platform: one("--platform"),
    piHome: one("--pi-home"),
    resetCommand: one("--reset-command"),
    continue: one("--continue"),
  };
  if (optional.resetCommand !== undefined && !path.isAbsolute(optional.resetCommand)) {
    usage("--reset-command needs the absolute path of a program");
  }
  return {
    targets,
    models,
    directorModel: one("--director-model") ?? firstModel,
    panel,
    tasks: many("--task"),
    avoid: many("--avoid"),
    references: many("--reference"),
    logs: many("--log"),
    allowRealInput,
    appArguments: many("--app-arg"),
    darkArguments: many("--dark-arg"),
    resetData,
    situations,
    knownFaults: many("--known-fault"),
    ...(thinking === undefined ? {} : { thinking }),
    ...(maximumMustFix === undefined ? {} : { maximumMustFix }),
    ...(timeoutMinutes === undefined ? {} : { timeoutMinutes }),
    ...(Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ) as Partial<Record<keyof typeof optional, string>>),
  };
}

const PROJECT_DOCUMENTS = ["PRODUCT.md", "DESIGN.md", "MOTION.md"];
const IMAGE_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);
const TEXT_TYPES = new Set([".md", ".txt", ".json"]);
const MAXIMUM_TEXT = 256 * 1024;
const MAXIMUM_IMAGE = 2 * 1024 * 1024;

async function readBounded(file: string, maximum: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  try {
    const details = await handle?.stat();
    if (handle === undefined || details?.isFile() !== true) {
      throw new Error(`[UI_CRITIQUE_MATERIAL_INVALID] ${file} is not a readable file`);
    }
    if (details.size > maximum) {
      throw new Error(`[UI_CRITIQUE_MATERIAL_INVALID] ${file} is larger than ${maximum} bytes`);
    }
    return await handle.readFile();
  } finally {
    await handle?.close();
  }
}

export async function loadMaterials(
  project: string | undefined,
  references: readonly string[],
  logs: readonly string[] = [],
): Promise<ReadonlyMap<string, Material>> {
  const materials = new Map<string, Material>();
  if (project !== undefined) {
    const root = await realpath(project);
    for (const name of PROJECT_DOCUMENTS) {
      const file = await realpath(path.join(root, name)).catch(() => undefined);
      if (file === undefined) continue;
      // A checkout is not trusted to point at the operator's other files.
      if (!file.startsWith(`${root}${path.sep}`)) {
        throw new Error(`[UI_CRITIQUE_MATERIAL_INVALID] ${name} links outside the project`);
      }
      const data = await readBounded(file, MAXIMUM_TEXT);
      materials.set(name, { kind: "text", text: data.toString("utf8") });
    }
  }
  for (const reference of references) {
    const name = path.basename(reference);
    const extension = path.extname(name).toLowerCase();
    const mimeType = IMAGE_TYPES.get(extension);
    if (materials.has(name) || (mimeType === undefined && !TEXT_TYPES.has(extension))) {
      throw new Error(
        `[UI_CRITIQUE_MATERIAL_INVALID] ${name} is a duplicate or not a Markdown, text, JSON, PNG, JPEG or WebP file`,
      );
    }
    const data = await readBounded(
      reference,
      mimeType === undefined ? MAXIMUM_TEXT : MAXIMUM_IMAGE,
    );
    materials.set(
      name,
      mimeType === undefined
        ? { kind: "text", text: data.toString("utf8") }
        : { kind: "image", data, mimeType },
    );
  }
  for (const log of logs) {
    const file = await realpath(log).catch(() => log);
    const name = path.basename(log);
    if (materials.has(name) || !(await lstat(file).catch(() => undefined))?.isFile()) {
      throw new Error(`[UI_CRITIQUE_MATERIAL_INVALID] ${name} is a duplicate or not a file`);
    }
    materials.set(name, { kind: "log", file });
  }
  return materials;
}

/** Names that identify the operator, from the system. Short ones would match ordinary words. */
async function privateNames(): Promise<readonly string[]> {
  const read = async (file: string, ...args: string[]): Promise<string> =>
    process.platform === "darwin"
      ? (await runCommand(file, args).catch(() => Buffer.alloc(0))).toString("utf8").trim()
      : "";
  const host = os.hostname().replace(/\.(local|lan|home)$/, "");
  const names = [
    host,
    os.userInfo().username,
    await read("/usr/sbin/scutil", "--get", "ComputerName"),
    await read("/usr/bin/id", "-F"),
  ];
  return [...new Set(names.filter((name) => name.length >= 5 && name !== "localhost"))];
}

function resetWith(program: string): (situation?: string) => Promise<void> {
  return async (situation) =>
    await new Promise((resolve, reject) => {
      execFile(
        program,
        [],
        {
          env: { ...process.env, PIONEER_SITUATION: situation ?? "" },
          shell: false,
          timeout: 120_000,
        },
        // Its output can hold secrets, and this message reaches a model.
        (error) =>
          error === null
            ? resolve()
            : reject(new Error("[UI_CRITIQUE_RESET_FAILED] The reset command failed")),
      );
    });
}

export function critiqueExitCode(result: Pick<UiCritiqueResult, "status" | "verdict">): number {
  if (result.status !== "complete") return 3;
  return result.verdict === "ship" ? 0 : 1;
}

async function outputDirectory(requested: string | undefined): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const parent =
    requested === undefined
      ? path.join(path.dirname(reviewWorkLogDirectory()), "ui-critiques")
      : path.dirname(path.resolve(requested));
  await createStableDirectory(parent, process.platform, "UI critique output");
  const directory = requested === undefined ? path.join(parent, stamp) : path.resolve(requested);
  if ((await lstat(directory).catch(() => undefined)) !== undefined) {
    throw new Error(`[UI_CRITIQUE_OUTPUT_EXISTS] ${directory} already exists`);
  }
  return directory;
}

export async function runUiCritiqueCli(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`${UI_CRITIQUE_USAGE}\n`);
    return 0;
  }
  if (args.length === 1 && args[0] === "targets") {
    process.stdout.write(`${JSON.stringify(await availableTargets(), null, 2)}\n`);
    return 0;
  }
  const options = parseCritiqueArgs(args);
  const targets = options.targets.map(parseTarget);
  if (process.platform === "win32") {
    throw new Error("[UI_CRITIQUE_PLATFORM_UNSUPPORTED] UI critique needs macOS or Linux");
  }
  const brief =
    options.brief === undefined
      ? undefined
      : (await readBounded(options.brief, 64 * 1024)).toString("utf8");
  const previous =
    options.previous === undefined
      ? undefined
      : parsePreviousCritique(
          JSON.parse((await readBounded(options.previous, 8 * 1024 * 1024)).toString("utf8")),
        );
  const materials = await loadMaterials(options.project, options.references, options.logs);
  const earlier =
    options.continue === undefined
      ? undefined
      : await loadEarlierRun(path.resolve(options.continue));
  await assertNativeSandboxReady();
  const source = await critiqueSource(
    targets,
    {
      allowRealInput: options.allowRealInput,
      appArguments: options.appArguments,
      darkArguments: options.darkArguments,
      resetData: options.resetData,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    },
    options.situations.some((situation) => situation.arguments.length > 0),
  );
  const outputDir = await outputDirectory(options.output);
  process.stderr.write(`[PIONEER_UI_CRITIQUE] ${outputDir}\n`);

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  // These stay in place until the app and device are released, so a second Ctrl-C cannot skip that.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, stop);
  try {
    const result = await runUiCritique({
      source,
      actor: createPiCritiqueActor({
        ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
        ...(options.piHome === undefined ? {} : { piHomeSource: path.resolve(options.piHome) }),
      }),
      outputDir,
      models: options.models,
      directorModel: options.directorModel,
      panel: options.panel,
      tasks: options.tasks,
      avoid: options.avoid,
      situations: options.situations,
      knownFaults: options.knownFaults,
      materials,
      signal: controller.signal,
      onProgress: (message) => process.stderr.write(`${message}\n`),
      ...(brief === undefined ? {} : { brief }),
      ...(previous === undefined ? {} : { previous }),
      ...(earlier === undefined ? {} : { earlier }),
      ...(options.resetCommand === undefined ? {} : { reset: resetWith(options.resetCommand) }),
      privateNames: await privateNames(),
      ...(options.maximumMustFix === undefined ? {} : { maximumMustFix: options.maximumMustFix }),
      ...(options.timeoutMinutes === undefined
        ? {}
        : { timeoutMs: options.timeoutMinutes * 60_000 }),
    });
    const count = (priority: string): number =>
      result.issues.filter((issue) => issue.priority === priority).length;
    process.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: result.schemaVersion,
          status: result.status,
          verdict: result.verdict,
          mustFix: count("must-fix"),
          shouldFix: count("should-fix"),
          polish: count("polish"),
          notReviewed: {
            screens: result.unreached.map(({ name }) => name),
            situations: result.coverage
              .filter(({ status }) => status !== "covered")
              .map(({ id, status }) => `${id} ${status}`),
            earlierIssues: result.recheck
              .filter(({ status }) => status === "untested")
              .map(({ issueId }) => issueId),
          },
          report: path.join(outputDir, "report.md"),
          result: path.join(outputDir, "result.json"),
        },
        null,
        2,
      )}\n`,
    );
    return critiqueExitCode(result);
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}
