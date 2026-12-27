import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerManagedTempPaths } from "../../test/support/temp-dir.js";
import type { UiDriver, UiDriverSource } from "./driver.js";
import { encodePng } from "./png.js";
import { type CritiqueActor, runUiCritique } from "./runner.js";

const { createTempDir } = registerManagedTempPaths();
const scores = {
  visual: 3,
  motion: null,
  usability: 3,
  content: 3,
  accessibility: 3,
  platform: 3,
  adaptivity: null,
};

function source(concurrent = false) {
  const state = { open: 0, peak: 0, closed: 0 };
  const nothing = async (): Promise<void> => {};
  const value: UiDriverSource = {
    concurrent,
    open: async () => {
      state.open += 1;
      state.peak = Math.max(state.peak, state.open);
      const driver: UiDriver = {
        platform: "web",
        description: "fake app",
        capabilities: {
          appearance: true,
          textScale: true,
          viewports: [],
          reducedMotion: true,
          back: true,
          motion: false,
        },
        launch: nothing,
        capture: async () => ({
          png: encodePng({ width: 10, height: 20, data: Buffer.alloc(800) }),
          size: { width: 10, height: 20 },
          elements: [],
          notes: [],
        }),
        tap: nothing,
        type: nothing,
        key: nothing,
        scroll: nothing,
        swipe: nothing,
        back: nothing,
        configure: nothing,
        record: async () => [],
        close: async () => {
          state.open -= 1;
          state.closed += 1;
        },
      };
      return driver;
    },
  };
  return { state, value };
}

const situationIds = (prompt: string, after: string): string[] => {
  const start = prompt.indexOf(after);
  const section = start < 0 ? "" : (prompt.slice(start).split("\n\n")[0] ?? "");
  return [...section.matchAll(/^- (s\d+):/gm)].map((match) => match[1] ?? "");
};

const actor =
  (options: { fail?: string; directorFails?: boolean } = {}): CritiqueActor =>
  async ({ seat, prompt, call }) => {
    if (seat.id === options.fail) throw new Error("[REVIEW_ASSISTANT_FAILED] quota");
    await call("look", {});
    await call("look", {});
    await call("look", {});
    if (seat.role === "reviewer") {
      const reply = await call("submit", {
        summary: "Fine.",
        scores,
        screens: [{ name: "Home", score: 3, note: "ok", evidence: [`${seat.id}-01`] }],
        coverage: situationIds(prompt, "yours alone").map((id) => ({
          id,
          status: id === "s2" ? "blocked" : "covered",
          evidence: id === "s2" ? [] : [`${seat.id}-01`],
          note: "n",
        })),
        unreached: [],
        findings: [
          {
            title: `Problem from ${seat.id}`,
            area: "visual",
            severity: "major",
            evidence: [`${seat.id}-01`],
            observation: "o",
            impact: "i",
            recommendation: "r",
          },
        ],
        strengths: [],
        untested: [],
      });
      expect(reply.isError, reply.text).toBe(false);
      return;
    }
    if (options.directorFails) return;
    const candidates = [...new Set(prompt.match(/\b[a-z]+-f\d+\b/g))];
    const earlier = [...new Set(prompt.match(/\babc123-\d{2}\b/g))];
    const reply = await call("submit", {
      verdict: "refine",
      thesis: "One clear action.",
      scores,
      screens: [{ name: "Home | menu", score: 2, note: "Weak.", evidence: ["director-01"] }],
      coverage: situationIds(prompt, "No reviewer fully covered").map((id) => ({
        id,
        status: "blocked",
        evidence: [],
        note: "The menu did not open.",
      })),
      unreached: [{ name: "Settings", reason: "Opened behind another window." }],
      missing: [{ title: "A signature", description: "Give it one." }],
      issues: [
        {
          title: "Weak <b>hierarchy</b>",
          area: "visual",
          severity: "major",
          priority: "must-fix",
          confidence: "confirmed",
          candidates,
          evidence: ["director-01", "visual-01"],
          rootCause: "No scale.",
          change: "Add a scale.",
          acceptance: "Title is largest.",
        },
      ],
      rejected: [],
      keep: [],
      signatureMoves: [],
      recheck: earlier.map((issueId) => ({
        issueId,
        status: "fixed",
        evidence: ["director-01"],
        note: "Seen.",
      })),
    });
    expect(reply.isError, reply.text).toBe(false);
  };

async function request(overrides: object = {}) {
  const root = await createTempDir("ui-critique-run-");
  return {
    outputDir: path.join(root, "out"),
    models: ["a/one", "b/two"],
    directorModel: "c/three",
    panel: ["visual", "newcomer"],
    tasks: [],
    avoid: [],
    materials: new Map(),
    settleMs: 0,
    ...overrides,
  };
}

describe("runUiCritique", () => {
  it("runs the panel on one device in turn and writes a result an agent can act on", async () => {
    const { state, value } = source();
    const options = await request();
    const result = await runUiCritique({ ...options, source: value, actor: actor() });
    expect(result.status).toBe("complete");
    expect(result.seats.map(({ id, model }) => [id, model])).toEqual([
      ["visual", "a/one"],
      ["newcomer", "b/two"],
      ["director", "c/three"],
    ]);
    expect(state).toEqual({ open: 0, peak: 1, closed: 3 });
    expect(result.issues[0]?.id).toMatch(/^[a-f0-9]{6}-01$/);
    expect(result.issues[0]?.raisedBy).toEqual(["visual", "newcomer"]);
    const stored = JSON.parse(await readFile(path.join(options.outputDir, "result.json"), "utf8"));
    expect(stored.schemaVersion).toBe("pioneer-ui-critique-result/v1");
    const report = await readFile(path.join(options.outputDir, "report.md"), "utf8");
    expect(report).toContain("Add a scale.");
    expect(report).toContain("](evidence/visual-01.png)");
    expect(report).not.toContain("<b>");
  });

  it("runs seats in parallel when each can have its own instance", async () => {
    const { state, value } = source(true);
    await runUiCritique({ ...(await request()), source: value, actor: actor() });
    expect(state.peak).toBe(2);
  });

  it("reports a missing seat as partial and an absent decision as incomplete", async () => {
    const partial = await runUiCritique({
      ...(await request()),
      source: source().value,
      actor: actor({ fail: "newcomer" }),
    });
    expect(partial.status).toBe("partial");
    expect(partial.seats.find(({ id }) => id === "newcomer")?.error).toContain("quota");

    const { state, value } = source();
    const incomplete = await runUiCritique({
      ...(await request()),
      source: value,
      actor: actor({ directorFails: true }),
    });
    expect(incomplete.status).toBe("incomplete");
    expect(incomplete.verdict).toBeNull();
    expect(incomplete.candidates).toHaveLength(2);
    expect(state.open).toBe(0);
  });

  it("divides situations between seats and reports what nobody saw first", async () => {
    const prompts = new Map<string, string>();
    const play = actor();
    const options = await request({
      panel: ["visual", "newcomer", "platform"],
      situations: ["Offline", "Setup failed", "No phone"].map((text) => ({ text, arguments: [] })),
      knownFaults: ["The clock is stuck"],
    });
    const result = await runUiCritique({
      ...options,
      source: source().value,
      actor: async (call) => {
        prompts.set(call.seat.id, call.prompt);
        await play(call);
      },
    });
    expect(result.coverage.map(({ id, status, seat }) => [id, status, seat])).toEqual([
      ["s1", "covered", "visual"],
      ["s2", "blocked", "director"],
      ["s3", "covered", "visual"],
    ]);
    expect(prompts.get("newcomer")).not.toContain("Setup failed");
    for (const prompt of prompts.values()) expect(prompt).toContain("The clock is stuck");
    const report = await readFile(path.join(options.outputDir, "report.md"), "utf8");
    const gaps = report.indexOf("## Not reviewed");
    expect(gaps).toBeGreaterThan(0);
    expect(gaps).toBeLessThan(report.indexOf("## Must fix"));
    expect(report.slice(gaps, gaps + 400)).toMatch(/Settings[\s\S]*Setup failed/);
    expect(report).toContain("## What to add");
    expect(report).toContain("| Home \\| menu | 2 |");
  });

  it("carries earlier issues into the recheck", async () => {
    const result = await runUiCritique({
      ...(await request()),
      source: source().value,
      actor: actor(),
      previous: [{ id: "abc123-01", title: "t", change: "c", acceptance: "a" }],
    });
    expect(result.recheck).toEqual([expect.objectContaining({ issueId: "abc123-01" })]);
  });

  it("keeps an accepted decision when the model fails afterwards", async () => {
    const play = actor();
    const result = await runUiCritique({
      ...(await request()),
      source: source().value,
      actor: async (call) => {
        await play(call);
        throw new Error("[REVIEW_ASSISTANT_FAILED] quota");
      },
    });
    expect(result.status).toBe("complete");
    expect(result.warnings.join(" ")).toContain("quota");
  });

  it("does not start another seat on a device it could not restore", async () => {
    const { value } = source();
    let opened = 0;
    const result = await runUiCritique({
      ...(await request()),
      actor: actor(),
      source: {
        ...value,
        open: async () => {
          opened += 1;
          const driver = await value.open();
          return {
            ...driver,
            close: async () => {
              throw new Error("[UI_CRITIQUE_RESTORE_FAILED] font_scale");
            },
          };
        },
      },
    });
    expect(opened).toBe(1);
    expect(result.status).toBe("incomplete");
    expect(result.warnings.join(" ")).toContain("font_scale");
  }, 20_000);

  it("stops and releases the app when cancelled", async () => {
    const { state, value } = source();
    const controller = new AbortController();
    await expect(
      runUiCritique({
        ...(await request()),
        source: value,
        signal: controller.signal,
        actor: async () => {
          controller.abort();
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow(/UI_CRITIQUE_CANCELLED/);
    expect(state.open).toBe(0);
  });
});
