import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runWithBoundedConcurrency } from "../deep-review/council.js";
import { openDeepReviewWorkLog } from "../deep-review/work-log.js";
import {
  AREAS,
  type Direction,
  type PersonaReview,
  type PreviousIssue,
  parseDirection,
  parseReview,
  RESULT_SCHEMA_VERSION,
  type Scores,
} from "./contract.js";
import { pause, type UiDriver, type UiDriverSource } from "./driver.js";
import {
  adoptEvidence,
  type EarlierRun,
  type FinishedSeat,
  runFingerprint,
  saveProgress,
} from "./earlier-run.js";
import { guidelineIds, platformGuide } from "./guidelines.js";
import { PERSONAS, type Persona } from "./personas.js";
import {
  buildDirectorPrompt,
  buildReviewerPrompt,
  type Candidate,
  type PromptContext,
} from "./prompts.js";
import { renderReport, type SeatOutcome, type SeatUsage, type UiCritiqueResult } from "./report.js";
import {
  CritiqueSession,
  type Evidence,
  type Material,
  type Situation,
  type ToolResult,
} from "./session.js";
import type { CritiqueRole } from "./tools.js";

export interface CritiqueSeat {
  readonly id: string;
  readonly role: CritiqueRole;
  readonly model: string;
}

/** Runs one model with the critique tools until it ends its turn. */
export type CritiqueActor = (request: {
  readonly seat: CritiqueSeat;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly call: (tool: string, args: Record<string, unknown>) => Promise<ToolResult>;
  readonly record: (type: string, details: Readonly<Record<string, unknown>>) => void;
  readonly signal?: AbortSignal;
}) => Promise<void>;

export interface UiCritiqueRequest {
  readonly source: UiDriverSource;
  readonly actor: CritiqueActor;
  /** Created by this run. It must not exist. */
  readonly outputDir: string;
  /** Assigned to the seats in turn. */
  readonly models: readonly string[];
  readonly directorModel: string;
  readonly panel: readonly string[];
  readonly brief?: string;
  readonly tasks: readonly string[];
  /** Actions and areas the reviewers must leave alone. */
  readonly avoid: readonly string[];
  readonly knownFaults?: readonly string[];
  /** States of the app to cover. The seats divide them. */
  readonly situations?: readonly Omit<Situation, "id">[];
  readonly materials: ReadonlyMap<string, Material>;
  readonly previous?: readonly PreviousIssue[];
  /** Finished reviews of an interrupted run with the same panel, target and situations. */
  readonly earlier?: EarlierRun;
  /** Resets what lies behind the app before each fresh start, such as a server. */
  readonly reset?: (situation?: string) => Promise<void>;
  /** Names of this computer and its user. A capture that shows one causes a warning. */
  readonly privateNames?: readonly string[];
  readonly maximumMustFix?: number;
  readonly timeoutMs?: number;
  readonly settleMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MUST_FIX = 7;
const PARALLEL_SEATS = 3;
const PROGRESS_MS = 60_000;

interface SeatResult {
  readonly value?: PersonaReview;
  readonly captures: number;
  readonly elapsedMs?: number;
  readonly usage?: SeatUsage;
  readonly error?: string;
}

function spending({
  captures,
  elapsedMs,
  usage,
}: Pick<SeatResult, "captures" | "elapsedMs" | "usage">): Pick<
  SeatOutcome,
  "captures" | "elapsedMs" | "usage"
> {
  return {
    captures,
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
    ...(usage === undefined ? {} : { usage }),
  };
}

const NO_SCORES = Object.fromEntries(AREAS.map((area) => [area, null])) as unknown as Scores;

function cancelled(): Error {
  return new Error("[UI_CRITIQUE_CANCELLED] The critique was stopped");
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 600);
}

/** Closes a driver, trying again when a device setting could not be restored. */
async function closeDriver(driver: UiDriver): Promise<string | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await driver.close();
      return undefined;
    } catch (failure) {
      const text = errorText(failure);
      if (attempt === 3 || !text.includes("UI_CRITIQUE_RESTORE_FAILED")) return text;
      await pause(2000);
    }
  }
}

/** One slow start on a busy computer must not cost a whole seat. */
async function openTarget(
  source: UiDriverSource,
  reset: (() => Promise<void>) | undefined,
  retried: (error: string) => void,
): Promise<UiDriver> {
  for (let attempt = 1; ; attempt += 1) {
    let driver: UiDriver | undefined;
    try {
      driver = await source.open();
      await reset?.();
      await driver.launch({ fresh: true });
      return driver;
    } catch (failure) {
      const text = errorText(failure);
      const unrestored = driver === undefined ? undefined : await closeDriver(driver);
      if (unrestored?.includes("UI_CRITIQUE_RESTORE_FAILED")) throw new Error(unrestored);
      if (attempt === 2) throw failure;
      retried(text);
      await pause(2000);
    }
  }
}

function readUsage(details: Readonly<Record<string, unknown>>): SeatUsage | undefined {
  const usage = details.usage;
  return typeof usage === "object" && usage !== null ? (usage as SeatUsage) : undefined;
}

/** Gives each situation to one seat. A first-time user would not go looking for failures. */
function divideSituations(
  personas: readonly Persona[],
  situations: readonly Situation[],
): ReadonlyMap<string, readonly Situation[]> {
  const explorers = personas.filter(({ id }) => id !== "newcomer");
  const seats = explorers.length > 0 ? explorers : personas;
  return new Map(
    seats.map((persona, seat) => [
      persona.id,
      situations.filter((_, index) => index % seats.length === seat),
    ]),
  );
}

export async function runUiCritique(request: UiCritiqueRequest): Promise<UiCritiqueResult> {
  const personas = request.panel.map((id) => {
    const persona = PERSONAS.find((entry) => entry.id === id);
    if (persona === undefined) throw new Error(`[UI_CRITIQUE_PANEL_INVALID] Unknown seat ${id}`);
    return persona;
  });
  if (personas.length === 0 || new Set(personas).size !== personas.length) {
    throw new Error("[UI_CRITIQUE_PANEL_INVALID] Choose each panel seat once");
  }
  if (request.models.length === 0) throw new Error("[UI_CRITIQUE_MODEL_MISSING] Name a model");

  const { earlier } = request;
  const fingerprint = runFingerprint({
    target: request.source.identity ?? "",
    panel: request.panel,
    situations: request.situations ?? [],
  });
  if (earlier !== undefined && earlier.fingerprint !== fingerprint) {
    throw new Error(
      "[UI_CRITIQUE_CONTINUE_MISMATCH] Use the same targets, launch arguments, panel and situations as the earlier run",
    );
  }

  const runId = randomBytes(3).toString("hex");
  const evidenceDir = path.join(request.outputDir, "evidence");
  await mkdir(request.outputDir, { mode: 0o700 });
  await mkdir(evidenceDir, { mode: 0o700 });
  const workLog = await openDeepReviewWorkLog(path.join(request.outputDir, "work-log.jsonl"));
  const evidence = new Map<string, Evidence>();
  const revealing: string[] = [...(earlier?.revealing ?? [])];
  const warnings: string[] = [];
  const previous = request.previous ?? [];
  const situations: readonly Situation[] = (request.situations ?? []).map((situation, index) => ({
    ...situation,
    id: `s${index + 1}`,
  }));
  const assignments = divideSituations(personas, situations);
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  /** Set once a device keeps settings that would distort every later seat. */
  let unrestored: string | undefined;
  let warnedPrivate = false;
  let description = "";
  let platforms: readonly UiDriver["platform"][] = ["web"];

  const finishedSeats = new Map<string, FinishedSeat>(earlier?.reviews);
  let saving: Promise<void> = Promise.resolve();
  /** Saves finished reviews at once, so stopping the run does not lose them. */
  const checkpoint = async (): Promise<void> => {
    saving = saving.then(
      async () =>
        await saveProgress(request.outputDir, {
          fingerprint,
          reviews: finishedSeats,
          evidence: [...evidence.values()],
          revealing,
        }),
    );
    await saving;
  };

  const runSeat = async <T>(
    seat: CritiqueSeat,
    buildPrompt: (context: PromptContext) => string,
    parse: (
      value: Record<string, unknown>,
      known: ReadonlySet<string>,
      guidelines: ReadonlySet<string>,
    ) => T,
  ): Promise<{
    readonly value?: T;
    readonly captures: number;
    readonly elapsedMs: number;
    readonly usage?: SeatUsage;
    readonly error?: string;
  }> => {
    const started = Date.now();
    let reported = started;
    let calls = 0;
    let usage: SeatUsage | undefined;
    if (request.signal?.aborted) throw cancelled();
    request.onProgress?.(`${seat.id} started with ${seat.model}`);
    workLog.record("seat_started", { seat: seat.id, model: seat.model });
    let accepted: { readonly value: T } | undefined;
    let session: CritiqueSession | undefined;
    let error: string | undefined;
    let driver: UiDriver | undefined;
    try {
      if (unrestored !== undefined) {
        throw new Error(`The device could not be restored after an earlier seat: ${unrestored}`);
      }
      driver = await openTarget(request.source, request.reset, (failure) => {
        workLog.record("target_retried", { seat: seat.id, error: failure });
        request.onProgress?.(`${seat.id}: the target did not start, trying again`);
      });
      platforms = [
        ...new Set(driver.devices?.map(({ platform }) => platform) ?? [driver.platform]),
      ];
      description = driver.description;
      const guidelines = guidelineIds(platforms);
      const current = new CritiqueSession({
        driver,
        id: seat.id,
        evidenceDir,
        materials: request.materials,
        targetSize: (platform) => platformGuide(platform).targetSize,
        situations,
        ...(request.reset === undefined ? {} : { reset: request.reset }),
        privateNames: request.privateNames ?? [],
        minimumCaptures: 3,
        exploreMs: timeoutMs * 0.7,
        ...(request.settleMs === undefined ? {} : { settleMs: request.settleMs }),
        ...(seat.role === "director" ? { sharedEvidence: new Map(evidence) } : {}),
        submit: (value, known) => {
          accepted = { value: parse(value, known, guidelines) };
        },
        onStep: (step) => {
          workLog.record("tool_call", { seat: seat.id, ...step });
          calls += 1;
          if (Date.now() - reported < PROGRESS_MS) return;
          reported = Date.now();
          const minutes = Math.round((reported - started) / 60_000);
          request.onProgress?.(`${seat.id}: ${calls} calls in ${minutes} min`);
        },
      });
      session = current;
      await request.actor({
        seat,
        prompt: buildPrompt({
          driver,
          ...(request.brief === undefined ? {} : { brief: request.brief }),
          tasks: request.tasks,
          avoid: request.avoid,
          knownFaults: request.knownFaults ?? [],
          situations,
          materials: [...request.materials].flatMap(([name, { kind }]) =>
            kind === "log" ? [] : [name],
          ),
          logs: [...request.materials].flatMap(([name, { kind }]) =>
            kind === "log" ? [name] : [],
          ),
        }),
        timeoutMs,
        call: async (tool, args) => await current.call(tool, args),
        record: (type, details) => {
          usage = readUsage(details) ?? usage;
          workLog.record(type, { seat: seat.id, ...details });
        },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      if (accepted === undefined) error = "The model ended its turn without submitting";
    } catch (failure) {
      error = errorText(failure);
      // The submission was already validated, so a later failure does not invalidate it unless the
      // sandbox itself is in doubt.
      if (accepted !== undefined && !/CONTAINMENT|INTEGRITY/.test(error)) {
        warnings.push(`${seat.id} submitted, then ended abnormally: ${error}`);
        error = undefined;
      }
    } finally {
      const failure = driver === undefined ? undefined : await closeDriver(driver);
      if (failure !== undefined) warnings.push(failure);
      if (failure?.includes("UI_CRITIQUE_RESTORE_FAILED")) unrestored = failure;
    }
    for (const [id, entry] of session?.evidence ?? []) evidence.set(id, entry);
    revealing.push(...(session?.revealing ?? []));
    if (revealing.length > 0 && !warnedPrivate) {
      warnedPrivate = true;
      request.onProgress?.("A capture shows the name of this computer or its user");
    }
    if (request.signal?.aborted) throw cancelled();
    workLog.record("seat_finished", {
      seat: seat.id,
      ok: error === undefined,
      captures: session?.evidence.size ?? 0,
      ...(error === undefined ? {} : { error }),
    });
    request.onProgress?.(
      error === undefined ? `${seat.id} finished` : `${seat.id} failed: ${error}`,
    );
    return {
      captures: session?.evidence.size ?? 0,
      elapsedMs: Date.now() - started,
      ...(usage === undefined ? {} : { usage }),
      ...(error === undefined && accepted !== undefined ? { value: accepted.value } : {}),
      ...(error === undefined ? {} : { error }),
    };
  };

  try {
    if (earlier !== undefined) {
      for (const entry of await adoptEvidence(earlier, evidenceDir)) evidence.set(entry.id, entry);
      await checkpoint();
    }
    const settled = await runWithBoundedConcurrency<{
      persona: Persona;
      model: string;
      outcome: SeatResult;
    }>(
      personas.map((persona, index) => async () => {
        const finished = earlier?.reviews.get(persona.id);
        if (finished !== undefined) {
          request.onProgress?.(`${persona.id} was finished in the earlier run`);
          return {
            persona,
            model: finished.model,
            outcome: { value: finished.review, captures: finished.captures },
          };
        }
        const model = request.models[index % request.models.length] ?? "";
        const assigned = assignments.get(persona.id) ?? [];
        const outcome = await runSeat(
          { id: persona.id, role: "reviewer", model },
          (context) => buildReviewerPrompt(persona, context, assigned),
          (value, known, guidelines) =>
            parseReview(value, known, guidelines, new Set(assigned.map(({ id }) => id))),
        );
        if (outcome.value !== undefined) {
          const { value: review, captures } = outcome;
          finishedSeats.set(persona.id, { model, captures, review });
          await checkpoint();
        }
        return { persona, model, outcome };
      }),
      // Seats would reset the same server under each other.
      {
        maximumParallel:
          request.source.concurrent && request.reset === undefined ? PARALLEL_SEATS : 1,
      },
    );
    const reviews: { persona: Persona; review: PersonaReview }[] = [];
    const seats: SeatOutcome[] = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      const { persona, model, outcome } = result.value;
      const base = { id: persona.id, name: persona.name, model, ...spending(outcome) };
      if (outcome.value === undefined) {
        return { ...base, status: "failed", error: outcome.error ?? "failed" };
      }
      reviews.push({ persona, review: outcome.value });
      const { findings: _findings, ...review } = outcome.value;
      return { ...base, status: "complete", review };
    });
    const candidates: Candidate[] = reviews.flatMap(({ persona, review }) =>
      review.findings.map((finding, index) => ({ id: `${persona.id}-f${index + 1}`, ...finding })),
    );

    const seatCoverage = reviews.flatMap(({ persona, review }) =>
      review.coverage.map((entry) => ({ ...entry, seat: persona.id })),
    );
    const uncovered = situations.filter(
      ({ id }) => !seatCoverage.some((entry) => entry.id === id && entry.status === "covered"),
    );

    let direction: Direction | undefined;
    const maximumMustFix = request.maximumMustFix ?? DEFAULT_MUST_FIX;
    const director = { id: "director", name: "Design director", model: request.directorModel };
    // A decision that rests on a minority of the panel would look more settled than it is.
    if (reviews.length * 2 >= personas.length && reviews.length > 0) {
      const outcome = await runSeat(
        { id: director.id, role: "director", model: director.model },
        (context) =>
          buildDirectorPrompt(context, reviews, candidates, previous, maximumMustFix, uncovered),
        (value, evidenceIds, guidelines) =>
          parseDirection(value, {
            candidateIds: new Set(candidates.map(({ id }) => id)),
            evidenceIds,
            guidelineIds: guidelines,
            previousIssueIds: new Set(previous.map(({ id }) => id)),
            situationIds: new Set(uncovered.map(({ id }) => id)),
            maximumMustFix,
          }),
      );
      direction = outcome.value;
      seats.push({
        ...director,
        ...spending(outcome),
        ...(outcome.error === undefined
          ? { status: "complete" }
          : { status: "failed", error: outcome.error }),
      });
    } else {
      seats.push({
        ...director,
        captures: 0,
        status: "failed",
        error: "Too few reviewers finished to support a decision",
      });
    }

    if (revealing.length > 0) {
      const shown = revealing.slice(0, 5).join(", ");
      const more = revealing.length > 5 ? ` and ${revealing.length - 5} more` : "";
      warnings.push(
        `Private names: ${shown}${more} show the name of this computer or its user. Model providers received these pictures. Check them before you share the report.`,
      );
    }
    const result: UiCritiqueResult = {
      schemaVersion: RESULT_SCHEMA_VERSION,
      runId,
      createdAt: new Date().toISOString(),
      status:
        direction === undefined
          ? "incomplete"
          : seats.every((seat) => seat.status === "complete")
            ? "complete"
            : "partial",
      platform: platforms[0] ?? "web",
      ...(platforms.length > 1 ? { platforms } : {}),
      target: description,
      verdict: direction?.verdict ?? null,
      thesis: direction?.thesis ?? "",
      scores: direction?.scores ?? NO_SCORES,
      screens: direction?.screens ?? [],
      coverage: situations.map(({ id, text }) => {
        const decided = direction?.coverage.find((entry) => entry.id === id);
        const found =
          decided === undefined
            ? seatCoverage.find((entry) => entry.id === id)
            : { ...decided, seat: "director" };
        const assigned = [...assignments].find(([, own]) => own.some((entry) => entry.id === id));
        return {
          id,
          situation: text,
          status: found?.status ?? "skipped",
          seat: found?.seat ?? assigned?.[0] ?? "",
          note: found?.note ?? "The assigned seat did not finish",
          evidence: found?.evidence ?? [],
          ...(found?.missed === undefined ? {} : { missed: found.missed }),
        };
      }),
      // The director tried what the seats could not open, so its list is what nobody has seen.
      unreached:
        direction?.unreached ??
        reviews.flatMap(({ review }) => review.unreached.map((entry) => entry)),
      missing: direction?.missing ?? [],
      issues: (direction?.issues ?? []).map((issue, index) => ({
        id: `${runId}-${String(index + 1).padStart(2, "0")}`,
        ...issue,
        raisedBy: [...new Set(issue.candidates.map((id) => id.slice(0, id.lastIndexOf("-f"))))],
      })),
      rejected: direction?.rejected ?? [],
      keep: direction?.keep ?? [],
      signatureMoves: direction?.signatureMoves ?? [],
      recheck: direction?.recheck ?? [],
      candidates,
      seats,
      evidence: [...evidence.values()].map(({ id, kind, file, caption }) => ({
        id,
        kind,
        file: `evidence/${path.basename(file)}`,
        caption,
      })),
      warnings,
    };
    const write = async (name: string, content: string): Promise<void> =>
      await writeFile(path.join(request.outputDir, name), content, { flag: "wx", mode: 0o600 });
    await write("result.json", `${JSON.stringify(result, null, 2)}\n`);
    await write("report.md", renderReport(result));
    return result;
  } finally {
    await workLog.close();
  }
}
