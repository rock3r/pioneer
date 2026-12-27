import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerManagedTempPaths } from "../../test/support/temp-dir.js";
import type { UiCapture, UiDriver, UiElement } from "./driver.js";
import { encodePng } from "./png.js";
import { CritiqueSession } from "./session.js";

const { createTempDir } = registerManagedTempPaths();

const element = (extra: Partial<UiElement>): UiElement => ({
  role: "button",
  name: "Save",
  bounds: { x: 20, y: 20, width: 30, height: 30 },
  interactive: true,
  states: [],
  ...extra,
});

function fakeDriver(overrides: Partial<UiCapture> = {}) {
  const calls: unknown[][] = [];
  const log =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
    };
  const driver: UiDriver = {
    platform: "android",
    description: "fake",
    capabilities: {
      appearance: true,
      textScale: true,
      viewports: [],
      reducedMotion: true,
      back: true,
      motion: true,
    },
    launch: log("launch"),
    capture: async () => ({
      png: encodePng({ width: 200, height: 400, data: Buffer.alloc(200 * 400 * 4) }),
      size: { width: 100, height: 200 },
      elements: [element({})],
      notes: [],
      ...overrides,
    }),
    tap: log("tap"),
    type: log("type"),
    key: log("key"),
    scroll: log("scroll"),
    swipe: log("swipe"),
    back: log("back"),
    configure: log("configure"),
    record: async (action) => {
      await action();
      return [0, 50, 100].map((atMs, index) => ({
        atMs,
        image: { width: 4, height: 4, data: Buffer.alloc(64, index === 0 ? 0 : 200) },
      }));
    },
    close: log("close"),
  };
  return { calls, driver };
}

async function session(
  driver: UiDriver,
  extra: Partial<ConstructorParameters<typeof CritiqueSession>[0]> = {},
) {
  const evidenceDir = await createTempDir("ui-critique-session-");
  return {
    evidenceDir,
    session: new CritiqueSession({
      driver,
      evidenceDir,
      id: "visual",
      materials: new Map([["DESIGN.md", { kind: "text", text: "Use teal." }]]),
      settleMs: 0,
      submit: () => {},
      targetSize: () => 48,
      ...extra,
    }),
  };
}

describe("critique session", () => {
  it("captures evidence, resolves refs and reports measured facts", async () => {
    const { calls, driver } = fakeDriver();
    const { evidenceDir, session: subject } = await session(driver);
    const seen = await subject.call("look", {});
    expect(seen.text).toContain("visual-01");
    expect(seen.text).toContain('e1 button "Save"');
    expect(seen.text).toMatch(/smaller than 48.*e1/);
    expect(seen.image).toBeDefined();
    await subject.call("tap", { ref: "e1" });
    expect(calls).toContainEqual([
      "tap",
      expect.objectContaining({ point: { x: 35, y: 35 } }),
      undefined,
    ]);
    expect((await readdir(evidenceDir)).sort()).toEqual(["visual-01.png", "visual-02.png"]);
    expect([...subject.evidence.keys()]).toEqual(["visual-01", "visual-02"]);
  });

  it("returns mistakes to the model instead of failing the run", async () => {
    const { calls, driver } = fakeDriver();
    const { session: subject } = await session(driver);
    expect((await subject.call("tap", { ref: "e1" })).isError).toBe(true);
    await subject.call("look", {});
    expect((await subject.call("tap", { ref: "e99" })).text).toContain("e99");
    expect((await subject.call("tap", { x: 500, y: 5 })).isError).toBe(true);
    expect((await subject.call("rm", {})).isError).toBe(true);
    expect((await subject.call("read_material", { name: "../secret" })).isError).toBe(true);
    expect(calls.filter(([name]) => name === "tap")).toHaveLength(0);
  });

  it("never sends pixels of another app", async () => {
    const { driver } = fakeDriver({ outsideApp: true, notes: ["com.bank is in front"] });
    const { evidenceDir, session: subject } = await session(driver);
    const seen = await subject.call("look", {});
    expect(seen.image).toBeUndefined();
    expect(seen.text).toContain("com.bank");
    expect(await readdir(evidenceDir)).toEqual([]);
  });

  it("does not record while another app is in front", async () => {
    const { calls, driver } = fakeDriver({ outsideApp: true, notes: ["com.bank is in front"] });
    const { session: subject } = await session(driver);
    await subject.call("look", {});
    const reply = await subject.call("go_back", { record: true });
    expect(reply.isError).toBe(true);
    expect(calls.filter(([name]) => name === "back")).toHaveLength(0);
  });

  it("measures motion on request", async () => {
    const { driver } = fakeDriver();
    const { session: subject } = await session(driver);
    await subject.call("look", {});
    const seen = await subject.call("tap", { ref: "e1", record: true });
    expect(seen.text).toMatch(/about 33 ms/);
    expect([...subject.evidence.values()].map((entry) => entry.kind)).toContain("motion");
  });

  it("stops handing out images at the budget", async () => {
    const { driver } = fakeDriver();
    const { session: subject } = await session(driver, { maximumImageBytes: 1 });
    await subject.call("look", {});
    const next = await subject.call("look", {});
    expect(next.isError).toBe(true);
    expect(next.text).toMatch(/submit/i);
  });

  it("asks for the submission while there is still time to make it", async () => {
    const { driver } = fakeDriver();
    const { session: subject } = await session(driver, { exploreMs: 0 });
    const reply = await subject.call("look", {});
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/submit/i);
  });

  it("requires real use of the app and returns contract errors for repair", async () => {
    const { driver } = fakeDriver();
    let accepted: unknown;
    const steps: object[] = [];
    const { session: subject } = await session(driver, {
      minimumCaptures: 2,
      onStep: (step) => steps.push(step),
      submit: (value) => {
        if (value.ok !== true) throw new Error("ok must be true");
        accepted = value;
      },
    });
    await subject.call("look", {});
    expect((await subject.call("submit", { ok: true })).text).toMatch(/at least 2/);
    await subject.call("look", {});
    expect((await subject.call("submit", { ok: false })).text).toContain("ok must be true");
    expect((await subject.call("submit", { ok: true })).isError).toBe(false);
    expect(accepted).toEqual({ ok: true });
    expect(steps).toContainEqual(
      expect.objectContaining({ tool: "submit", ok: false, error: "ok must be true" }),
    );
    expect(steps.at(-1)).not.toHaveProperty("error");
    expect((await subject.call("look", {})).isError).toBe(true);
  });

  it("opens listed situations, warns before the budget ends and keeps reading free", async () => {
    const { driver } = fakeDriver();
    const starts: unknown[] = [];
    const { session: subject } = await session(
      {
        ...driver,
        launch: async (start) => {
          starts.push(start);
        },
      },
      {
        maximumCalls: 2,
        situations: [{ id: "s1", text: "Offline", arguments: ["--offline"] }],
      },
    );
    expect((await subject.call("open_situation", { id: "s7" })).text).toContain("s1");
    const seen = await subject.call("open_situation", { id: "s1" });
    expect(starts).toEqual([{ fresh: true, arguments: ["--offline"] }]);
    expect(seen.text).toMatch(/0 calls left/);
    expect((await subject.call("look", {})).isError).toBe(true);
    expect((await subject.call("read_material", { name: "DESIGN.md" })).text).toContain("teal");
  });

  it("shows a pairing link whole but shortens long prose", async () => {
    const { driver } = fakeDriver();
    const link = `headroom://pair?${"a1b2".repeat(80)}`;
    const element = {
      role: "StaticText",
      bounds: { x: 0, y: 0, width: 100, height: 20 },
      interactive: false,
      states: [],
    };
    const { session: subject } = await session({
      ...driver,
      capture: async () => ({
        ...(await driver.capture()),
        elements: [
          { ...element, name: link },
          { ...element, name: "word ".repeat(80) },
        ],
      }),
    });
    const { text } = await subject.call("look", {});
    expect(text).toContain(link);
    expect(text).not.toContain("word ".repeat(40));
  });

  it("says which situation a relaunch keeps, and offers an ordinary start", async () => {
    const { calls, driver } = fakeDriver();
    const steps: object[] = [];
    const { session: subject } = await session(driver, {
      situations: [{ id: "s1", text: "Offline", arguments: ["--offline"] }],
      onStep: (step) => steps.push(step),
    });
    expect((await subject.call("relaunch", {})).text).not.toContain("situation");
    await subject.call("open_situation", { id: "s1" });
    expect((await subject.call("relaunch", {})).text).toMatch(/still in situation s1.*normal/);
    await subject.call("open_situation", { id: "normal" });
    expect(calls.at(-1)).toEqual(["launch", { fresh: true, arguments: [] }]);
    await subject.call("tap", { ref: "e1" });
    expect(steps.at(-1)).toMatchObject({ tool: "tap", target: "button Save" });
  });

  it("reads a log again each time", async () => {
    const { driver } = fakeDriver();
    const file = path.join(await createTempDir("ui-critique-log-"), "hub.log");
    await writeFile(file, "code 1");
    const { session: subject } = await session(driver, {
      materials: new Map([["hub.log", { kind: "log", file }]]),
    });
    expect((await subject.call("read_material", { name: "hub.log" })).text).toContain("code 1");
    await writeFile(file, `${"old line\n".repeat(20_000)}code 2`);
    const { text } = await subject.call("read_material", { name: "hub.log" });
    expect(text).toContain("code 2");
    expect(text.length).toBeLessThan(100_000);
  });
});
