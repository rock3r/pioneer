import type { Direction, PersonaReview, SituationCoverage } from "./contract.js";
import { AREAS, type DirectedIssue, PRIORITIES, type RESULT_SCHEMA_VERSION } from "./contract.js";
import type { UiPlatform } from "./driver.js";
import { CRAFT_GUIDELINES, platformGuide } from "./guidelines.js";
import type { Candidate } from "./prompts.js";

/** What the provider reported. Cost is an estimate from list prices, in US dollars. */
export interface SeatUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cost: number;
}

export interface SeatOutcome {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly status: "complete" | "failed";
  readonly captures: number;
  readonly elapsedMs?: number;
  readonly usage?: SeatUsage;
  readonly error?: string;
  readonly review?: Omit<PersonaReview, "findings">;
}

export interface CritiqueIssue extends DirectedIssue {
  readonly id: string;
  /** Seats whose findings were merged here. Empty when the director found it. */
  readonly raisedBy: readonly string[];
}

export interface UiCritiqueResult
  extends Pick<
    Direction,
    | "scores"
    | "screens"
    | "unreached"
    | "missing"
    | "rejected"
    | "keep"
    | "signatureMoves"
    | "recheck"
  > {
  readonly schemaVersion: typeof RESULT_SCHEMA_VERSION;
  readonly runId: string;
  readonly createdAt: string;
  /** Partial means a seat is missing. Incomplete means there is no decision. */
  readonly status: "complete" | "partial" | "incomplete";
  readonly platform: UiPlatform;
  /** Present when the run covered devices of different platforms. */
  readonly platforms?: readonly UiPlatform[];
  readonly target: string;
  readonly verdict: Direction["verdict"] | null;
  readonly thesis: string;
  readonly coverage: readonly (SituationCoverage & {
    readonly situation: string;
    readonly seat: string;
  })[];
  readonly issues: readonly CritiqueIssue[];
  readonly candidates: readonly Candidate[];
  readonly seats: readonly SeatOutcome[];
  readonly evidence: readonly {
    readonly id: string;
    readonly kind: string;
    readonly file: string;
    readonly caption: string;
  }[];
  readonly warnings: readonly string[];
}

/** Model and app text is untrusted, so it cannot add markup, links or remote images. */
function plain(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>|#]/g, (character) => `\\${character}`)
    .replaceAll("\\<", "&lt;")
    .replaceAll("\\>", "&gt;");
}

function spent({ elapsedMs, usage }: SeatOutcome): string {
  const minutes =
    elapsedMs === undefined ? "" : `, ${Math.max(1, Math.round(elapsedMs / 60_000))} min`;
  if (usage === undefined) return minutes;
  const tokens = usage.inputTokens + usage.cachedTokens + usage.outputTokens;
  const cost = usage.cost > 0 ? `, about $${usage.cost.toFixed(2)} at list prices` : "";
  return `${minutes}, ${Math.round(tokens / 1000)}k tokens${cost}`;
}

const PRIORITY_TITLES: Readonly<Record<DirectedIssue["priority"], string>> = {
  "must-fix": "Must fix",
  "should-fix": "Should fix",
  polish: "Polish",
};

export function renderReport(result: UiCritiqueResult): string {
  const files = new Map(result.evidence.map(({ id, file }) => [id, file]));
  const cite = (ids: readonly string[]): string =>
    ids.map((id) => `[${id}](${files.get(id) ?? ""})`).join(", ");
  const guides = (result.platforms ?? [result.platform]).map(platformGuide);
  const sources = new Map(
    [...CRAFT_GUIDELINES, ...guides.flatMap(({ guidelines }) => [...guidelines])].map(
      (guideline) => [guideline.id, guideline.source],
    ),
  );
  const lines: string[] = [
    "# UI critique",
    "",
    `**${result.verdict === null ? "No decision" : (result.verdict[0]?.toUpperCase() ?? "") + result.verdict.slice(1)}** for ${plain(result.target)} (${guides.map(({ name }) => name).join("; ")}).`,
    "",
    ...(result.thesis ? [plain(result.thesis), ""] : []),
  ];
  if (result.status !== "complete") {
    const failed = result.seats.filter((seat) => seat.status === "failed");
    lines.push(
      `This critique is ${result.status}. Missing: ${failed.map((seat) => `${seat.name} (${plain(seat.error ?? "failed")})`).join("; ")}`,
      "",
    );
  }
  const open = result.coverage.filter(({ status }) => status !== "covered");
  const unchecked = result.recheck.filter(({ status }) => status === "untested");
  lines.push(
    "## Not reviewed",
    "",
    "The verdict and the scores say nothing about these parts.",
    "",
    "- **Screen readers:** Pioneer reads accessibility data, but no reviewer listened to a screen reader.",
    ...result.unreached.map(({ name, reason }) => `- **${plain(name)}:** ${plain(reason)}`),
    ...open.map(
      ({ id, situation, status, note, missed }) =>
        `- **Situation ${id}, ${status}:** ${plain(situation)}. ${missed === undefined ? plain(note) : `Not tried: ${plain(missed)}`}`,
    ),
    ...(unchecked.length === 0
      ? []
      : [
          `- **Earlier issues not checked:** ${unchecked.map(({ issueId }) => issueId).join(", ")}`,
        ]),
    "",
  );
  if (result.missing.length > 0) {
    lines.push(
      "## What to add",
      "",
      ...result.missing.map((item) => `- **${plain(item.title)}:** ${plain(item.description)}`),
      "",
    );
  }
  if (result.screens.length > 0) {
    lines.push("## Screens", "", "| Screen | Score (1 to 5) | Why |", "| --- | --- | --- |");
    for (const screen of [...result.screens].sort((one, other) => one.score - other.score)) {
      lines.push(
        `| ${plain(screen.name)} | ${screen.score} | ${plain(screen.note)} ${cite(screen.evidence)} |`,
      );
    }
    lines.push("");
  }
  if (result.coverage.length > 0) {
    lines.push(
      "## Situations",
      "",
      "| Situation | Result | Seat | Notes |",
      "| --- | --- | --- | --- |",
    );
    for (const entry of result.coverage) {
      lines.push(
        `| ${entry.id}: ${plain(entry.situation)} | ${entry.status} | ${entry.seat} | ${plain(entry.note)} ${cite(entry.evidence)} |`,
      );
    }
    lines.push("");
  }
  if (result.recheck.length > 0) {
    lines.push("## Earlier issues", "");
    for (const entry of result.recheck) {
      lines.push(
        `- ${entry.issueId}: **${entry.status}**. ${plain(entry.note)} ${cite(entry.evidence)}`,
      );
    }
    lines.push("");
  }
  for (const priority of PRIORITIES) {
    const issues = result.issues
      .filter((issue) => issue.priority === priority)
      .sort((one, other) => Number(one.kind === "choice") - Number(other.kind === "choice"));
    if (issues.length === 0) continue;
    lines.push(`## ${PRIORITY_TITLES[priority]}`, "");
    for (const issue of issues) {
      const image = files.get(issue.evidence[0] ?? "");
      lines.push(
        `### ${issue.id} ${plain(issue.title)}`,
        "",
        ...(issue.kind === "choice"
          ? ["*A design choice, not a defect. The owner decides.*", ""]
          : []),
        `- **Change:** ${plain(issue.change)}`,
        ...(issue.verifyFirst === undefined
          ? []
          : [`- **Check first:** ${plain(issue.verifyFirst)}`]),
        `- **Done when:** ${plain(issue.acceptance)}`,
        `- **Cause:** ${plain(issue.rootCause)}`,
        `- **Basis:** ${issue.severity}, ${issue.confidence}, ${issue.raisedBy.length === 0 ? "found by the director" : `raised by ${issue.raisedBy.join(", ")}`}. ${cite(issue.evidence)}`,
        ...(issue.guideline === undefined
          ? []
          : [`- **Guideline:** [${issue.guideline}](${sources.get(issue.guideline) ?? ""})`]),
        "",
        ...(image === undefined ? [] : [`![${issue.evidence[0]}](${image})`, ""]),
      );
    }
  }
  if (result.keep.length > 0) {
    lines.push("## Keep", "", ...result.keep.map((item) => `- ${plain(item)}`), "");
  }
  if (result.signatureMoves.length > 0) {
    lines.push("## Signature moves", "");
    for (const move of result.signatureMoves) {
      lines.push(`- **${plain(move.title)}:** ${plain(move.description)}`);
    }
    lines.push("");
  }
  if (result.verdict !== null) {
    lines.push("## Scores", "", "| Area | Director (1 to 5) |", "| --- | --- |");
    for (const area of AREAS) lines.push(`| ${area} | ${result.scores[area] ?? "not judged"} |`);
    lines.push("");
  }
  lines.push("## Panel", "");
  for (const seat of result.seats) {
    lines.push(
      `- **${seat.name}** (${plain(seat.model)}, ${seat.captures} captures${spent(seat)}): ${plain(seat.review?.summary ?? seat.error ?? "decided the outcome")}`,
      ...(seat.review?.unreached.map(
        ({ name, reason }) => `  - Could not open ${plain(name)}: ${plain(reason)}`,
      ) ?? []),
      ...(seat.review?.untested.map((item) => `  - Not tested: ${plain(item)}`) ?? []),
    );
  }
  lines.push("");
  if (result.rejected.length > 0) {
    lines.push("## Rejected findings", "");
    for (const { candidates, reason } of result.rejected) {
      lines.push(`- ${candidates.join(", ")}: ${plain(reason)}`);
    }
    lines.push("");
  }
  if (result.verdict === null && result.candidates.length > 0) {
    lines.push("## Undecided findings", "");
    for (const candidate of result.candidates) {
      lines.push(
        `- ${candidate.id}: **${plain(candidate.title)}** (${candidate.severity}). ${plain(candidate.recommendation)} ${cite(candidate.evidence)}`,
      );
    }
    lines.push("");
  }
  if (result.warnings.length > 0) {
    lines.push("## Warnings", "", ...result.warnings.map((item) => `- ${plain(item)}`), "");
  }
  lines.push(
    "The reviewers are AI models with assigned viewpoints. They do not replace testing with people.",
    "",
  );
  return lines.join("\n");
}
