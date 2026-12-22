import { beforeEach, describe, expect, it, vi } from "vitest";
import { openPiDecisionRuntime, type PiDecisionRuntime } from "../pi-decision.js";
import type { DiffComment } from "./extract.js";
import { createPiCommentScorer } from "./pi.js";
import { createPiCommentBatchScorer, type PiModelType } from "./pi-batch.js";
import { COMMENT_CATEGORIES, type CommentScores } from "./providers.js";

vi.mock("../pi-decision.js", () => ({ openPiDecisionRuntime: vi.fn() }));
vi.mock("./pi.js", () => ({ assertPiCommentScoring: vi.fn(), createPiCommentScorer: vi.fn() }));

const scores = Object.fromEntries(
  COMMENT_CATEGORIES.map((category) => [category, 0.4]),
) as CommentScores;
const decision = { provider: "typesafe", id: "jev-latest", available: true };
const comments = (count: number): DiffComment[] =>
  Array.from({ length: count }, (_, index) => ({
    path: "private-path.ts",
    text: `// comment ${index}`,
    context: "start();",
    startLine: index + 1,
    endLine: index + 1,
  }));

function decisionRuntime(models = [decision]) {
  return {
    version: "1.11.0",
    models,
    classify: vi.fn<PiDecisionRuntime["classify"]>(async (_model, states) =>
      states.map(() => ({ probabilities: scores })),
    ),
    close: vi.fn(async () => {}),
  };
}

async function run(
  model: string,
  requested?: PiModelType,
  input = comments(2),
  signal?: AbortSignal,
) {
  const types: PiModelType[] = [];
  const scored = new Map<number, CommentScores>();
  const failed = new Map<number, string>();
  let error: unknown;
  try {
    await createPiCommentBatchScorer(model, requested, signal)(input, "Validate input", {
      modelType: (type) => types.push(type),
      scores: (index, value) => scored.set(index, value),
      failure: (index, value) => failed.set(index, (value as Error).message),
    });
  } catch (caught) {
    error = caught;
  }
  return { types, scored, failed, error };
}

const chat = vi.fn(async () => scores);
beforeEach(() => {
  vi.resetAllMocks();
  chat.mockResolvedValue(scores);
  vi.mocked(createPiCommentScorer).mockReturnValue(chat);
});

describe("Pi comment scoring by model type", () => {
  it("scores a decision model in bounded batches with fixed questions and one runtime", async () => {
    const runtime = decisionRuntime();
    vi.mocked(openPiDecisionRuntime).mockResolvedValue(runtime);
    const result = await run("TypeSafe/jev-latest", undefined, comments(33));
    expect(result.error).toBeUndefined();
    expect(result.types).toEqual(["decision"]);
    expect(result.scored.size).toBe(33);
    expect(openPiDecisionRuntime).toHaveBeenCalledExactlyOnceWith({
      requestedModel: "TypeSafe/jev-latest",
      network: "provider-only",
    });
    expect(runtime.classify.mock.calls.map(([, states]) => states.length)).toEqual([32, 1]);
    const [model, states, questions] = runtime.classify.mock.calls[0] ?? [];
    expect(model).toEqual(decision);
    expect(states?.[0]).toEqual({
      taskScope: "Validate input",
      comment: "// comment 0",
      context: "start();",
    });
    expect(Object.keys(questions ?? {})).toEqual([...COMMENT_CATEGORIES]);
    expect(JSON.stringify(questions)).not.toContain("comment 0");
    expect(chat).not.toHaveBeenCalled();
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("uses the named chat model when Pi has no decision model with that name", async () => {
    const runtime = decisionRuntime();
    vi.mocked(openPiDecisionRuntime).mockResolvedValueOnce(runtime);
    expect((await run("openai/chat")).types).toEqual(["chat"]);
    expect(runtime.close).toHaveBeenCalledOnce();
    vi.mocked(openPiDecisionRuntime).mockResolvedValueOnce(undefined);
    const old = await run("openai/chat");
    expect(old.types).toEqual(["chat"]);
    expect(old.scored.size).toBe(2);
  });

  it("rejects a name that matches several decision models only by letter case", async () => {
    const upper = { ...decision, id: "Jev-Latest" };
    const ambiguous = decisionRuntime([upper, decision]);
    vi.mocked(openPiDecisionRuntime).mockResolvedValue(ambiguous);
    const result = await run("typesafe/JEV-LATEST");
    expect(String(result.error)).toContain("[COMMENT_PI_DECISION_AMBIGUOUS]");
    expect(ambiguous.classify).not.toHaveBeenCalled();
    expect(createPiCommentScorer).not.toHaveBeenCalled();
    expect(ambiguous.close).toHaveBeenCalledOnce();

    const exact = decisionRuntime([upper, decision]);
    vi.mocked(openPiDecisionRuntime).mockResolvedValue(exact);
    expect((await run("typesafe/jev-latest")).types).toEqual(["decision"]);
    expect(exact.classify.mock.calls[0]?.[0]).toEqual(decision);
  });

  it("skips decision discovery when chat is explicit", async () => {
    expect((await run("typesafe/jev-latest", "chat")).types).toEqual(["chat"]);
    expect(openPiDecisionRuntime).not.toHaveBeenCalled();
  });

  it.each([
    ["no credential", undefined, [{ ...decision, available: false }], "DECISION_UNAVAILABLE"],
    ["an unknown decision model", "decision", [], "DECISION_UNKNOWN"],
    ["a Pi without decision models", "decision", undefined, "DECISION_UNSUPPORTED"],
  ] as const)("never falls back to chat with %s", async (_name, requested, models, code) => {
    const runtime = models === undefined ? undefined : decisionRuntime([...models]);
    vi.mocked(openPiDecisionRuntime).mockResolvedValue(runtime);
    const result = await run("typesafe/jev-latest", requested);
    expect(String(result.error)).toContain(`[COMMENT_PI_${code}]`);
    expect(createPiCommentScorer).not.toHaveBeenCalled();
    if (runtime !== undefined) expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("reports provider and worker failures without text from Pi or a chat retry", async () => {
    const runtime = decisionRuntime();
    runtime.classify
      .mockResolvedValueOnce([
        { status: 401 },
        { probabilities: scores },
        ...Array.from({ length: 30 }, () => ({})),
      ])
      .mockRejectedValueOnce(new Error("actor-controlled-content"));
    vi.mocked(openPiDecisionRuntime).mockResolvedValue(runtime);
    const result = await run("typesafe/jev-latest", undefined, comments(33));
    expect(result.error).toBeUndefined();
    expect([...result.scored.keys()]).toEqual([1]);
    expect(result.failed.get(0)).toMatch(/^\[COMMENT_PI_DECISION_FAILED\] HTTP 401\./);
    expect(result.failed.get(2)).toMatch(/^\[COMMENT_PI_DECISION_FAILED\]/);
    expect(result.failed.get(32)).toMatch(/^\[COMMENT_PI_TRANSPORT_FAILED\]/);
    expect([...result.failed.values()].join()).not.toContain("actor-controlled-content");
    expect(createPiCommentScorer).not.toHaveBeenCalled();
  });

  it("keeps completed batches, stops and cleans up on interruption", async () => {
    const controller = new AbortController();
    const interruption = new Error("[COMMENT_PI_INTERRUPTED] Pi scoring stopped on SIGINT.");
    const runtime = decisionRuntime();
    runtime.classify
      .mockResolvedValueOnce(Array.from({ length: 32 }, () => ({ probabilities: scores })))
      .mockImplementationOnce(async () => {
        controller.abort(interruption);
        throw interruption;
      });
    vi.mocked(openPiDecisionRuntime).mockResolvedValue(runtime);
    const result = await run("typesafe/jev-latest", undefined, comments(80), controller.signal);
    expect(result.error).toBe(interruption);
    expect(result.scored.size).toBe(32);
    expect(result.failed.size).toBe(0);
    expect(runtime.classify).toHaveBeenCalledTimes(2);
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("reports a fixed readiness diagnostic and starts nothing without comments", async () => {
    vi.mocked(openPiDecisionRuntime).mockRejectedValue(new Error("actor-controlled-content"));
    expect((await run("typesafe/jev-latest", undefined, [])).error).toBeUndefined();
    expect(openPiDecisionRuntime).not.toHaveBeenCalled();
    const { error } = await run("typesafe/jev-latest");
    expect(String(error)).toContain("[COMMENT_PI_READINESS_FAILED]");
    expect(String(error)).not.toContain("actor-controlled-content");
  });
});
