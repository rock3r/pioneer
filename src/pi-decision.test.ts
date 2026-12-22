import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DECISION_WORKER_FILES,
  parseDecisionCatalog,
  parseDecisionOutcomes,
} from "./pi-decision.js";
import { closeDecisionRuntime } from "./pi-decision-close.js";

const lines = (...records: unknown[]): string =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");
const answers = (probability: unknown) => ({ stub: { type: "bool", probability } });

describe("decision worker protocol", () => {
  it("reads the catalog and distinguishes a Pi without decision models", () => {
    const models = [{ provider: "typesafe", id: "jev-latest", available: true }];
    expect(parseDecisionCatalog(lines({ type: "catalog", models }))).toEqual(models);
    expect(parseDecisionCatalog(lines({ type: "unsupported" }))).toBeUndefined();
    expect(() => parseDecisionCatalog(lines({ type: "invalid-config" }))).toThrow(
      /^\[PI_MODELS_CONFIG_INVALID\]/,
    );
  });

  it.each([
    "",
    "not json\n",
    lines([]),
    lines({ type: "unsupported" }, { type: "unsupported" }),
    lines({ type: "catalog", models: [{ provider: "typesafe", id: "jev-latest" }] }),
    lines({
      type: "catalog",
      models: [{ provider: "typesafe", id: "jev\nopenai/fake", available: true }],
    }),
    lines({
      type: "catalog",
      models: [{ provider: "\u001b[2Jtypesafe", id: "jev-latest", available: true }],
    }),
  ])("rejects a malformed catalog %j", (stdout) => {
    expect(() => parseDecisionCatalog(stdout)).toThrow(/^\[PI_DECISION_WORKER_INVALID\]/);
  });

  it("orders outcomes by request and keeps only a valid HTTP status from a failure", () => {
    const stdout = lines(
      { type: "failure", index: 2, status: 429, message: "secret" },
      { type: "answers", index: 1, answers: answers(0.75) },
      { type: "failure", index: 0, status: "secret" },
    );
    expect(parseDecisionOutcomes(stdout, 3, ["stub"])).toEqual([
      {},
      { probabilities: { stub: 0.75 } },
      { status: 429 },
    ]);
  });

  it.each([
    ["a missing outcome", lines()],
    ["an index out of range", lines({ type: "answers", index: 1, answers: answers(0) })],
    [
      "a duplicate index",
      lines({ type: "failure", index: 0 }, { type: "answers", index: 0, answers: answers(0) }),
    ],
    ["a missing answer", lines({ type: "answers", index: 0, answers: {} })],
    ["a probability above one", lines({ type: "answers", index: 0, answers: answers(1.1) })],
    ["a text probability", lines({ type: "answers", index: 0, answers: answers("1") })],
    ["an unknown record", lines({ type: "other", index: 0, answers: answers(0) })],
  ])("rejects %s", (_name, stdout) => {
    expect(() => parseDecisionOutcomes(stdout, 1, ["stub"])).toThrow(
      /^\[PI_DECISION_WORKER_INVALID\]/,
    );
  });

  it("disposes Pi's model runtime when that API exists", async () => {
    let disposed = 0;
    await closeDecisionRuntime({
      dispose: async () => {
        disposed += 1;
      },
    });
    expect(disposed).toBe(1);
  });

  it("leaves runtimes without dispose unchanged so older Pi versions still exit", async () => {
    await expect(closeDecisionRuntime({})).resolves.toBeUndefined();
    await expect(closeDecisionRuntime(undefined)).resolves.toBeUndefined();
  });

  it("surfaces dispose failures so the worker can ignore them after a successful classify", async () => {
    await expect(
      closeDecisionRuntime({
        dispose: async () => {
          throw new Error("settlement failed");
        },
      }),
    ).rejects.toThrow("settlement failed");
  });

  it("stages every module that the sandboxed worker imports", async () => {
    const staged = new Set(DECISION_WORKER_FILES.map(([source]) => source));
    for (const source of staged) {
      const text = await readFile(
        path.join(import.meta.dirname, source.replace(/\.js$/, ".ts")),
        "utf8",
      );
      for (const match of text.matchAll(/from\s*"\.\/([^"]+\.js)"/g))
        expect(staged).toContain(match[1]);
    }
  });
});
