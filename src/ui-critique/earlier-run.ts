import { createHash } from "node:crypto";
import { copyFile, lstat, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "../deep-review/validate.js";
import { type PersonaReview, parseReview } from "./contract.js";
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
const FILE = "progress.json";
const SCHEMA_VERSION = "pioneer-ui-critique-progress/v1";
const MAXIMUM_BYTES = 8 * 1024 * 1024;

export interface FinishedSeat {
  readonly model: string;
  readonly captures: number;
  readonly review: PersonaReview;
}

/** The finished reviews of a run that a new run can build on. */
export interface EarlierRun {
  readonly fingerprint: string;
  readonly reviews: ReadonlyMap<string, FinishedSeat>;
  readonly evidence: readonly Evidence[];
  /** Captures that show the name of the computer or its user. */
  readonly revealing: readonly string[];
}

/**
 * Tells whether two runs review the same thing. It is a hash, because URLs and launch arguments can
 * hold secrets.
 */
export function runFingerprint(run: {
  readonly target: string;
  readonly panel: readonly string[];
  readonly situations: readonly { readonly text: string; readonly arguments: readonly string[] }[];
}): string {
  const situations = run.situations.map((situation) => [situation.text, situation.arguments]);
  return createHash("sha256")
    .update(JSON.stringify([run.target, run.panel, situations]))
    .digest("hex");
}

/** Replaces the file in one step, so an interrupted write cannot damage it. */
export async function saveProgress(directory: string, run: EarlierRun): Promise<void> {
  const seats = [...run.reviews].map(([id, seat]) => ({
    id,
    ...seat,
    evidence: run.evidence
      .filter((entry) => entry.id.startsWith(`${id}-`))
      .map(({ file: _file, ...entry }) => ({
        ...entry,
        private: run.revealing.includes(entry.id),
      })),
  }));
  const content = { schemaVersion: SCHEMA_VERSION, fingerprint: run.fingerprint, seats };
  const temporary = path.join(directory, `${FILE}.new`);
  await writeFile(temporary, `${JSON.stringify(content)}\n`, { mode: 0o600 });
  await rename(temporary, path.join(directory, FILE));
}

function unusable(reason: string): Error {
  return new Error(`[UI_CRITIQUE_CONTINUE_INVALID] The earlier run cannot be used: ${reason}`);
}

const records = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

export async function loadEarlierRun(directory: string): Promise<EarlierRun> {
  const file = path.join(directory, FILE);
  const details = await lstat(file).catch(() => undefined);
  if (details?.isFile() !== true || details.size > MAXIMUM_BYTES) {
    throw unusable(`it has no readable ${FILE}, so no reviewer finished`);
  }
  let progress: unknown;
  try {
    progress = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw unusable(`${FILE} is not valid JSON`);
  }
  if (!isRecord(progress) || progress.schemaVersion !== SCHEMA_VERSION) {
    throw unusable(`${FILE} needs schemaVersion ${SCHEMA_VERSION}`);
  }
  const guidelines = guidelineIds(PLATFORMS);
  const reviews = new Map<string, FinishedSeat>();
  const evidence: Evidence[] = [];
  const revealing: string[] = [];
  for (const seat of records(progress.seats)) {
    const id = String(seat.id);
    const own: string[] = [];
    for (const entry of records(seat.evidence)) {
      const capture = String(entry.id);
      const kind = (["screen", "detail", "motion"] as const).find((known) => known === entry.kind);
      const valid = /^[a-z]+-\d+$/.test(capture) && capture.startsWith(`${id}-`);
      const picture = path.join(directory, "evidence", `${capture}.png`);
      const stored = valid ? await lstat(picture).catch(() => undefined) : undefined;
      if (kind === undefined || stored?.isFile() !== true) {
        throw unusable(`the evidence of seat ${id} is incomplete`);
      }
      own.push(capture);
      if (entry.private === true) revealing.push(capture);
      evidence.push({ id: capture, kind, file: picture, caption: String(entry.caption) });
    }
    const review = isRecord(seat.review) ? seat.review : {};
    const assigned = records(review.coverage).map((entry) => String(entry.id));
    reviews.set(id, {
      model: String(seat.model),
      captures: own.length,
      review: parseReview(review, new Set(own), guidelines, new Set(assigned)),
    });
  }
  if (reviews.size === 0) throw unusable("no reviewer finished");
  return { fingerprint: String(progress.fingerprint), reviews, evidence, revealing };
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
