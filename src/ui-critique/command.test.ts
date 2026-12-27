import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerManagedTempPaths } from "../../test/support/temp-dir.js";
import { critiqueExitCode, loadMaterials, parseCritiqueArgs } from "./command.js";

const { createTempDir } = registerManagedTempPaths();
const base = ["--target", "http://localhost:3000", "--model", "a/one"];

describe("ui-critique arguments", () => {
  it("defaults to the full panel and reuses the first model for the director", () => {
    const parsed = parseCritiqueArgs(base);
    expect(parsed.panel).toHaveLength(7);
    expect(parsed.directorModel).toBe("a/one");
    expect(parsed.models).toEqual(["a/one"]);
  });

  it("reads repeated options and a named panel", () => {
    const parsed = parseCritiqueArgs([
      ...base,
      "--model",
      "b/two",
      "--director-model",
      "c/three",
      "--panel",
      "visual,accessibility",
      "--task",
      "Add a note",
      "--avoid",
      "Billing",
    ]);
    expect(parsed).toMatchObject({
      models: ["a/one", "b/two"],
      directorModel: "c/three",
      panel: ["visual", "accessibility"],
      tasks: ["Add a note"],
      avoid: ["Billing"],
    });
    expect(parseCritiqueArgs([...base, "--panel", "quick"]).panel).toHaveLength(3);
  });

  it.each([
    [["--model", "a/one"]],
    [["--target", "http://x"]],
    [[...base, "--panel", "nobody"]],
    [[...base, "--timeout-minutes", "0"]],
    [[...base, "--wat"]],
    [[...base, "--task"]],
  ])("rejects %j", (args) => {
    expect(() => parseCritiqueArgs(args)).toThrow(/Usage/);
  });
});

describe("materials", () => {
  it("collects design documents and references, and refuses unsupported files", async () => {
    const root = await createTempDir("ui-critique-materials-");
    await writeFile(path.join(root, "DESIGN.md"), "Teal.");
    await mkdir(path.join(root, "refs"));
    const image = path.join(root, "refs", "a.png");
    await writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const materials = await loadMaterials(root, [image]);
    expect([...materials.keys()]).toEqual(["DESIGN.md", "a.png"]);
    const secret = path.join(root, ".env");
    await writeFile(secret, "KEY=1");
    await expect(loadMaterials(root, [secret])).rejects.toThrow(/UI_CRITIQUE_MATERIAL_INVALID/);
  });
});

describe("project documents", () => {
  it("does not follow a link out of the project", async () => {
    const root = await createTempDir("ui-critique-links-");
    const project = path.join(root, "project");
    await mkdir(project);
    await writeFile(path.join(root, "secret"), "key");
    await symlink(path.join(root, "secret"), path.join(project, "DESIGN.md"));
    await expect(loadMaterials(project, [])).rejects.toThrow(/outside the project/);
  });
});

describe("exit codes", () => {
  it("separates a finished critique from work to do and from a missing decision", () => {
    expect(critiqueExitCode({ status: "complete", verdict: "ship" })).toBe(0);
    expect(critiqueExitCode({ status: "complete", verdict: "refine" })).toBe(1);
    expect(critiqueExitCode({ status: "partial", verdict: "ship" })).toBe(3);
    expect(critiqueExitCode({ status: "incomplete", verdict: null })).toBe(3);
  });
});

it("accepts launch arguments that start with a dash", () => {
  const parsed = parseCritiqueArgs([
    ...["--target", "macos:app.test", "--model", "a/b"],
    ...["--app-arg", "--demo", "--app-arg", "-Size"],
  ]);
  expect(parsed.appArguments).toEqual(["--demo", "-Size"]);
});

it("reads two targets, and ties launch arguments to the situation before them", () => {
  const base = ["--target", "macos:app.test", "--model", "a/b"];
  const parsed = parseCritiqueArgs([
    ...[...base, "--target", "android:app.test", "--reset-data"],
    ...["--situation", "Offline", "--situation-arg", "--state", "--situation-arg", "offline"],
    ...["--situation", "No phone", "--known-fault", "Clock is stuck"],
  ]);
  expect(parsed.targets).toHaveLength(2);
  expect(parsed.resetData).toBe(true);
  expect(parsed.situations).toEqual([
    { text: "Offline", arguments: ["--state", "offline"] },
    { text: "No phone", arguments: [] },
  ]);
  expect(() => parseCritiqueArgs([...base, "--situation-arg", "--x"])).toThrow(/must follow/);
});

it("reads a log, a reset command and an earlier run", () => {
  const base = ["--target", "macos:app.test", "--model", "a/b"];
  const parsed = parseCritiqueArgs([
    ...[...base, "--log", "hub.log", "--reset-command", "/tmp/reset", "--continue", "old"],
  ]);
  expect(parsed).toMatchObject({ logs: ["hub.log"], resetCommand: "/tmp/reset", continue: "old" });
  expect(() => parseCritiqueArgs([...base, "--reset-command", "reset"])).toThrow(/absolute/);
});
