import {
  assertNoExtraKeys,
  isRecord,
  requireArray,
  requireEnum,
  requireNumber,
  requireString,
} from "../deep-review/validate.js";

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

/** 1 is release-blocking, 3 is competent, 5 leads its category. Null means not judged. */
export type Scores = Readonly<Record<Area, number | null>>;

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
  readonly maximumMustFix: number;
}

export const RESULT_SCHEMA_VERSION = "pioneer-ui-critique-result/v1";
export const MAXIMUM_FINDINGS = 12;
const TITLE = 140;
const TEXT = 900;

export class CritiqueContractError extends Error {
  constructor(message: string) {
    super(`[UI_CRITIQUE_OUTPUT_INVALID] ${message}`);
    this.name = "CritiqueContractError";
  }
}

function object(value: unknown, context: string, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) throw new CritiqueContractError(`${context} must be an object`);
  assertNoExtraKeys(value, new Set(keys), context);
  return value;
}

/** Shared validators carry deep review's code; report this command's own. */
function contract<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof CritiqueContractError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new CritiqueContractError(message.replace(/^\[[A-Z_]+\] /, ""));
  }
}

function text(
  record: Record<string, unknown>,
  field: string,
  context: string,
  maxLength = TEXT,
): string {
  const value = requireString(record[field], field, context, { maxLength }).trim();
  if (!value) throw new CritiqueContractError(`${context}.${field} is empty`);
  return value;
}

function texts(value: unknown, field: string, context: string, maximum: number): readonly string[] {
  return requireArray(
    value,
    field,
    context,
    (item) => requireString(item, field, context, { maxLength: 300 }),
    { maxLength: maximum },
  );
}

function evidence(
  value: unknown,
  context: string,
  known: ReadonlySet<string>,
  required = true,
): readonly string[] {
  const ids = texts(value, "evidence", context, 12);
  if (required && ids.length === 0) {
    throw new CritiqueContractError(`${context}.evidence must cite at least one capture`);
  }
  const unknown = ids.find((id) => !known.has(id));
  if (unknown !== undefined) {
    throw new CritiqueContractError(`${context}.evidence cites unknown capture ${unknown}`);
  }
  return ids;
}

function guideline(
  record: Record<string, unknown>,
  context: string,
  known: ReadonlySet<string>,
): { guideline?: string } {
  if (record.guideline === undefined) return {};
  const id = text(record, "guideline", context, 100);
  if (!known.has(id)) {
    throw new CritiqueContractError(`${context}.guideline ${id} is not a listed guideline ID`);
  }
  return { guideline: id };
}

function scores(value: unknown, context: string): Scores {
  const record = object(value, context, AREAS);
  return Object.fromEntries(
    AREAS.map((area) => [
      area,
      record[area] === null
        ? null
        : requireNumber(record[area], area, context, { integer: true, min: 1, max: 5 }),
    ]),
  ) as unknown as Scores;
}

const AREA_SET = new Set(AREAS);
const SEVERITY_SET = new Set(SEVERITIES);

export function parseReview(
  value: unknown,
  evidenceIds: ReadonlySet<string>,
  guidelineIds: ReadonlySet<string>,
): PersonaReview {
  return contract(() => {
    const record = object(value, "review", [
      "summary",
      "scores",
      "findings",
      "strengths",
      "untested",
    ]);
    return {
      summary: text(record, "summary", "review", 1200),
      scores: scores(record.scores, "review.scores"),
      findings: requireArray(
        record.findings,
        "findings",
        "review",
        (item, index) => {
          const context = `findings[${index}]`;
          const entry = object(item, context, [
            "title",
            "area",
            "severity",
            "evidence",
            "observation",
            "impact",
            "recommendation",
            "guideline",
          ]);
          return {
            title: text(entry, "title", context, TITLE),
            area: requireEnum(entry.area, "area", context, AREA_SET),
            severity: requireEnum(entry.severity, "severity", context, SEVERITY_SET),
            evidence: evidence(entry.evidence, context, evidenceIds),
            observation: text(entry, "observation", context),
            impact: text(entry, "impact", context),
            recommendation: text(entry, "recommendation", context),
            ...guideline(entry, context, guidelineIds),
          };
        },
        { maxLength: MAXIMUM_FINDINGS },
      ),
      strengths: requireArray(
        record.strengths,
        "strengths",
        "review",
        (item, index) => {
          const context = `strengths[${index}]`;
          const entry = object(item, context, ["title", "evidence"]);
          return {
            title: text(entry, "title", context, 300),
            evidence: evidence(entry.evidence, context, evidenceIds),
          };
        },
        { maxLength: 5 },
      ),
      untested: texts(record.untested, "untested", "review", 12),
    };
  });
}

function assertCandidatesAccounted(
  direction: Pick<Direction, "issues" | "rejected">,
  candidateIds: ReadonlySet<string>,
): void {
  const seen = new Set<string>();
  for (const id of [...direction.issues, ...direction.rejected].flatMap(
    (item) => item.candidates,
  )) {
    if (!candidateIds.has(id)) throw new CritiqueContractError(`unknown candidate ${id}`);
    if (seen.has(id)) throw new CritiqueContractError(`candidate ${id} is used more than once`);
    seen.add(id);
  }
  const missing = [...candidateIds].filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new CritiqueContractError(
      `these candidates are neither in an issue nor rejected: ${missing.join(", ")}`,
    );
  }
}

export function parseDirection(value: unknown, rules: DirectionRules): Direction {
  return contract(() => {
    const record = object(value, "direction", [
      "verdict",
      "thesis",
      "scores",
      "issues",
      "rejected",
      "keep",
      "signatureMoves",
      "recheck",
    ]);
    const issues = requireArray(
      record.issues,
      "issues",
      "direction",
      (item, index): DirectedIssue => {
        const context = `issues[${index}]`;
        const entry = object(item, context, [
          "title",
          "area",
          "severity",
          "priority",
          "confidence",
          "candidates",
          "evidence",
          "rootCause",
          "change",
          "acceptance",
          "guideline",
        ]);
        const priority = requireEnum(entry.priority, "priority", context, new Set(PRIORITIES));
        const confidence = requireEnum(
          entry.confidence,
          "confidence",
          context,
          new Set(CONFIDENCES),
        );
        if (priority === "must-fix" && confidence !== "confirmed") {
          throw new CritiqueContractError(
            `${context} is a must-fix, so you must see it yourself and mark it confirmed`,
          );
        }
        return {
          title: text(entry, "title", context, TITLE),
          area: requireEnum(entry.area, "area", context, AREA_SET),
          severity: requireEnum(entry.severity, "severity", context, SEVERITY_SET),
          priority,
          confidence,
          candidates: texts(entry.candidates, "candidates", context, 60),
          evidence: evidence(entry.evidence, context, rules.evidenceIds),
          rootCause: text(entry, "rootCause", context),
          change: text(entry, "change", context),
          acceptance: text(entry, "acceptance", context),
          ...guideline(entry, context, rules.guidelineIds),
        };
      },
      { maxLength: 40 },
    );
    const rejected = requireArray(record.rejected, "rejected", "direction", (item, index) => {
      const context = `rejected[${index}]`;
      const entry = object(item, context, ["candidates", "reason"]);
      return {
        candidates: texts(entry.candidates, "candidates", context, 60),
        reason: text(entry, "reason", context, 500),
      };
    });
    assertCandidatesAccounted({ issues, rejected }, rules.candidateIds);

    const verdict = requireEnum(record.verdict, "verdict", "direction", new Set(VERDICTS));
    const mustFix = issues.filter((issue) => issue.priority === "must-fix").length;
    if (mustFix > rules.maximumMustFix) {
      throw new CritiqueContractError(
        `${mustFix} must-fix issues exceed the limit of ${rules.maximumMustFix}; merge shared causes or lower the priority of some`,
      );
    }
    if (verdict === "ship" && mustFix > 0) {
      throw new CritiqueContractError("the verdict cannot be ship while a must-fix issue is open");
    }

    const recheck = requireArray(record.recheck, "recheck", "direction", (item, index) => {
      const context = `recheck[${index}]`;
      const entry = object(item, context, ["issueId", "status", "evidence", "note"]);
      const status = requireEnum(entry.status, "status", context, new Set(RECHECK_STATUSES));
      return {
        issueId: text(entry, "issueId", context, 64),
        status,
        evidence: evidence(entry.evidence, context, rules.evidenceIds, status !== "untested"),
        note: text(entry, "note", context, 500),
      };
    });
    const checked = new Set(recheck.map((entry) => entry.issueId));
    const unknown = [...checked].find((id) => !rules.previousIssueIds.has(id));
    if (unknown !== undefined || checked.size !== recheck.length) {
      throw new CritiqueContractError(
        `recheck names an unknown or repeated issue ${unknown ?? ""}`,
      );
    }
    const missing = [...rules.previousIssueIds].filter((id) => !checked.has(id));
    if (missing.length > 0) {
      throw new CritiqueContractError(`recheck must cover earlier issues ${missing.join(", ")}`);
    }

    return {
      verdict,
      thesis: text(record, "thesis", "direction", 1200),
      scores: scores(record.scores, "direction.scores"),
      issues,
      rejected,
      keep: texts(record.keep, "keep", "direction", 8),
      signatureMoves: requireArray(
        record.signatureMoves,
        "signatureMoves",
        "direction",
        (item, index) => {
          const context = `signatureMoves[${index}]`;
          const entry = object(item, context, ["title", "description"]);
          return {
            title: text(entry, "title", context, TITLE),
            description: text(entry, "description", context),
          };
        },
        { maxLength: 3 },
      ),
      recheck,
    };
  });
}

/** Reads the open issues of an earlier result so a new run can check them. */
export function parsePreviousCritique(value: unknown): readonly PreviousIssue[] {
  return contract(() => {
    if (!isRecord(value) || value.schemaVersion !== RESULT_SCHEMA_VERSION) {
      throw new CritiqueContractError(
        `the previous critique needs schemaVersion ${RESULT_SCHEMA_VERSION}`,
      );
    }
    return requireArray(
      value.issues,
      "issues",
      "previous",
      (item, index) => {
        const context = `previous.issues[${index}]`;
        if (!isRecord(item)) throw new CritiqueContractError(`${context} must be an object`);
        return {
          id: requireString(item.id, "id", context, { pattern: /^[a-z0-9]{4,12}-\d{2}$/ }),
          title: text(item, "title", context, TITLE),
          change: text(item, "change", context),
          acceptance: text(item, "acceptance", context),
        };
      },
      { maxLength: 40 },
    );
  });
}

const string = (description: string): object => ({ type: "string", description });
const list = (items: object, description?: string): object => ({
  type: "array",
  items,
  ...(description === undefined ? {} : { description }),
});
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
const EVIDENCE_SCHEMA = list(string("Capture ID"), "Capture IDs that show this");
const GUIDELINE_SCHEMA = string("Guideline ID, if one applies");

/** JSON Schemas for the submission tools. The parsers above remain the authority. */
export const REVIEW_SCHEMA = shape({
  summary: string("First impression and overall judgment, in your persona's voice"),
  scores: SCORES_SCHEMA,
  findings: list(
    shape(
      {
        title: string("The problem in one line"),
        area: choice(AREAS),
        severity: choice(SEVERITIES),
        evidence: EVIDENCE_SCHEMA,
        observation: string("What you saw or did, precisely"),
        impact: string("What it costs the user"),
        recommendation: string("The change you would make"),
        guideline: GUIDELINE_SCHEMA,
      },
      ["guideline"],
    ),
  ),
  strengths: list(shape({ title: string("What to protect"), evidence: EVIDENCE_SCHEMA })),
  untested: list(string("Something you could not check")),
});

export const DIRECTION_SCHEMA = shape({
  verdict: choice(VERDICTS),
  thesis: string("The design direction that ties the decisions together"),
  scores: SCORES_SCHEMA,
  issues: list(
    shape(
      {
        title: string("The issue in one line"),
        area: choice(AREAS),
        severity: choice(SEVERITIES),
        priority: choice(PRIORITIES),
        confidence: choice(CONFIDENCES),
        candidates: list(string("Candidate ID"), "Candidates merged here; may be empty"),
        evidence: EVIDENCE_SCHEMA,
        rootCause: string("The shared cause behind the symptoms"),
        change: string("The design change, specific enough to build"),
        acceptance: string("An observable check that proves it is fixed"),
        guideline: GUIDELINE_SCHEMA,
      },
      ["guideline"],
    ),
  ),
  rejected: list(shape({ candidates: list(string("Candidate ID")), reason: string("Why") })),
  keep: list(string("Something that already works and must survive the changes")),
  signatureMoves: list(
    shape({ title: string("Name"), description: string("What it is and why it belongs here") }),
  ),
  recheck: list(
    shape({
      issueId: string("ID of an earlier issue"),
      status: choice(RECHECK_STATUSES),
      evidence: EVIDENCE_SCHEMA,
      note: string("What you saw"),
    }),
  ),
});
