import { describe, expect, it } from "vitest";
import {
  DIRECTION_SCHEMA,
  type DirectionRules,
  parseDirection,
  parsePreviousCritique,
  parseReview,
  REVIEW_SCHEMA,
} from "./contract.js";

const GUIDELINES = new Set(["ios.reach"]);
const finding = {
  guideline: "ios.reach",
  title: "Save is hard to find",
  area: "usability",
  severity: "major",
  evidence: ["visual-01"],
  observation: "Save sits below the fold.",
  impact: "People lose edits.",
  recommendation: "Move Save to the top bar.",
};
const scores = {
  visual: 3,
  motion: null,
  usability: 3,
  content: 4,
  accessibility: 2,
  platform: 3,
  adaptivity: null,
};
const screens = [{ name: "Editor", score: 3, note: "Plain.", evidence: ["visual-01"] }];
const review = {
  summary: "Calm, but slow to use.",
  scores,
  screens,
  coverage: [],
  unreached: [],
  findings: [finding],
  strengths: [{ title: "Clear type", evidence: ["visual-01"] }],
  untested: [],
};
const issue = {
  title: "Save is hidden",
  area: "usability",
  severity: "major",
  priority: "must-fix",
  confidence: "confirmed",
  kind: "defect",
  candidates: ["visual-f1"],
  evidence: ["director-01"],
  rootCause: "Actions live in content.",
  change: "Put Save in the top bar.",
  acceptance: "Save is visible without scrolling at 200% text.",
};
const direction = {
  verdict: "refine",
  thesis: "One clear action per screen.",
  scores,
  screens,
  coverage: [],
  unreached: [],
  missing: [{ title: "A point of view", description: "Show the last note at launch." }],
  issues: [issue],
  rejected: [{ candidates: ["visual-f2"], reason: "Fixture data." }],
  keep: ["Type scale"],
  signatureMoves: [],
  recheck: [],
};
const rules: DirectionRules = {
  candidateIds: new Set(["visual-f1", "visual-f2"]),
  evidenceIds: new Set(["visual-01", "director-01"]),
  guidelineIds: GUIDELINES,
  previousIssueIds: new Set(),
  maximumMustFix: 1,
};

describe("reviewer contract", () => {
  it("accepts a grounded review", () => {
    expect(parseReview(review, new Set(["visual-01"]), GUIDELINES).findings).toHaveLength(1);
  });

  it("rejects evidence the reviewer never captured", () => {
    expect(() => parseReview(review, new Set(["visual-02"]), GUIDELINES)).toThrow(/visual-01/);
    const bare = { ...review, findings: [{ ...finding, evidence: [] }] };
    expect(() => parseReview(bare, new Set(["visual-01"]), GUIDELINES)).toThrow(/evidence/);
  });

  it("rejects an invented guideline", () => {
    const invented = { ...review, findings: [{ ...finding, guideline: "ios.vibes" }] };
    expect(() => parseReview(invented, new Set(["visual-01"]), GUIDELINES)).toThrow(/ios\.vibes/);
  });

  it("rejects unknown fields and out-of-range scores", () => {
    expect(() => parseReview({ ...review, extra: 1 }, new Set(["visual-01"]), GUIDELINES)).toThrow(
      /extra/,
    );
    const bad = { ...review, scores: { ...scores, visual: 9 } };
    expect(() => parseReview(bad, new Set(["visual-01"]), GUIDELINES)).toThrow(/visual/);
  });
});

describe("director contract", () => {
  it("accepts a decision that accounts for every candidate", () => {
    expect(parseDirection(direction, rules).issues[0]?.priority).toBe("must-fix");
  });

  it.each([
    ["drops a candidate", { rejected: [] }, /visual-f2/],
    [
      "uses a candidate twice",
      { rejected: [{ candidates: ["visual-f1", "visual-f2"], reason: "x" }] },
      /visual-f1/,
    ],
    ["invents a candidate", { issues: [{ ...issue, candidates: ["visual-f9"] }] }, /visual-f9/],
    ["ships with a must-fix", { verdict: "ship" }, /ship/],
    [
      "calls an unconfirmed issue a must-fix",
      { issues: [{ ...issue, confidence: "plausible" }] },
      /confirmed/,
    ],
    [
      "exceeds the must-fix cap",
      { issues: [issue, { ...issue, candidates: ["visual-f2"] }], rejected: [] },
      /must-fix/,
    ],
  ])("rejects a decision that %s", (_name, change, message) => {
    expect(() => parseDirection({ ...direction, ...change }, rules)).toThrow(message);
  });

  it("requires a result for every earlier issue", () => {
    const again = { ...rules, previousIssueIds: new Set(["ab12-01"]) };
    expect(() => parseDirection(direction, again)).toThrow(/ab12-01/);
    const checked = {
      ...direction,
      recheck: [{ issueId: "ab12-01", status: "fixed", evidence: ["director-01"], note: "Moved." }],
    };
    expect(parseDirection(checked, again).recheck[0]?.status).toBe("fixed");
    const unseen = {
      ...direction,
      recheck: [{ issueId: "ab12-01", status: "fixed", evidence: [], note: "Moved." }],
    };
    expect(() => parseDirection(unseen, again)).toThrow(/evidence/);
  });
});

function refusal(parse: () => unknown): string {
  try {
    parse();
  } catch (error) {
    return String(error);
  }
  throw new Error("the submission was accepted");
}

describe("coverage", () => {
  const known = new Set(["visual-01"]);
  const assigned = new Set(["s1", "s2"]);
  const covered = { id: "s1", status: "covered", evidence: ["visual-01"], note: "Opened it." };
  const skipped = { id: "s2", status: "skipped", evidence: [], note: "No calls left." };

  it("requires an answer for every assigned situation", () => {
    const parse = (coverage: object[]) =>
      parseReview({ ...review, coverage }, known, GUIDELINES, assigned);
    expect(parse([covered, skipped]).coverage).toHaveLength(2);
    expect(() => parse([covered])).toThrow(/s2/);
    expect(() => parse([covered, { ...skipped, id: "s9" }])).toThrow(/s9/);
    expect(() => parse([{ ...covered, evidence: [] }, skipped])).toThrow(/evidence/);
    const missed = "Did not press Try Again.";
    expect(() => parse([{ ...covered, missed }, skipped])).toThrow(/must be partly/);
    expect(parse([{ ...covered, status: "partly", missed }, skipped]).coverage[0]).toMatchObject({
      missed,
    });
  });

  it("requires a score per screen and something to add", () => {
    expect(() => parseReview({ ...review, screens: [] }, known, GUIDELINES)).toThrow(/screens/);
    const half = { ...review, screens: [{ ...screens[0], score: 2.5 }] };
    expect(() => parseReview(half, known, GUIDELINES)).toThrow(/whole number/);
    expect(() => parseDirection({ ...direction, missing: [] }, rules)).toThrow(/missing/);
  });
});

describe("refused submissions", () => {
  it("lists every problem in a review, with the limit or the allowed values", () => {
    const message = refusal(() =>
      parseReview(
        {
          ...review,
          summary: "x".repeat(1201),
          scores: { ...scores, visual: 9 },
          findings: [
            { ...finding, severity: "huge", evidence: ["visual-08", "visual-09"] },
            { ...finding, impact: "" },
            "not a finding",
          ],
        },
        new Set(["visual-01"]),
        GUIDELINES,
      ),
    );
    expect(message).toMatch(/6 problems/);
    expect(message).toMatch(/review\.summary has 1201 characters.*1200/);
    expect(message).toMatch(/scores\.visual.*1 to 5, or null/);
    expect(message).toMatch(/findings\[0\]\.severity.*blocker, major, minor, polish/);
    expect(message).toMatch(/findings\[0\]\.evidence.*visual-08, visual-09/);
    expect(message).toMatch(/findings\[1\]\.impact/);
    expect(message).toMatch(/findings\[2\] must be an object/);
  });

  it("lists candidate, priority and field problems of a decision together", () => {
    const message = refusal(() =>
      parseDirection(
        {
          ...direction,
          thesis: "",
          issues: [{ ...issue, confidence: "plausible", candidates: ["visual-f9"] }],
        },
        rules,
      ),
    );
    expect(message).toMatch(/direction\.thesis/);
    expect(message).toMatch(/confirmed/);
    expect(message).toMatch(/unknown candidate visual-f9/);
    expect(message).toMatch(/neither in an issue nor rejected: visual-f1/);
  });

  it("does not blame missing candidates on a list it could not read", () => {
    const broken = { ...direction, issues: [{ ...issue, candidates: "visual-f1" }] };
    const message = refusal(() => parseDirection(broken, rules));
    expect(message).toMatch(/issues\[0\]\.candidates must be a list/);
    expect(message).not.toMatch(/neither/);
  });

  it("keeps the reply short when almost everything is wrong", () => {
    const findings = Array.from({ length: 500 }, () => ({}));
    const message = refusal(() => parseReview({ ...review, findings }, new Set(), GUIDELINES));
    expect(message.split("\n").length).toBeLessThan(35);
    expect(message).toMatch(/500 entries.*12/);
    expect(message).toMatch(/more/);
  });

  it("tells models the limits before they submit", () => {
    expect(JSON.stringify(REVIEW_SCHEMA)).toMatch(/At most 900 characters/);
    expect(JSON.stringify(REVIEW_SCHEMA)).toMatch(/At most 12 entries/);
    expect(JSON.stringify(DIRECTION_SCHEMA)).toMatch(/At most 1200 characters/);
  });
});

describe("previous critique", () => {
  it("reads issues and rejects other documents", () => {
    const stored = {
      schemaVersion: "pioneer-ui-critique-result/v1",
      issues: [{ ...issue, id: "ab12-01" }],
    };
    expect(parsePreviousCritique(stored)).toEqual([
      expect.objectContaining({ id: "ab12-01", acceptance: issue.acceptance }),
    ]);
    expect(() => parsePreviousCritique({ schemaVersion: "other" })).toThrow(/schemaVersion/);
  });
});
