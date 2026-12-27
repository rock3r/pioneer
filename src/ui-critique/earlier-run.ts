import { copyFile, lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "../deep-review/validate.js";
import { type PersonaReview, parseReview, RESULT_SCHEMA_VERSION } from "./contract.js";
import type { UiPlatform } from "./driver.js";
import { guidelineIds } from "./guidelines.js";
import type { Evidence } from "./session.js";

const PLATFORMS: readonly UiPlatform[] = [
  "web",
  "android",
  "ios",
  "macos",
  "windows",
  "gnome",
  "kde",
];
const MAXIMUM_BYTES = 8 * 1024 * 1024;

/** The finished reviews of a run that a new run can build on. */
export interface EarlierRun {
  readonly target: string;
  readonly panel: readonly string[];
  readonly situations: readonly string[];
  readonly reviews: ReadonlyMap<
    string,
    { readonly model: string; readonly captures: number; readonly review: PersonaReview }
  >;
  readonly evidence: readonly Evidence[];
}

function unusable(reason: string): Error {
  return new Error(`[UI_CRITIQUE_CONTINUE_INVALID] The earlier run cannot be used: ${reason}`);
}

const records = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

export async function loadEarlierRun(directory: string): Promise<EarlierRun> {
  const file = path.join(directory, "result.json");
  const details = await lstat(file).catch(() => undefined);
  if (details?.isFile() !== true || details.size > MAXIMUM_BYTES) {
    throw unusable("it has no readable result.json");
  }
  let result: unknown;
  try {
    result = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw unusable("result.json is not valid JSON");
  }
  if (!isRecord(result) || result.schemaVersion !== RESULT_SCHEMA_VERSION) {
    throw unusable(`result.json needs schemaVersion ${RESULT_SCHEMA_VERSION}`);
  }
  const seats = records(result.seats).filter(({ id }) => id !== "director");
  const guidelines = guidelineIds(PLATFORMS);
  const reviews = new Map<string, { model: string; captures: number; review: PersonaReview }>();
  const evidence: Evidence[] = [];
  for (const seat of seats) {
    const id = String(seat.id);
    if (seat.status !== "complete" || !isRecord(seat.review)) continue;
    const own = records(result.evidence).filter((entry) => String(entry.id).startsWith(`${id}-`));
    for (const entry of own) {
      const name = `${String(entry.id)}.png`;
      const kind = (["screen", "detail", "motion"] as const).find((known) => known === entry.kind);
      const picture = path.join(directory, "evidence", name);
      const stored = await lstat(picture).catch(() => undefined);
      if (!/^[a-z]+-\d+\.png$/.test(name) || kind === undefined || stored?.isFile() !== true) {
        throw unusable(`the evidence of seat ${id} is incomplete`);
      }
      evidence.push({ id: String(entry.id), kind, file: picture, caption: String(entry.caption) });
    }
    const findings = records(result.candidates)
      .filter((candidate) => String(candidate.id).startsWith(`${id}-f`))
      .map(({ id: _id, ...finding }) => finding);
    const covered = records(seat.review.coverage).map((entry) => String(entry.id));
    reviews.set(id, {
      model: String(seat.model),
      captures: Number(seat.captures),
      review: parseReview(
        { ...seat.review, findings },
        new Set(own.map((entry) => String(entry.id))),
        guidelines,
        new Set(covered),
      ),
    });
  }
  if (reviews.size === 0) throw unusable("no seat finished");
  return {
    target: String(result.target),
    panel: seats.map(({ id }) => String(id)),
    situations: records(result.coverage).map(({ situation }) => String(situation)),
    reviews,
    evidence,
  };
}

/** Copies the pictures, so the new result does not depend on the earlier directory. */
export async function adoptEvidence(
  run: EarlierRun,
  directory: string,
): Promise<readonly Evidence[]> {
  return await Promise.all(
    run.evidence.map(async (entry) => {
      const file = path.join(directory, `${entry.id}.png`);
      await copyFile(entry.file, file);
      return { ...entry, file };
    }),
  );
}
