import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { connect as connectTls } from "node:tls";
import { isRecord } from "../deep-review/validate.js";
import {
  type Bounds,
  pause,
  settledWithin,
  type UiDriver,
  UiDriverError,
  type UiElement,
  type Viewport,
} from "./driver.js";
import type { TimedFrame } from "./motion.js";
import { decodePng } from "./png.js";

export interface WebDriverOptions {
  readonly url: string;
  readonly chrome?: string;
}

type Color = readonly [red: number, green: number, blue: number, alpha: number];

const VIEWPORTS: Readonly<Record<Viewport, readonly [number, number, boolean]>> = {
  compact: [390, 844, true],
  medium: [820, 1180, true],
  expanded: [1440, 900, false],
};
const KEYS = new Map<string, readonly [key: string, code: string, virtual: number, text?: string]>([
  ["enter", ["Enter", "Enter", 13, "\r"]],
  ["tab", ["Tab", "Tab", 9]],
  ["escape", ["Escape", "Escape", 27]],
  ["backspace", ["Backspace", "Backspace", 8]],
  ["space", [" ", "Space", 32, " "]],
  ["up", ["ArrowUp", "ArrowUp", 38]],
  ["down", ["ArrowDown", "ArrowDown", 40]],
  ["left", ["ArrowLeft", "ArrowLeft", 37]],
  ["right", ["ArrowRight", "ArrowRight", 39]],
]);
const INTERACTIVE = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);
/** Queries and fragments can carry tokens, so they never reach a model or a report. */
function displayUrl(value: string): string {
  try {
    const { origin, pathname } = new URL(value);
    return `${origin}${pathname}`.slice(0, 200);
  } catch {
    return "an invalid URL";
  }
}

const IGNORED_ROLES = new Set(["InlineTextBox", "RootWebArea", "none", "generic", "LineBreak"]);
const STYLES = [
  "font-size",
  "line-height",
  "font-weight",
  "font-family",
  "color",
  "background-color",
  "background-image",
  "opacity",
  "visibility",
] as const;

export function findChrome(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];
  const candidates = [
    ...(environment.CHROME_PATH ? [environment.CHROME_PATH] : []),
    ...(process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : []),
    ...(process.platform === "win32"
      ? [environment.PROGRAMFILES, environment["PROGRAMFILES(X86)"], environment.LOCALAPPDATA]
          .filter((root) => root !== undefined)
          .map((root) => path.join(root, "Google", "Chrome", "Application", "chrome.exe"))
      : (environment.PATH ?? "")
          .split(path.delimiter)
          .filter((directory) => path.isAbsolute(directory))
          .flatMap((directory) => names.map((name) => path.join(directory, name)))),
  ];
  return candidates.find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export function parseColor(value: string): Color | undefined {
  const match = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(value);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 1)];
}

function luminance([red, green, blue]: Color): number {
  const linear = (channel: number): number => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

export function contrastRatio(left: Color, right: Color): number {
  const [dark = 0, light = 0] = [luminance(left), luminance(right)].sort((a, b) => a - b);
  return (light + 0.05) / (dark + 0.05);
}

function blend(top: Color, bottom: Color): Color {
  const mix = (index: 0 | 1 | 2): number => top[index] * top[3] + bottom[index] * (1 - top[3]);
  return [mix(0), mix(1), mix(2), 1];
}

/** Chrome DevTools Protocol over inherited pipes, so no debugging port is exposed. */
class DevTools {
  private nextId = 0;
  private stopped = false;
  private buffered = "";
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Set<
    (method: string, params: Record<string, unknown>, sessionId?: string) => void
  >();

  constructor(
    private readonly input: Writable,
    output: Readable,
  ) {
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => this.accept(chunk));
    output.once("close", () => this.fail());
    output.once("error", () => this.fail());
    input.on("error", () => this.fail());
  }

  onEvent(
    listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async send(
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    if (this.stopped) throw new UiDriverError("UI_CRITIQUE_TARGET_UNAVAILABLE", "Chrome stopped");
    this.nextId += 1;
    const id = this.nextId;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new UiDriverError("UI_CRITIQUE_TOOL_FAILED", `Chrome did not answer ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.input.write(
        `${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`,
      );
    });
  }

  private accept(chunk: string): void {
    this.buffered += chunk;
    for (let end = this.buffered.indexOf("\0"); end >= 0; end = this.buffered.indexOf("\0")) {
      let message: unknown;
      try {
        message = JSON.parse(this.buffered.slice(0, end));
      } catch {
        this.fail();
        return;
      }
      this.buffered = this.buffered.slice(end + 1);
      if (!isRecord(message)) continue;
      if (typeof message.id === "number") {
        const waiting = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (isRecord(message.error)) {
          waiting?.reject(
            new UiDriverError(
              "UI_CRITIQUE_TOOL_FAILED",
              `Chrome refused a command: ${String(message.error.message).slice(0, 200)}`,
            ),
          );
        } else waiting?.resolve(isRecord(message.result) ? message.result : {});
      } else if (typeof message.method === "string") {
        const params = isRecord(message.params) ? message.params : {};
        const session = typeof message.sessionId === "string" ? message.sessionId : undefined;
        for (const listener of this.listeners) listener(message.method, params, session);
      }
    }
  }

  private fail(): void {
    this.stopped = true;
    for (const waiting of this.pending.values()) {
      waiting.reject(new UiDriverError("UI_CRITIQUE_TARGET_UNAVAILABLE", "Chrome stopped"));
    }
    this.pending.clear();
  }
}

function numbers(value: unknown): readonly number[] {
  return Array.isArray(value) ? value.map(Number) : [];
}

interface LayoutEntry {
  readonly bounds: Bounds;
  readonly style?: string;
}

const REPLACED_ELEMENTS = new Set(["CANVAS", "EMBED", "IFRAME", "IMG", "OBJECT", "VIDEO", "svg"]);

/** Joins layout geometry and computed style to DOM nodes, in viewport coordinates. */
function readLayout(snapshot: Record<string, unknown>): ReadonlyMap<number, LayoutEntry> {
  const strings = Array.isArray(snapshot.strings) ? snapshot.strings.map(String) : [];
  const document: unknown = Array.isArray(snapshot.documents) ? snapshot.documents[0] : undefined;
  if (!isRecord(document) || !isRecord(document.nodes) || !isRecord(document.layout)) {
    return new Map();
  }
  const parents = numbers(document.nodes.parentIndex);
  const backendIds = numbers(document.nodes.backendNodeId);
  const nodeIndexes = numbers(document.layout.nodeIndex);
  const bounds = Array.isArray(document.layout.bounds) ? document.layout.bounds.map(numbers) : [];
  const styles = Array.isArray(document.layout.styles) ? document.layout.styles.map(numbers) : [];
  const texts = numbers(document.layout.text);
  const scrollX = Number(document.scrollOffsetX ?? 0);
  const scrollY = Number(document.scrollOffsetY ?? 0);
  const layoutOf = new Map(nodeIndexes.map((node, layout) => [node, layout]));
  const styleOf = (layout: number, name: (typeof STYLES)[number]): string =>
    strings[styles[layout]?.[STYLES.indexOf(name)] ?? -1] ?? "";

  const backdrop = (node: number): Color | undefined => {
    const layers: Color[] = [];
    for (let current = node; current >= 0; current = parents[current] ?? -1) {
      const layout = layoutOf.get(current);
      if (layout === undefined) continue;
      const image = styleOf(layout, "background-image");
      if (image && image !== "none") return undefined;
      const color = parseColor(styleOf(layout, "background-color"));
      if (color === undefined) continue;
      if (color[3] > 0) layers.push(color);
      if (color[3] === 1) break;
    }
    return layers.reduceRight<Color>((below, layer) => blend(layer, below), [255, 255, 255, 1]);
  };

  /** Opacity blends a whole subtree with what is behind it, which the colors alone do not show. */
  const translucent = (node: number): boolean => {
    for (let current = node; current >= 0; current = parents[current] ?? -1) {
      const layout = layoutOf.get(current);
      if (layout !== undefined && Number(styleOf(layout, "opacity") || 1) < 1) return true;
    }
    return false;
  };

  const names = numbers(document.nodes.nodeName);
  const painted = nodeIndexes.flatMap((node, layout) => {
    const image = styleOf(layout, "background-image");
    const paints =
      (image && image !== "none") ||
      (parseColor(styleOf(layout, "background-color"))?.[3] ?? 0) > 0 ||
      REPLACED_ELEMENTS.has(strings[names[node] ?? -1] ?? "");
    const [x = 0, y = 0, width = 0, height = 0] = bounds[layout] ?? [];
    return paints && width > 0 && height > 0 ? [{ node, x, y, width, height }] : [];
  });
  /** Content outside the ancestor chain can sit behind or over the text and change its contrast. */
  const overlapped = (node: number, [x = 0, y = 0, width = 0, height = 0]: readonly number[]) => {
    const ancestors = new Set<number>();
    for (let current = node; current >= 0; current = parents[current] ?? -1) ancestors.add(current);
    return painted.some(
      (box) =>
        !ancestors.has(box.node) &&
        box.x < x + width &&
        box.x + box.width > x &&
        box.y < y + height &&
        box.y + box.height > y,
    );
  };

  const result = new Map<number, LayoutEntry>();
  nodeIndexes.forEach((node, layout) => {
    const backendId = backendIds[node];
    const [x = 0, y = 0, width = 0, height = 0] = bounds[layout] ?? [];
    if (backendId === undefined || width <= 0 || height <= 0) return;
    const parentLayout = layoutOf.get(parents[node] ?? -1);
    const source = styles[layout]?.length ? layout : (parentLayout ?? layout);
    let style: string | undefined;
    if ((texts[layout] ?? -1) >= 0) {
      const color = parseColor(styleOf(source, "color"));
      const behind = backdrop(node);
      const ratio =
        color === undefined ||
        behind === undefined ||
        translucent(node) ||
        overlapped(node, bounds[layout] ?? [])
          ? "contrast not measurable"
          : `contrast ${contrastRatio(blend(color, behind), behind).toFixed(1)}:1`;
      const family = styleOf(source, "font-family").split(",")[0]?.replaceAll('"', "") ?? "";
      style = `${styleOf(source, "font-size")}/${styleOf(source, "line-height")} ${styleOf(source, "font-weight")} ${family}, ${ratio}`;
    }
    result.set(backendId, {
      bounds: {
        x: Math.round((x - scrollX) * 10) / 10,
        y: Math.round((y - scrollY) * 10) / 10,
        width: Math.round(width * 10) / 10,
        height: Math.round(height * 10) / 10,
      },
      ...(style === undefined ? {} : { style }),
    });
  });
  return result;
}

function propertyValue(value: unknown): string {
  return isRecord(value) && value.value !== undefined ? String(value.value).trim() : "";
}

function readElements(
  tree: Record<string, unknown>,
  layout: ReadonlyMap<number, LayoutEntry>,
  size: { readonly width: number; readonly height: number },
  secrets: ReadonlySet<number>,
): readonly UiElement[] {
  const nodes = Array.isArray(tree.nodes) ? tree.nodes.filter(isRecord) : [];
  const elements: UiElement[] = [];
  for (const node of nodes) {
    const role = propertyValue(node.role);
    if (node.ignored === true || IGNORED_ROLES.has(role)) continue;
    const id = Number(node.backendDOMNodeId);
    const entry = layout.get(id);
    if (entry === undefined) continue;
    const { bounds } = entry;
    if (
      bounds.x >= size.width ||
      bounds.y >= size.height ||
      bounds.x + bounds.width <= 0 ||
      bounds.y + bounds.height <= 0
    ) {
      continue;
    }
    const interactive = INTERACTIVE.has(role);
    const name = propertyValue(node.name);
    if (!name && !interactive) continue;
    const properties = new Map(
      (Array.isArray(node.properties) ? node.properties.filter(isRecord) : []).map((property) => [
        String(property.name),
        propertyValue(property.value),
      ]),
    );
    const value = secrets.has(id) ? "" : propertyValue(node.value);
    elements.push({
      role,
      name,
      ...(value && value !== name ? { value } : {}),
      bounds,
      interactive,
      states: [
        ...["disabled", "focused", "checked", "selected", "expanded", "pressed"].filter(
          (state) => properties.get(state) === "true",
        ),
        ...(properties.get("invalid") === "true" ? ["invalid"] : []),
        ...(interactive && !name ? ["unlabelled"] : []),
      ],
      ...(entry.style === undefined ? {} : { style: entry.style }),
    });
  }
  return elements;
}

/** Kills what is left of Chrome's process group and waits until it is gone. */
async function stopRemaining(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    child.kill("SIGKILL");
    return;
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      return;
    }
    await pause(50);
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The public key of a server on this computer, in the form that Chrome accepts as an exception.
 * Local servers often sign their own certificate. Every other host must have a trusted one.
 */
export async function localCertificatePin(target: URL): Promise<string | undefined> {
  if (target.protocol !== "https:" || !LOOPBACK.has(target.hostname)) return undefined;
  return await new Promise((resolve) => {
    const socket = connectTls({
      host: target.hostname.replace(/^\[|\]$/g, ""),
      port: Number(target.port || 443),
      // Chrome names the host too, and a server can choose its certificate by that. IPs have no name.
      ...(target.hostname === "localhost" ? { servername: target.hostname } : {}),
      // Only the certificate is read here. Nothing is sent.
      rejectUnauthorized: false,
    });
    const finish = (pin?: string): void => {
      socket.destroy();
      resolve(pin);
    };
    socket.setTimeout(5000, () => finish());
    socket.once("error", () => finish());
    socket.once("secureConnect", () => {
      const key = socket.getPeerX509Certificate()?.publicKey;
      finish(
        key === undefined
          ? undefined
          : createHash("sha256")
              .update(key.export({ type: "spki", format: "der" }))
              .digest("base64"),
      );
    });
  });
}

export async function createWebDriver(options: WebDriverOptions): Promise<UiDriver> {
  let target: URL;
  try {
    target = new URL(options.url);
  } catch {
    throw new UiDriverError("UI_CRITIQUE_TARGET_INVALID", "the web target is not a valid URL");
  }
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new UiDriverError(
      "UI_CRITIQUE_TARGET_INVALID",
      "the web target must be an HTTP or HTTPS URL without credentials",
    );
  }
  const executable = options.chrome ?? findChrome();
  if (executable === undefined) {
    throw new UiDriverError(
      "UI_CRITIQUE_TOOL_MISSING",
      "Chrome or Chromium is not installed. Set CHROME_PATH to its executable.",
    );
  }
  const pin = await localCertificatePin(target);
  const profile = await mkdtemp(path.join(os.tmpdir(), "pioneer-chrome-"));
  const child: ChildProcess = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-extensions",
      "--disable-sync",
      "--hide-scrollbars",
      "--mute-audio",
      "--password-store=basic",
      "--use-mock-keychain",
      ...(pin === undefined ? [] : [`--ignore-certificate-errors-spki-list=${pin}`]),
      "about:blank",
    ],
    {
      // On Linux, Chrome puts a socket directory in TMPDIR and leaves it behind when stopped.
      ...(process.platform === "linux" ? { env: { ...process.env, TMPDIR: profile } } : {}),
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    },
  );
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const close = async (): Promise<void> => {
    child.kill();
    await settledWithin(exited, 3000);
    // Helper processes can outlive the browser and write to the profile after it is removed.
    await stopRemaining(child);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    return await connect(target, child, close);
  } catch (error) {
    await close();
    throw error;
  }
}

async function connect(
  target: URL,
  child: ChildProcess,
  close: () => Promise<void>,
): Promise<UiDriver> {
  const tools = new DevTools(child.stdio[3] as Writable, child.stdio[4] as Readable);
  // The first answer waits for Chrome to start, which is slow on a busy machine.
  const listed = await tools.send("Target.getTargets", {}, undefined, 60_000);
  const infos = Array.isArray(listed.targetInfos) ? listed.targetInfos.filter(isRecord) : [];
  const targetId = infos.find((info) => info.type === "page")?.targetId;
  const attached = await tools.send("Target.attachToTarget", { targetId, flatten: true });
  const session = String(attached.sessionId);
  const page = async (
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> => await tools.send(method, params, session, timeoutMs);

  const notes: string[] = [];
  let viewport: Viewport = "expanded";
  let zoom = 1;
  let appearance = "light";
  let reducedMotion = false;
  let mainFrame = "";

  const allowed = (url: string): boolean => {
    try {
      return new URL(url).origin === target.origin || url === "about:blank";
    } catch {
      return false;
    }
  };
  tools.onEvent((method, params, source) => {
    if (method === "Target.targetCreated" && isRecord(params.targetInfo)) {
      const info = params.targetInfo;
      if (info.type === "page" && info.targetId !== targetId) {
        notes.push(`The page opened a new tab for ${displayUrl(String(info.url))}; it was closed.`);
        tools.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
      }
      return;
    }
    if (source !== session) return;
    if (method === "Fetch.requestPaused" && isRecord(params.request)) {
      const url = String(params.request.url);
      const blocked = params.frameId === mainFrame && !allowed(url);
      if (blocked) {
        notes.push(`Navigation to ${displayUrl(url)} was blocked: it leaves the reviewed site.`);
      }
      page(
        blocked ? "Fetch.failRequest" : "Fetch.continueRequest",
        blocked
          ? { requestId: params.requestId, errorReason: "Aborted" }
          : { requestId: params.requestId },
      ).catch(() => {});
    }
    if (method === "Page.javascriptDialogOpening") {
      notes.push(`The page showed a browser dialog: ${String(params.message).slice(0, 200)}`);
      page("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    }
  });

  const metrics = (): { width: number; height: number; touch: boolean } => {
    const [width, height, touch] = VIEWPORTS[viewport];
    return { width: Math.round(width / zoom), height: Math.round(height / zoom), touch };
  };
  const applyEnvironment = async (): Promise<void> => {
    const { width, height, touch } = metrics();
    // Browser zoom is a smaller layout viewport drawn at a higher pixel ratio.
    await page("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2 * zoom,
      mobile: touch,
    });
    await page("Emulation.setTouchEmulationEnabled", { enabled: touch });
    await page("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: appearance },
        { name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" },
      ],
    });
  };
  await page("Page.enable");
  await page("DOM.enable");
  await page("Accessibility.enable");
  // A headless page never has the focus by itself, and would hide focus rings.
  await page("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] });
  await tools.send("Target.setDiscoverTargets", { discover: true });
  await tools.send("Browser.setDownloadBehavior", { behavior: "deny" });
  const tree = await page("Page.getFrameTree");
  if (isRecord(tree.frameTree) && isRecord(tree.frameTree.frame)) {
    mainFrame = String(tree.frameTree.frame.id);
  }
  await applyEnvironment();

  const mouse = async (type: string, x: number, y: number, extra = {}): Promise<void> => {
    await page("Input.dispatchMouseEvent", { type, x, y, ...extra });
  };
  const evaluate = async (expression: string): Promise<unknown> => {
    const result = await page("Runtime.evaluate", { expression, returnByValue: true });
    return isRecord(result.result) ? result.result.value : undefined;
  };
  const passwordNodes = async (): Promise<ReadonlySet<number>> => {
    const document = await page("DOM.getDocument", { depth: 0 });
    const rootId = isRecord(document.root) ? document.root.nodeId : undefined;
    const found = await page("DOM.querySelectorAll", {
      nodeId: rootId,
      selector: "input[type=password]",
    });
    const ids = await Promise.all(
      numbers(found.nodeIds).map(async (nodeId) => {
        const described = await page("DOM.describeNode", { nodeId });
        return isRecord(described.node) ? Number(described.node.backendNodeId) : -1;
      }),
    );
    return new Set(ids);
  };

  return {
    platform: "web",
    description: `${target.origin}${target.pathname} in headless Chrome`,
    capabilities: {
      appearance: true,
      textScale: true,
      viewports: ["compact", "medium", "expanded"],
      reducedMotion: true,
      back: true,
      motion: true,
    },
    async launch(start) {
      if (start?.fresh === true) {
        await evaluate("try { sessionStorage.clear() } catch {}");
        await page("Storage.clearDataForOrigin", { origin: target.origin, storageTypes: "all" });
      }
      let stop = (): void => {};
      const loaded = new Promise<void>((resolve) => {
        stop = tools.onEvent((method, _params, source) => {
          if (method === "Page.loadEventFired" && source === session) resolve();
        });
      });
      try {
        const result = await page("Page.navigate", { url: target.href }, 60_000);
        if (typeof result.errorText === "string" && result.errorText) {
          throw new UiDriverError(
            "UI_CRITIQUE_TARGET_UNAVAILABLE",
            `Chrome could not open ${target.origin}: ${result.errorText}`,
          );
        }
        await settledWithin(loaded, 15_000);
      } finally {
        stop();
      }
      await pause(600);
    },
    async capture() {
      const { width, height } = metrics();
      const [shot, snapshot, accessibility, secrets] = await Promise.all([
        page("Page.captureScreenshot", { format: "png" }),
        page("DOMSnapshot.captureSnapshot", { computedStyles: STYLES }),
        page("Accessibility.getFullAXTree"),
        passwordNodes(),
      ]);
      const url = String(await evaluate("location.href"));
      const overflow = Number(
        await evaluate(
          "document.documentElement.scrollWidth - document.documentElement.clientWidth",
        ),
      );
      const size = { width, height };
      return {
        png: Buffer.from(String(shot.data), "base64"),
        size,
        elements: readElements(accessibility, readLayout(snapshot), size, secrets),
        notes: [
          `URL: ${displayUrl(url)}`,
          ...(overflow > 1 ? [`The page scrolls ${overflow}px sideways at this width.`] : []),
          ...notes.splice(0),
        ],
      };
    },
    async tap({ point: { x, y } }, holdMs) {
      if (metrics().touch) {
        await page("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        await pause(holdMs ?? 60);
        await page("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        return;
      }
      await mouse("mouseMoved", x, y);
      await mouse("mousePressed", x, y, { button: "left", clickCount: 1 });
      await pause(holdMs ?? 60);
      await mouse("mouseReleased", x, y, { button: "left", clickCount: 1 });
    },
    async type(text) {
      await page("Input.insertText", { text });
    },
    async key(key) {
      const shift = key.startsWith("shift+");
      const definition = KEYS.get(shift ? key.slice(6) : key);
      if (definition === undefined) {
        throw new UiDriverError("UI_CRITIQUE_UNSUPPORTED", `Unknown key ${key}`);
      }
      const [name, code, virtual, text] = definition;
      const event = {
        key: name,
        code,
        windowsVirtualKeyCode: virtual,
        modifiers: shift ? 8 : 0,
      };
      await page("Input.dispatchKeyEvent", {
        type: text === undefined ? "rawKeyDown" : "keyDown",
        ...event,
        ...(text === undefined ? {} : { text }),
      });
      await page("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    },
    async scroll({ point }, delta) {
      await mouse("mouseWheel", point.x, point.y, { deltaX: delta.x, deltaY: delta.y });
    },
    async swipe(from, to, durationMs) {
      const steps = Math.max(4, Math.round(durationMs / 16));
      const { touch } = metrics();
      const at = (index: number): { x: number; y: number } => ({
        x: from.x + ((to.x - from.x) * index) / steps,
        y: from.y + ((to.y - from.y) * index) / steps,
      });
      if (touch) {
        await page("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
      } else {
        await mouse("mouseMoved", from.x, from.y);
        await mouse("mousePressed", from.x, from.y, { button: "left", clickCount: 1 });
      }
      for (let index = 1; index <= steps; index += 1) {
        const point = at(index);
        if (touch) {
          await page("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
        } else await mouse("mouseMoved", point.x, point.y, { button: "left", buttons: 1 });
        await pause(durationMs / steps);
      }
      if (touch) await page("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      else await mouse("mouseReleased", to.x, to.y, { button: "left", clickCount: 1 });
    },
    async back() {
      const history = await page("Page.getNavigationHistory");
      const entries = Array.isArray(history.entries) ? history.entries.filter(isRecord) : [];
      const previous = entries[Number(history.currentIndex) - 1];
      if (
        previous === undefined ||
        !allowed(String(previous.url)) ||
        previous.url === "about:blank"
      ) {
        throw new UiDriverError(
          "UI_CRITIQUE_UNSUPPORTED",
          "There is no earlier page to go back to",
        );
      }
      await page("Page.navigateToHistoryEntry", { entryId: previous.id });
    },
    async configure(environment) {
      if (environment.viewport !== undefined) {
        viewport = environment.viewport === "default" ? "expanded" : environment.viewport;
      }
      if (environment.textScale !== undefined) zoom = environment.textScale;
      if (environment.appearance !== undefined) appearance = environment.appearance;
      if (environment.reducedMotion !== undefined) reducedMotion = environment.reducedMotion;
      await applyEnvironment();
      await pause(500);
    },
    async record(action) {
      type EncodedFrame = { readonly atMs: number; readonly data: string };
      let encoded: EncodedFrame[] = [];
      let latest: EncodedFrame | undefined;
      let endedAt = 0;
      const stop = tools.onEvent((method, params, source) => {
        if (method !== "Page.screencastFrame" || source !== session) return;
        const timestamp = isRecord(params.metadata) ? Number(params.metadata.timestamp) : 0;
        latest = { atMs: timestamp * 1000, data: String(params.data) };
        if (latest.atMs - (encoded.at(-1)?.atMs ?? 0) >= 30) encoded.push(latest);
        // Thin the whole recording instead of dropping its end.
        if (encoded.length > 400) encoded = encoded.filter((_, index) => index % 2 === 0);
        page("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      });
      try {
        await page("Page.startScreencast", { format: "png", maxWidth: 480, maxHeight: 480 });
        await pause(400);
        await action();
        await pause(1500);
        endedAt = Date.now();
      } finally {
        await page("Page.stopScreencast").catch(() => {});
        stop();
      }
      if (latest !== undefined && encoded.at(-1) !== latest) encoded.push(latest);
      const start = encoded[0]?.atMs ?? 0;
      const frames: TimedFrame[] = encoded.map((frame) => ({
        atMs: frame.atMs - start,
        image: decodePng(Buffer.from(frame.data, "base64")),
      }));
      // Chrome sends a frame only when something changed, so repeat the last one as stillness
      // unless frames were still arriving when the recording stopped.
      const last = frames.at(-1);
      const end = endedAt - start;
      if (last !== undefined && end - last.atMs > 200)
        frames.push({ atMs: end, image: last.image });
      return frames;
    },
    close,
  };
}
