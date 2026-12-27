import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { CommandRunner } from "./driver.js";
import { createMacosDriver, parseMacosNodes } from "./macos-driver.js";

const node = (extra: object) => ({
  path: "w0.0",
  role: "AXGroup",
  subrole: "",
  label: "",
  frame: { x: 110, y: 120, width: 80, height: 24 },
  actions: [],
  enabled: true,
  focused: false,
  selected: false,
  ...extra,
});
const frame = { x: 100, y: 100, width: 400, height: 300 };

describe("macOS elements", () => {
  it("names rows by their text and hides window buttons, layout groups and off-screen rows", () => {
    const elements = parseMacosNodes(
      [
        node({}),
        node({ role: "AXButton", subrole: "AXCloseButton", actions: ["AXPress"] }),
        node({ path: "w0.1", role: "AXRow", selectable: true }),
        node({ path: "w0.1.0", role: "AXStaticText", value: "Claude" }),
        node({ path: "w0.2", role: "AXButton", frame: { x: 110, y: 900, width: 9, height: 9 } }),
      ],
      frame,
    );
    expect(elements.map(({ role, name }) => [role, name])).toEqual([
      ["Row", "Claude"],
      ["StaticText", "Claude"],
    ]);
    expect(elements[0]?.bounds).toEqual({ x: 10, y: 20, width: 80, height: 24 });
  });

  it("reports check and password state without calling a password unnamed text", () => {
    const elements = parseMacosNodes(
      [
        node({ role: "AXCheckBox", label: "Alerts", value: 1 }),
        node({ role: "AXTextField", subrole: "AXSecureTextField" }),
        node({ role: "AXSlider", label: "Level", value: 20 }),
      ],
      frame,
    );
    expect(elements.map(({ states }) => states)).toEqual([
      ["checked"],
      ["password", "unlabelled"],
      [],
    ]);
    expect(elements[2]?.value).toBe("20");
  });
});

function fake(replies: Record<string, (args: readonly string[]) => object>) {
  const calls: string[] = [];
  const run: CommandRunner = async (executable, args) => {
    if (executable === "xcrun") return Buffer.from("");
    calls.push(args.join(" "));
    const command = args[0] ?? "";
    if (command === "capture") await writeFile(String(args[args.indexOf("--out") + 1]), "png");
    return Buffer.from(JSON.stringify(replies[command]?.(args) ?? {}));
  };
  return { calls, run };
}
const launched = { pid: 7, bundle: "app.test", running: true, window: true, statusItem: false };
const statusItem = node({ path: "s", role: "AXMenuBarItem", label: "42%" });

describe("macOS driver", () => {
  it("opens the menu bar item when nothing else is open", async () => {
    let open = false;
    const { calls, run } = fake({
      launch: () => ({ ...launched, window: false, statusItem: true }),
      press: () => {
        open = true;
        return { done: true };
      },
      capture: () => ({ windows: open ? 1 : 0, frame, statusItem, nodes: [], commands: [] }),
    });
    const driver = await createMacosDriver({ app: "app.test", run });
    await driver.launch();
    const capture = await driver.capture();
    expect(capture.notes.join(" ")).toContain("menu bar item");
    expect(capture.elements[0]).toMatchObject({ role: "MenuBarItem", name: "42%" });
    await driver.close();
    expect(calls).toContain(
      "press --pid 7 --bundle app.test --path s --role AXMenuBarItem --label 42%",
    );
    expect(calls.at(-1)).toBe("quit --pid 7 --bundle app.test");
  }, 10_000);

  it("explains a hidden menu bar item and quits the copy it started", async () => {
    const { calls, run } = fake({ launch: () => ({ ...launched, window: false }) });
    const driver = await createMacosDriver({ app: "app.test", run });
    await expect(driver.launch()).rejects.toThrow(/menu bar item is missing or hidden/);
    expect(calls.at(-1)).toMatch(/^quit --pid 7/);
    await driver.close();
  });

  it("never uses the real pointer unless allowed", async () => {
    for (const allowRealInput of [false, true]) {
      const { calls, run } = fake({
        launch: () => launched,
        capture: () => ({ windows: 1, frame, nodes: [], commands: [] }),
      });
      const driver = await createMacosDriver({ app: "app.test", run, allowRealInput });
      await driver.launch();
      await driver.capture();
      const tapped = driver.tap({ point: { x: 5, y: 6 } });
      if (allowRealInput) await tapped;
      else await expect(tapped).rejects.toThrow(/UI_CRITIQUE_UNSUPPORTED/);
      expect(calls.some((call) => call.startsWith("pointer"))).toBe(allowRealInput);
      if (allowRealInput) expect(calls.at(-1)).toContain("--x 105 --y 106 --duration 60");
      await driver.close();
    }
  }, 10_000);

  it("passes launch arguments, moves sliders by value and restores the window size", async () => {
    const { calls, run } = fake({
      launch: () => launched,
      resize: () => ({ window: "main", previous: { x: 0, y: 0, width: 520, height: 420 } }),
      capture: () => ({
        windows: 1,
        frame,
        commands: [],
        nodes: [node({ role: "AXSlider", label: "Level", value: 20 })],
      }),
    });
    const driver = await createMacosDriver({ app: "app.test", arguments: ["--demo"], run });
    await driver.launch();
    await driver.capture();
    await driver.swipe({ x: 20, y: 30 }, { x: 50, y: 30 }, 200);
    expect(calls.at(-1)).toContain("--fraction 0.5");
    await driver.configure({ viewport: "compact" });
    expect(calls).toContain("launch --app app.test -- --demo");
    await driver.close();
    expect(calls.at(-2)).toContain(
      "resize --pid 7 --bundle app.test --window main --width 520 --height 420",
    );
  }, 10_000);

  const resizable = (reopens: boolean) => {
    let open = true;
    return fake({
      launch: () => {
        open = reopens;
        return launched;
      },
      resize: (args) => {
        if (args.includes("--window") && !open) throw new Error("no window");
        return { window: "Licences", previous: { x: 0, y: 0, width: 520, height: 420 } };
      },
      press: () => {
        open = false;
        return { done: true };
      },
    });
  };
  const close = {
    point: { x: 1, y: 1 },
    element: parseMacosNodes([node({ role: "AXButton" })], frame)[0],
  };

  it("reopens the app to restore a window that was closed", async () => {
    const { calls, run } = resizable(true);
    const driver = await createMacosDriver({ app: "app.test", run });
    await driver.launch();
    await driver.configure({ viewport: "compact" });
    await driver.tap(close as never);
    await driver.close();
    expect(calls.filter((call) => call.startsWith("launch"))).toHaveLength(2);
    expect(calls.at(-2)).toContain("--window Licences --width 520 --height 420");
    expect(calls.at(-1)).toMatch(/^quit/);
  }, 10_000);

  it("names a window it could not restore, without the error that stops the run", async () => {
    const { calls, run } = resizable(false);
    const driver = await createMacosDriver({ app: "app.test", run });
    await driver.launch();
    await driver.configure({ viewport: "compact" });
    await driver.tap(close as never);
    await expect(driver.close()).rejects.toThrow(/UI_CRITIQUE_WINDOW_SIZE_CHANGED.*Licences/);
    expect(calls.at(-1)).toMatch(/^quit/);
  }, 10_000);

  it("restores sizes before it relaunches the app", async () => {
    const { calls, run } = resizable(false);
    const driver = await createMacosDriver({ app: "app.test", run });
    await driver.launch();
    await driver.configure({ viewport: "compact" });
    // The window is still open here, although a new launch would not bring it back.
    await driver.launch().catch(() => {});
    await driver.close().catch(() => {});
    expect(calls.findIndex((call) => call.includes("--window Licences"))).toBeLessThan(
      calls.findIndex((call) => call.startsWith("quit")),
    );
  }, 10_000);

  it("restores each window to its own size", async () => {
    const names = ["main", "log"];
    const { calls, run } = fake({
      launch: () => launched,
      resize: (args) => {
        const window = args.includes("--window") ? "" : names.shift();
        const width = window === "main" ? 520 : 300;
        return { window, previous: { x: 0, y: 0, width, height: 200 } };
      },
    });
    const driver = await createMacosDriver({ app: "app.test", run });
    await driver.launch();
    await driver.configure({ viewport: "compact" });
    await driver.configure({ viewport: "medium" });
    await driver.close();
    expect(calls.at(-3)).toContain("--window main --width 520 --height 200");
    expect(calls.at(-2)).toContain("--window log --width 300 --height 200");
  }, 10_000);

  it("offers the window's close button without calling it a small control", async () => {
    const { calls, run } = fake({
      launch: () => launched,
      press: () => ({ done: true }),
      capture: () => ({
        windows: 1,
        frame,
        commands: [],
        nodes: [node({ path: "w0.1", role: "AXButton", subrole: "AXCloseButton" })],
      }),
    });
    const driver = await createMacosDriver({ app: "app.test", run });
    await driver.launch();
    const [element] = (await driver.capture()).elements;
    expect(element).toMatchObject({ role: "WindowCloseButton", bounds: { width: 0, height: 0 } });
    if (element === undefined) throw new Error("missing element");
    await driver.tap({ point: { x: 1, y: 1 }, element });
    expect(calls.at(-1)).toContain("press --pid 7 --bundle app.test --path w0.1 --role AXButton");
    await driver.close();
  }, 10_000);

  it("shows a covered window that the reviewer chooses, until it closes", async () => {
    let open = [
      { id: "1", title: "Main" },
      { id: "2", title: "Settings" },
    ];
    const { calls, run } = fake({
      launch: () => launched,
      capture: (args) => ({
        windows: open.length,
        windowId: args.includes("--window-id") ? "2" : "1",
        open,
        frame,
        nodes: [],
        commands: [],
      }),
    });
    const driver = await createMacosDriver({ app: "app.test", run });
    await driver.launch();
    const [other] = (await driver.capture()).elements;
    expect(other).toMatchObject({ role: "OtherWindow", name: "Settings" });
    await driver.tap({ point: { x: 0, y: 0 }, element: other as never });
    await driver.capture();
    expect(calls.at(-1)).toContain("--window-id 2 --known 1,2");
    open = [{ id: "1", title: "Main" }];
    await driver.capture();
    await driver.capture();
    expect(calls.at(-1)).not.toContain("--window-id");
    await driver.close();
  }, 10_000);

  it("presses what Accessibility finds at a point before it asks for the pointer", async () => {
    let found = true;
    const { calls, run } = fake({
      launch: () => launched,
      capture: () => ({ windows: 1, frame, nodes: [], commands: [] }),
      "press-at": () => ({ done: found }),
    });
    const driver = await createMacosDriver({ app: "app.test", run });
    await driver.launch();
    await driver.capture();
    await driver.tap({ point: { x: 5, y: 6 } });
    expect(calls.at(-1)).toContain("press-at --pid 7 --bundle app.test --x 105 --y 106");
    found = false;
    await expect(driver.tap({ point: { x: 5, y: 6 } })).rejects.toThrow(/nothing to press/);
    await driver.close();
  }, 10_000);

  it("starts situations and dark appearance through launch arguments", async () => {
    const { calls, run } = fake({ launch: () => launched });
    const options = { app: "app.test", arguments: ["--demo"], darkArguments: ["--dark"], run };
    const driver = await createMacosDriver(options);
    await driver.launch({ fresh: true, arguments: ["--state", "offline"] });
    expect(calls.at(-1)).toBe("launch --app app.test -- --demo --state offline");
    await driver.configure({ appearance: "dark" });
    expect(calls.at(-1)).toBe("launch --app app.test -- --demo --state offline --dark");
    await driver.launch({ fresh: true });
    expect(calls.at(-1)).toBe("launch --app app.test -- --demo");
    await driver.close();
  }, 10_000);

  it("shows the value of text that has a separate label", () => {
    const [element] = parseMacosNodes(
      [node({ role: "AXStaticText", label: "Address", value: "192.168.1.20:8750" })],
      frame,
    );
    expect(element).toMatchObject({ name: "Address", value: "192.168.1.20:8750" });
  });
});
