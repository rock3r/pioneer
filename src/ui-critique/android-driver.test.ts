import { describe, expect, it } from "vitest";
import {
  createAndroidDriver,
  parseAndroidHierarchy,
  parseAndroidLayout,
  quoteDeviceArgument,
} from "./android-driver.js";
import type { CommandRunner } from "./driver.js";
import { encodePng } from "./png.js";

const XML = `<?xml version='1.0'?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="app.test" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]"><node text="" class="android.view.View" package="app.test" content-desc="" clickable="true" enabled="true" selected="true" bounds="[42,84][168,210]"><node text="Save &amp; close" class="android.widget.TextView" package="app.test" content-desc="" clickable="false" enabled="true" bounds="[50,90][160,200]" /></node><node text="secret" class="android.widget.EditText" package="app.test" content-desc="Password" clickable="true" enabled="true" password="true" bounds="[42,300][500,426]" /></node></hierarchy>`;

function fakeDevice(options: { failDensityRestore?: boolean } = {}) {
  const calls: string[][] = [];
  const png = encodePng({ width: 108, height: 240, data: Buffer.alloc(108 * 240 * 4) });
  const run: CommandRunner = async (_executable, args) => {
    calls.push([...args]);
    const command = args.slice(3).join(" ");
    if (command.startsWith("wm size") && args.length === 5)
      return Buffer.from("Physical size: 1080x2400\n");
    if (command.startsWith("wm density") && args.length === 5)
      return Buffer.from("Physical density: 420\n");
    if (command.includes("uiautomator")) return Buffer.from(XML);
    if (command.includes("screencap")) return png;
    if (command.includes("resolve-activity")) return Buffer.from("x\napp.test/.Main\n");
    if (command.includes("settings get")) return Buffer.from("null\n");
    if (command.includes("uimode night") && args.length === 6)
      return Buffer.from("Night mode: no\n");
    if (options.failDensityRestore && command === "wm density reset") throw new Error("offline");
    return Buffer.from("");
  };
  return { calls, run };
}

describe("Android hierarchy", () => {
  it("names controls from their children, uses dp and hides passwords", () => {
    const elements = parseAndroidHierarchy(XML, 2.625);
    expect(elements).toContainEqual(
      expect.objectContaining({
        name: "Save & close",
        interactive: true,
        states: ["selected"],
        bounds: { x: 16, y: 32, width: 48, height: 48 },
      }),
    );
    expect(JSON.stringify(elements)).not.toContain("secret");
  });

  it("quotes device-shell arguments and refuses control characters", () => {
    expect(quoteDeviceArgument("a b;$(id)'x")).toBe(`'a b;$(id)'\\''x'`);
    expect(() => quoteDeviceArgument("a\nb")).toThrow(/control/);
  });
});

describe("Android driver", () => {
  it("restores every changed setting, even when one restore fails", async () => {
    const { calls, run } = fakeDevice({ failDensityRestore: true });
    const driver = await createAndroidDriver({
      serial: "emulator-1",
      packageName: "app.test",
      run,
    });
    await driver.configure({ appearance: "dark", textScale: 2, viewport: "expanded" });
    calls.length = 0;
    await expect(driver.close()).rejects.toThrow(/UI_CRITIQUE_RESTORE_FAILED/);
    const commands = calls.map((args) => args.slice(3).join(" "));
    expect(commands).toContain("cmd uimode night no");
    expect(commands).toContain("settings delete system font_scale");
    expect(commands).toContain("wm size reset");
  });

  it("does not offer display overrides on a physical device", async () => {
    const { run } = fakeDevice();
    const driver = await createAndroidDriver({ serial: "R5CX", packageName: "app.test", run });
    expect(driver.capabilities.viewports).toEqual([]);
    await expect(driver.configure({ viewport: "compact" })).rejects.toThrow(/UNSUPPORTED/);
  });

  it("refuses input after the app loses the foreground", async () => {
    const { run } = fakeDevice();
    const other: CommandRunner = async (executable, args, options) =>
      args.join(" ").includes("uiautomator")
        ? Buffer.from(XML.replaceAll("app.test", "com.bank"))
        : await run(executable, args, options);
    const driver = await createAndroidDriver({
      serial: "emulator-1",
      packageName: "app.test",
      run: other,
    });
    const capture = await driver.capture();
    expect(capture.notes.join(" ")).toContain("com.bank");
    await expect(driver.tap({ point: { x: 1, y: 1 } })).rejects.toThrow(/UI_CRITIQUE_APP_LEFT/);
  });
});

const window = (extra: object) => ({
  package: "app.test",
  type: "APPLICATION",
  active: true,
  bounds: "[0,0][1080,2400]",
  content: [],
  ...extra,
});
const LAYOUT = [
  window({ package: "com.android.systemui", type: "SYSTEM", active: undefined }),
  window({
    package: "com.keyboard",
    type: "INPUT_METHOD",
    active: undefined,
    bounds: "[0,1575][1080,2400]",
    content: [
      {
        class: "android.widget.Button",
        "content-desc": "q",
        interactions: ["CLICKABLE"],
        bounds: "[0,1600][105,1700]",
      },
    ],
  }),
  window({
    content: [
      {
        class: "android.view.View",
        interactions: ["CLICKABLE"],
        state: ["SELECTED"],
        bounds: "[42,84][168,210]",
        children: [{ class: "android.widget.TextView", text: "Save", bounds: "[50,90][160,200]" }],
      },
      {
        class: "android.widget.EditText",
        text: "hunter2",
        interactions: ["PASSWORD", "CLICKABLE", "EDITABLE"],
        bounds: "[42,300][500,426]",
      },
      {
        class: "android.widget.Button",
        text: "Send",
        disabled: true,
        interactions: ["CLICKABLE"],
        bounds: "[42,500][500,626]",
      },
    ],
  }),
];

describe("android CLI layout", () => {
  it("reads the app's windows and leaves out the keyboard, status bar and passwords", () => {
    const layout = parseAndroidLayout(LAYOUT, 2.625);
    expect(layout.front).toBe("app.test");
    expect(layout.elements.map(({ name, states }) => [name, states])).toEqual([
      ["Save", ["selected"]],
      ["Save", []],
      ["", ["password"]],
      ["Send", ["disabled"]],
    ]);
    expect(layout.elements[0]?.bounds).toEqual({ x: 16, y: 32, width: 48, height: 48 });
    expect(layout.keyboardTop).toBe(600);
  });

  it("reports the notification shade as outside the app", () => {
    const shade = [window({ package: "com.android.systemui", type: "SYSTEM" })];
    expect(parseAndroidLayout(shade, 1).front).toBe("com.android.systemui");
  });
});

describe("choosing between the android CLI and uiautomator", () => {
  function withCli(cli: (args: readonly string[]) => Buffer) {
    const { calls, run } = fakeDevice();
    const commands: string[] = [];
    const wrapped: CommandRunner = async (executable, args, options) => {
      commands.push([executable, ...args].join(" "));
      return executable === "android" ? cli(args) : await run(executable, args, options);
    };
    const open = async () =>
      await createAndroidDriver({ serial: "emulator-1", packageName: "app.test", run: wrapped });
    return { calls, commands, open };
  }
  const modern = (args: readonly string[]): Buffer =>
    Buffer.from(args.includes("--help") ? "--no-idle" : JSON.stringify(LAYOUT));

  it("prefers the CLI and stops its helper at the end", async () => {
    const { commands, open } = withCli(modern);
    const driver = await open();
    const capture = await driver.capture();
    expect(capture.elements.some(({ name }) => name === "Send")).toBe(true);
    expect(capture.notes.join(" ")).toContain("keyboard covers");
    await driver.type("Zoë");
    expect(commands).toContain(
      "android input text --device=emulator-1 -- Zoë class=EditText,focused=true",
    );
    await driver.close();
    expect(commands.some((command) => command.includes("uiautomator"))).toBe(false);
    expect(commands.at(-1)).toContain("force-stop com.android.cli.interact.instrumentation");
  });

  it("ignores the retired SDK tool of the same name", async () => {
    const { commands, open } = withCli(() => Buffer.from("The android command is deprecated"));
    await (await open()).capture();
    expect(commands.some((command) => command.includes("uiautomator"))).toBe(true);
  });

  it("stops the helper before it falls back, because the two cannot run together", async () => {
    const { commands, open } = withCli((args) => {
      if (args.includes("--help")) return Buffer.from("--no-idle");
      throw new Error("layout failed");
    });
    const capture = await (await open()).capture();
    expect(capture.elements.length).toBeGreaterThan(0);
    const stop = commands.findIndex((command) => command.includes("force-stop com.android.cli"));
    const dump = commands.findIndex((command) => command.includes("uiautomator"));
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(dump);
  });

  it("stops a helper that someone else left running", async () => {
    const { run } = fakeDevice();
    let blocked = true;
    const wrapped: CommandRunner = async (executable, args, options) => {
      if (executable === "android") throw new Error("not installed");
      const command = args.join(" ");
      if (command.includes("force-stop com.android.cli")) blocked = false;
      if (command.includes("uiautomator") && blocked) throw new Error("Killed");
      return await run(executable, args, options);
    };
    const driver = await createAndroidDriver({
      serial: "emulator-1",
      packageName: "app.test",
      run: wrapped,
    });
    expect((await driver.capture()).elements.length).toBeGreaterThan(0);
  });
});
