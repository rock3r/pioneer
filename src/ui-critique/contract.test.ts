import { describe, expect, it } from "vitest";
import {
  type DirectionRules,
  parseDirection,
  parsePreviousCritique,
  parseReview,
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
const review = {
  summary: "Calm, but slow to use.",
  scores,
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
