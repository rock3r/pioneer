import { isRecord } from "../deep-review/validate.js";

export const AREAS = [
  "visual",
  "motion",
  "usability",
  "content",
  "accessibility",
  "platform",
  "adaptivity",
] as const;
export type Area = (typeof AREAS)[number];
export const SEVERITIES = ["blocker", "major", "minor", "polish"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const PRIORITIES = ["must-fix", "should-fix", "polish"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const VERDICTS = ["ship", "refine", "rework"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const RECHECK_STATUSES = ["fixed", "partly-fixed", "remaining", "untested"] as const;
export type RecheckStatus = (typeof RECHECK_STATUSES)[number];
const CONFIDENCES = ["confirmed", "plausible"] as const;
export const KINDS = ["defect", "choice"] as const;
export const COVERAGE_STATUSES = ["covered", "partly", "blocked", "skipped"] as const;
export type CoverageStatus = (typeof COVERAGE_STATUSES)[number];

/** 1 is release-blocking, 3 is competent, 5 leads its category. Null means not judged. */
export type Scores = Readonly<Record<Area, number | null>>;

/** One screen, window or sheet. An overall score hides a weak one. */
export interface ScreenScore {
  readonly name: string;
  readonly score: number;
  readonly note: string;
  readonly evidence: readonly string[];
}

/** What happened with a situation that the operator listed. */
export interface SituationCoverage {
  readonly id: string;
  readonly status: CoverageStatus;
  readonly evidence: readonly string[];
  readonly note: string;
  /** Steps or controls of the situation that nobody tried. */
  readonly missed?: string;
}

/** A screen, step or condition that nobody could review. */
export interface UnreachedScreen {
  readonly name: string;
  readonly reason: string;
}

export interface ReviewFinding {
  readonly title: string;
  readonly area: Area;
  readonly severity: Severity;
  readonly evidence: readonly string[];
  readonly observation: string;
  readonly impact: string;
  readonly recommendation: string;
  readonly guideline?: string;
}

export interface PersonaReview {
  readonly summary: string;
  readonly scores: Scores;
  readonly screens: readonly ScreenScore[];
  readonly coverage: readonly SituationCoverage[];
  readonly unreached: readonly UnreachedScreen[];
  readonly findings: readonly ReviewFinding[];
  readonly strengths: readonly { readonly title: string; readonly evidence: readonly string[] }[];
  readonly untested: readonly string[];
}

export interface DirectedIssue {
  readonly title: string;
  readonly area: Area;
  readonly severity: Severity;
  readonly priority: Priority;
  readonly confidence: (typeof CONFIDENCES)[number];
  readonly kind: (typeof KINDS)[number];
  /** Reviewers see screens only, so some changes need a check against the design first. */
  readonly verifyFirst?: string;
  readonly candidates: readonly string[];
  readonly evidence: readonly string[];
  readonly rootCause: string;
  readonly change: string;
  readonly acceptance: string;
  readonly guideline?: string;
}

export interface Direction {
  readonly verdict: Verdict;
  readonly thesis: string;
  readonly scores: Scores;
  readonly screens: readonly ScreenScore[];
  readonly coverage: readonly SituationCoverage[];
  readonly unreached: readonly UnreachedScreen[];
  /** What the product lacks. Removing things alone does not give it character. */
  readonly missing: readonly { readonly title: string; readonly description: string }[];
  readonly issues: readonly DirectedIssue[];
  readonly rejected: readonly { readonly candidates: readonly string[]; readonly reason: string }[];
  readonly keep: readonly string[];
  readonly signatureMoves: readonly { readonly title: string; readonly description: string }[];
  readonly recheck: readonly {
    readonly issueId: string;
    readonly status: RecheckStatus;
    readonly evidence: readonly string[];
    readonly note: string;
  }[];
}

export interface PreviousIssue {
  readonly id: string;
  readonly title: string;
  readonly change: string;
  readonly acceptance: string;
}

export interface DirectionRules {
  readonly candidateIds: ReadonlySet<string>;
  readonly evidenceIds: ReadonlySet<string>;
  readonly guidelineIds: ReadonlySet<string>;
  readonly previousIssueIds: ReadonlySet<string>;
  /** Situations that no reviewer covered, which the director must account for. */
  readonly situationIds?: ReadonlySet<string>;
  readonly maximumMustFix: number;
}

export const RESULT_SCHEMA_VERSION = "pioneer-ui-critique-result/v1";
export const MAXIMUM_FINDINGS = 12;
const MAXIMUM_ISSUES = 40;
const MAXIMUM_CITATIONS = 12;
const MAXIMUM_CANDIDATES = 60;
const MAXIMUM_STRENGTHS = 5;
const MAXIMUM_UNTESTED = 12;
const MAXIMUM_KEEP = 8;
const MAXIMUM_MOVES = 3;
const MAXIMUM_MISSING = 5;
const MAXIMUM_SCREENS = 25;
const MAXIMUM_UNREACHED = 12;
/** Longest accepted text, in characters. The schemas state these, so models know them up front. */
const TITLE = 140;
const TEXT = 900;
const SUMMARY = 1200;
const NOTE = 500;
const ENTRY = 300;
/** A reply longer than this costs the model more than it helps. */
const MAXIMUM_PROBLEMS = 25;

export class CritiqueContractError extends Error {
  constructor(message: string) {
    super(`[UI_CRITIQUE_OUTPUT_INVALID] ${message}`);
    this.name = "CritiqueContractError";
  }
}

/**
 * Reads untrusted JSON and collects every problem, so a model can repair its submission in one try.
 * After a problem, a reader returns a placeholder that `finish` never lets out.
 */
class Reader {
  /** True once a list could not be read in full, so missing entries prove nothing. */
  incomplete = false;
  private readonly problems: string[] = [];

  report(problem: string): void {
    this.problems.push(problem);
  }

  finish<T>(value: T): T {
    const [first] = this.problems;
    if (first === undefined) return value;
    if (this.problems.length === 1) throw new CritiqueContractError(first);
    const hidden = this.problems.length - MAXIMUM_PROBLEMS;
    throw new CritiqueContractError(
      [
        `${this.problems.length} problems. Fix all of them before you submit again:`,
        ...this.problems.slice(0, MAXIMUM_PROBLEMS).map((problem) => `- ${problem}`),
        ...(hidden > 0 ? [`- and ${hidden} more`] : []),
      ].join("\n"),
    );
  }

  object(value: unknown, context: string, keys: readonly string[]): Record<string, unknown> {
    if (!isRecord(value)) {
      this.incomplete = true;
      this.report(`${context} must be an object`);
      return {};
    }
    const extra = Object.keys(value).filter((key) => !keys.includes(key));
    if (extra.length > 0) {
      this.report(`${context} has unknown fields: ${extra.join(", ").slice(0, 200)}`);
    }
    return value;
  }

  /** Reads each object in a list. An entry that is not an object is reported and left out. */
  objects<T>(
    value: unknown,
    path: string,
    keys: readonly string[],
    parse: (entry: Record<string, unknown>, context: string) => T,
    maximum?: number,
  ): readonly T[] {
    return this.items(value, path, maximum).flatMap((item, index) => {
      // The outermost object is implied, as in issues[0].title.
      const context = `${path.slice(path.lastIndexOf(".") + 1)}[${index}]`;
      const entry = this.object(item, context, keys);
      return isRecord(item) ? [parse(entry, context)] : [];
    });
  }

  texts(value: unknown, path: string, maximum: number): readonly string[] {
    return this.items(value, path, maximum).flatMap((item, index) => {
      if (typeof item === "string" && item.length <= ENTRY) return [item];
      this.incomplete = true;
      this.report(`${path}[${index}] must be text of at most ${ENTRY} characters`);
      return [];
    });
  }

  text(record: Record<string, unknown>, field: string, context: string, maximum = TEXT): string {
    const value = record[field];
    const path = `${context}.${field}`;
    if (typeof value !== "string") {
      this.report(`${path} must be text`);
      return "";
    }
    if (value.length > maximum) {
      this.report(`${path} has ${value.length} characters; the limit is ${maximum}`);
    } else if (!value.trim()) {
      this.report(`${path} is empty`);
    }
    return value.trim();
  }

  oneOf<T extends string>(
    record: Record<string, unknown>,
    field: string,
    context: string,
    allowed: readonly T[],
    placeholder: T,
  ): T {
    const match = allowed.find((entry) => entry === record[field]);
    if (match === undefined) {
      this.report(`${context}.${field} must be one of ${allowed.join(", ")}`);
    }
    return match ?? placeholder;
  }

  evidence(
    value: unknown,
    context: string,
    known: ReadonlySet<string>,
    required = true,
  ): readonly string[] {
    const path = `${context}.evidence`;
    const ids = this.texts(value, path, MAXIMUM_CITATIONS);
    if (required && Array.isArray(value) && value.length === 0) {
      this.report(`${path} must cite at least one capture`);
    }
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0) this.report(`${path} cites unknown captures: ${unknown.join(", ")}`);
    return ids;
  }

  guideline(
    record: Record<string, unknown>,
    context: string,
    known: ReadonlySet<string>,
  ): { guideline?: string } {
    const id = record.guideline;
    if (id === undefined) return {};
    if (typeof id === "string" && known.has(id.trim())) return { guideline: id.trim() };
    this.report(
      `${context}.guideline ${String(id).slice(0, 100)} is not a listed guideline ID; leave it out if none applies`,
    );
    return {};
  }

  scores(value: unknown, context: string): Scores {
    const record = this.object(value, context, AREAS);
    if (isRecord(value)) {
      for (const area of AREAS) {
        const score = record[area];
        const valid = typeof score === "number" && Number.isInteger(score);
        if (score !== null && !(valid && score >= 1 && score <= 5)) {
          this.report(`${context}.${area} must be a whole number from 1 to 5, or null`);
        }
      }
    }
    return Object.fromEntries(AREAS.map((area) => [area, record[area]])) as unknown as Scores;
  }

  screens(value: unknown, context: string, known: ReadonlySet<string>): readonly ScreenScore[] {
    const screens = this.objects(
      value,
      `${context}.screens`,
      ["name", "score", "note", "evidence"],
      (entry, item) => {
        const score = entry.score;
        if (!(typeof score === "number" && Number.isInteger(score) && score >= 1 && score <= 5)) {
          this.report(`${item}.score must be a whole number from 1 to 5`);
        }
        return {
          name: this.text(entry, "name", item, TITLE),
          score: score as number,
          note: this.text(entry, "note", item, ENTRY),
          evidence: this.evidence(entry.evidence, item, known),
        };
      },
      MAXIMUM_SCREENS,
    );
    if (Array.isArray(value) && value.length === 0) {
      this.report(`${context}.screens must score each screen you saw`);
    }
    return screens;
  }

  coverage(
    value: unknown,
    context: string,
    known: ReadonlySet<string>,
    expected: ReadonlySet<string>,
  ): readonly SituationCoverage[] {
    this.incomplete = false;
    const coverage = this.objects(
      value,
      `${context}.coverage`,
      ["id", "status", "evidence", "note", "missed"],
      (entry, item) => {
        const status = this.oneOf(entry, "status", item, COVERAGE_STATUSES, "skipped");
        const seen = status === "covered" || status === "partly";
        const missed =
          entry.missed === undefined || entry.missed === ""
            ? ""
            : this.text(entry, "missed", item, ENTRY);
        if (status === "covered" && missed) {
          this.report(
            `${item}.status must be partly, because missed names something you did not try`,
          );
        }
        return {
          id: this.text(entry, "id", item, 64),
          status,
          evidence: this.evidence(entry.evidence, item, known, seen),
          note: this.text(entry, "note", item, NOTE),
          ...(missed ? { missed } : {}),
        };
      },
    );
    accountFor(
      this,
      coverage.map(({ id }) => id),
      expected,
      !this.incomplete,
      { name: "coverage situation", missing: "coverage must account for your situations" },
    );
    return coverage;
  }

  unreached(value: unknown, context: string): readonly UnreachedScreen[] {
    return this.objects(
      value,
      `${context}.unreached`,
      ["name", "reason"],
      (entry, item) => ({
        name: this.text(entry, "name", item, TITLE),
        reason: this.text(entry, "reason", item, ENTRY),
      }),
      MAXIMUM_UNREACHED,
    );
  }

  private items(value: unknown, path: string, maximum?: number): readonly unknown[] {
    if (!Array.isArray(value)) {
      this.incomplete = true;
      this.report(`${path} must be a list`);
      return [];
    }
    if (maximum === undefined || value.length <= maximum) return value;
    this.incomplete = true;
    this.report(`${path} has ${value.length} entries; the limit is ${maximum}`);
    return value.slice(0, maximum);
  }
}

export function parseReview(
  value: unknown,
  evidenceIds: ReadonlySet<string>,
  guidelineIds: ReadonlySet<string>,
  situationIds: ReadonlySet<string> = new Set(),
): PersonaReview {
  const read = new Reader();
  if (!isRecord(value)) throw new CritiqueContractError("review must be an object");
  const record = read.object(value, "review", [
    "summary",
    "scores",
    "screens",
    "coverage",
    "unreached",
    "findings",
    "strengths",
    "untested",
  ]);
  return read.finish({
    summary: read.text(record, "summary", "review", SUMMARY),
    scores: read.scores(record.scores, "review.scores"),
    screens: read.screens(record.screens, "review", evidenceIds),
    coverage: read.coverage(record.coverage, "review", evidenceIds, situationIds),
    unreached: read.unreached(record.unreached, "review"),
    findings: read.objects(
      record.findings,
      "review.findings",
      [
        "title",
        "area",
        "severity",
        "evidence",
        "observation",
        "impact",
        "recommendation",
        "guideline",
      ],
      (entry, context) => ({
        title: read.text(entry, "title", context, TITLE),
        area: read.oneOf(entry, "area", context, AREAS, "visual"),
        severity: read.oneOf(entry, "severity", context, SEVERITIES, "minor"),
        evidence: read.evidence(entry.evidence, context, evidenceIds),
        observation: read.text(entry, "observation", context),
        impact: read.text(entry, "impact", context),
        recommendation: read.text(entry, "recommendation", context),
        ...read.guideline(entry, context, guidelineIds),
      }),
      MAXIMUM_FINDINGS,
    ),
    strengths: read.objects(
      record.strengths,
      "review.strengths",
      ["title", "evidence"],
      (entry, context) => ({
        title: read.text(entry, "title", context, ENTRY),
        evidence: read.evidence(entry.evidence, context, evidenceIds),
      }),
      MAXIMUM_STRENGTHS,
    ),
    untested: read.texts(record.untested, "review.untested", MAXIMUM_UNTESTED),
  });
}

/** Every ID belongs in exactly one entry. `complete` is false when some entries were unreadable. */
function accountFor(
  read: Reader,
  used: readonly string[],
  expected: ReadonlySet<string>,
  complete: boolean,
  words: { readonly name: string; readonly missing: string },
): void {
  const unknown = new Set(used.filter((id) => !expected.has(id)));
  if (unknown.size > 0) read.report(`unknown ${words.name} ${[...unknown].join(", ")}`);
  const repeated = new Set(
    used.filter((id, index) => expected.has(id) && used.indexOf(id) !== index),
  );
  if (repeated.size > 0) {
    read.report(`${words.name} ${[...repeated].join(", ")} is used more than once`);
  }
  const missing = [...expected].filter((id) => !used.includes(id));
  if (complete && missing.length > 0) read.report(`${words.missing}: ${missing.join(", ")}`);
}

export function parseDirection(value: unknown, rules: DirectionRules): Direction {
  const read = new Reader();
  if (!isRecord(value)) throw new CritiqueContractError("direction must be an object");
  const record = read.object(value, "direction", [
    "verdict",
    "thesis",
    "scores",
    "screens",
    "coverage",
    "unreached",
    "missing",
    "issues",
    "rejected",
    "keep",
    "signatureMoves",
    "recheck",
  ]);
  const verdict = read.oneOf(record, "verdict", "direction", VERDICTS, "refine");
  const thesis = read.text(record, "thesis", "direction", SUMMARY);
  const issues = read.objects(
    record.issues,
    "direction.issues",
    [
      "title",
      "area",
      "severity",
      "priority",
      "confidence",
      "kind",
      "verifyFirst",
      "candidates",
      "evidence",
      "rootCause",
      "change",
      "acceptance",
      "guideline",
    ],
    (entry, context): DirectedIssue => {
      const priority = read.oneOf(entry, "priority", context, PRIORITIES, "polish");
      const confidence = read.oneOf(entry, "confidence", context, CONFIDENCES, "confirmed");
      if (priority === "must-fix" && confidence !== "confirmed") {
        read.report(`${context} is a must-fix, so you must see it yourself and mark it confirmed`);
      }
      return {
        title: read.text(entry, "title", context, TITLE),
        area: read.oneOf(entry, "area", context, AREAS, "visual"),
        severity: read.oneOf(entry, "severity", context, SEVERITIES, "minor"),
        priority,
        confidence,
        kind: read.oneOf(entry, "kind", context, KINDS, "defect"),
        ...(entry.verifyFirst === undefined || entry.verifyFirst === ""
          ? {}
          : { verifyFirst: read.text(entry, "verifyFirst", context, ENTRY) }),
        candidates: read.texts(entry.candidates, `${context}.candidates`, MAXIMUM_CANDIDATES),
        evidence: read.evidence(entry.evidence, context, rules.evidenceIds),
        rootCause: read.text(entry, "rootCause", context),
        change: read.text(entry, "change", context),
        acceptance: read.text(entry, "acceptance", context),
        ...read.guideline(entry, context, rules.guidelineIds),
      };
    },
    MAXIMUM_ISSUES,
  );
  const rejected = read.objects(
    record.rejected,
    "direction.rejected",
    ["candidates", "reason"],
    (entry, context) => ({
      candidates: read.texts(entry.candidates, `${context}.candidates`, MAXIMUM_CANDIDATES),
      reason: read.text(entry, "reason", context, NOTE),
    }),
  );
  accountFor(
    read,
    [...issues, ...rejected].flatMap((item) => item.candidates),
    rules.candidateIds,
    !read.incomplete,
    { name: "candidate", missing: "these candidates are neither in an issue nor rejected" },
  );

  const mustFix = issues.filter((issue) => issue.priority === "must-fix").length;
  if (mustFix > rules.maximumMustFix) {
    read.report(
      `${mustFix} must-fix issues exceed the limit of ${rules.maximumMustFix}; merge shared causes or lower the priority of some`,
    );
  }
  if (verdict === "ship" && mustFix > 0) {
    read.report("the verdict cannot be ship while a must-fix issue is open");
  }

  read.incomplete = false;
  const recheck = read.objects(
    record.recheck,
    "direction.recheck",
    ["issueId", "status", "evidence", "note"],
    (entry, context) => {
      const status = read.oneOf(entry, "status", context, RECHECK_STATUSES, "untested");
      return {
        issueId: read.text(entry, "issueId", context, 64),
        status,
        evidence: read.evidence(entry.evidence, context, rules.evidenceIds, status !== "untested"),
        note: read.text(entry, "note", context, NOTE),
      };
    },
  );
  accountFor(
    read,
    recheck.map((entry) => entry.issueId),
    rules.previousIssueIds,
    !read.incomplete,
    { name: "recheck issue", missing: "recheck must cover earlier issues" },
  );

  const missing = read.objects(
    record.missing,
    "direction.missing",
    ["title", "description"],
    (entry, context) => ({
      title: read.text(entry, "title", context, TITLE),
      description: read.text(entry, "description", context),
    }),
    MAXIMUM_MISSING,
  );
  if (Array.isArray(record.missing) && record.missing.length === 0) {
    read.report("direction.missing must name at least one thing the product lacks");
  }

  return read.finish({
    verdict,
    thesis,
    scores: read.scores(record.scores, "direction.scores"),
    screens: read.screens(record.screens, "direction", rules.evidenceIds),
    coverage: read.coverage(
      record.coverage,
      "direction",
      rules.evidenceIds,
      rules.situationIds ?? new Set(),
    ),
    unreached: read.unreached(record.unreached, "direction"),
    missing,
    issues,
    rejected,
    keep: read.texts(record.keep, "direction.keep", MAXIMUM_KEEP),
    signatureMoves: read.objects(
      record.signatureMoves,
      "direction.signatureMoves",
      ["title", "description"],
      (entry, context) => ({
        title: read.text(entry, "title", context, TITLE),
        description: read.text(entry, "description", context),
      }),
      MAXIMUM_MOVES,
    ),
    recheck,
  });
}

/** Reads the open issues of an earlier result so a new run can check them. */
export function parsePreviousCritique(value: unknown): readonly PreviousIssue[] {
  if (!isRecord(value) || value.schemaVersion !== RESULT_SCHEMA_VERSION) {
    throw new CritiqueContractError(
      `the previous critique needs schemaVersion ${RESULT_SCHEMA_VERSION}`,
    );
  }
  const read = new Reader();
  if (!Array.isArray(value.issues) || value.issues.length > MAXIMUM_ISSUES) {
    throw new CritiqueContractError(
      `previous.issues must be a list of at most ${MAXIMUM_ISSUES} entries`,
    );
  }
  return read.finish(
    value.issues.map((item: unknown, index) => {
      const context = `previous.issues[${index}]`;
      const entry = isRecord(item) ? item : {};
      const id = read.text(entry, "id", context, 64);
      if (id && !/^[a-z0-9]{4,12}-\d{2}$/.test(id)) read.report(`${context}.id is not an issue ID`);
      return {
        id,
        title: read.text(entry, "title", context, TITLE),
        change: read.text(entry, "change", context),
        acceptance: read.text(entry, "acceptance", context),
      };
    }),
  );
}

// Limits are descriptions and not schema keywords. Pi would otherwise refuse a submission before the
// parsers above can list everything that is wrong with it.
const string = (description: string, maximum?: number): object => ({
  type: "string",
  description:
    maximum === undefined ? description : `${description}. At most ${maximum} characters.`,
});
const list = (items: object, description = "", maximum?: number): object => {
  const limit = maximum === undefined ? "" : `At most ${maximum} entries.`;
  const text = [description && limit ? `${description}.` : description, limit]
    .filter(Boolean)
    .join(" ");
  return { type: "array", items, ...(text ? { description: text } : {}) };
};
const choice = (values: readonly string[]): object => ({ type: "string", enum: values });
const shape = (properties: Record<string, object>, optional: readonly string[] = []): object => ({
  type: "object",
  properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  additionalProperties: false,
});
const SCORES_SCHEMA = shape(
  Object.fromEntries(
    AREAS.map((area) => [
      area,
      { anyOf: [{ type: "integer", minimum: 1, maximum: 5 }, { type: "null" }] },
    ]),
  ),
);
const EVIDENCE_SCHEMA = list(string("Capture ID"), "Capture IDs that show this", MAXIMUM_CITATIONS);
const GUIDELINE_SCHEMA = string("Guideline ID, if one applies");
const SCREENS_SCHEMA = list(
  shape({
    name: string("Name of the screen, window or sheet, as the app calls it", TITLE),
    score: { type: "integer", minimum: 1, maximum: 5 },
    note: string("What holds this screen back, or what makes it good", ENTRY),
    evidence: EVIDENCE_SCHEMA,
  }),
  "Every screen, window and sheet you saw, each judged by itself",
  MAXIMUM_SCREENS,
);
const COVERAGE_SCHEMA = list(
  shape({
    id: string("Situation ID, such as s2"),
    status: choice(COVERAGE_STATUSES),
    evidence: EVIDENCE_SCHEMA,
    note: string("What you saw, or what stopped you", NOTE),
    missed: string(
      "Named steps, or controls on this screen, that you did not try. Empty if none",
      ENTRY,
    ),
  }),
  "One entry for each situation assigned to you; empty if there are none",
);
const UNREACHED_SCHEMA = list(
  shape({
    name: string("Screen, step or condition", TITLE),
    reason: string("What stopped you", ENTRY),
  }),
  "What exists or matters but was not reviewed",
  MAXIMUM_UNREACHED,
);

/** JSON Schemas for the submission tools. The parsers above remain the authority. */
export const REVIEW_SCHEMA = shape({
  summary: string("First impression and overall judgment, in your persona's voice", SUMMARY),
  scores: SCORES_SCHEMA,
  screens: SCREENS_SCHEMA,
  coverage: COVERAGE_SCHEMA,
  unreached: UNREACHED_SCHEMA,
  findings: list(
    shape(
      {
        title: string("The problem in one line", TITLE),
        area: choice(AREAS),
        severity: choice(SEVERITIES),
        evidence: EVIDENCE_SCHEMA,
        observation: string("What you saw or did, precisely", TEXT),
        impact: string("What it costs the user", TEXT),
        recommendation: string("The change you would make", TEXT),
        guideline: GUIDELINE_SCHEMA,
      },
      ["guideline"],
    ),
    "",
    MAXIMUM_FINDINGS,
  ),
  strengths: list(
    shape({ title: string("What to protect", ENTRY), evidence: EVIDENCE_SCHEMA }),
    "",
    MAXIMUM_STRENGTHS,
  ),
  untested: list(string("Something you could not check", ENTRY), "", MAXIMUM_UNTESTED),
});

export const DIRECTION_SCHEMA = shape({
  verdict: choice(VERDICTS),
  thesis: string("The design direction that ties the decisions together", SUMMARY),
  scores: SCORES_SCHEMA,
  screens: SCREENS_SCHEMA,
  coverage: COVERAGE_SCHEMA,
  unreached: UNREACHED_SCHEMA,
  missing: list(
    shape({
      title: string("What to add", TITLE),
      description: string("What it is, where it belongs and what it gives people", TEXT),
    }),
    "What the product lacks and should gain. At least one",
    MAXIMUM_MISSING,
  ),
  issues: list(
    shape(
      {
        title: string("The issue in one line", TITLE),
        area: choice(AREAS),
        severity: choice(SEVERITIES),
        priority: choice(PRIORITIES),
        confidence: choice(CONFIDENCES),
        kind: {
          ...choice(KINDS),
          description:
            "defect if something fails, misleads or breaks a rule; choice if a reasonable owner could prefer it as it is",
        },
        verifyFirst: string(
          "What to check in the design or code before building this, if the change touches security, privacy, data or a protocol",
          ENTRY,
        ),
        candidates: list(string("Candidate ID"), "Candidates merged here; may be empty"),
        evidence: EVIDENCE_SCHEMA,
        rootCause: string("The shared cause behind the symptoms", TEXT),
        change: string("The design change, specific enough to build", TEXT),
        acceptance: string("An observable check that proves it is fixed", TEXT),
        guideline: GUIDELINE_SCHEMA,
      },
      ["guideline", "verifyFirst"],
    ),
    "",
    MAXIMUM_ISSUES,
  ),
  rejected: list(shape({ candidates: list(string("Candidate ID")), reason: string("Why", NOTE) })),
  keep: list(
    string("Something that already works and must survive the changes", ENTRY),
    "",
    MAXIMUM_KEEP,
  ),
  signatureMoves: list(
    shape({
      title: string("Name", TITLE),
      description: string("What it is and why it belongs here", TEXT),
    }),
    "",
    MAXIMUM_MOVES,
  ),
  recheck: list(
    shape({
      issueId: string("ID of an earlier issue"),
      status: choice(RECHECK_STATUSES),
      evidence: EVIDENCE_SCHEMA,
      note: string("What you saw", NOTE),
    }),
  ),
});
