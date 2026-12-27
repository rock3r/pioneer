import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSecureContext } from "node:tls";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { UiDriver } from "./driver.js";
import { analyzeMotion } from "./motion.js";
import { decodePng } from "./png.js";
import {
  contrastRatio,
  createWebDriver,
  findChrome,
  localCertificatePin,
  parseColor,
} from "./web-driver.js";

describe("contrast", () => {
  it("matches WCAG reference values", () => {
    expect(contrastRatio([0, 0, 0, 1], [255, 255, 255, 1])).toBeCloseTo(21);
    expect(contrastRatio([119, 119, 119, 1], [255, 255, 255, 1])).toBeCloseTo(4.48, 1);
    expect(parseColor("rgba(1, 2, 3, 0.5)")).toEqual([1, 2, 3, 0.5]);
    expect(parseColor("color(display-p3 1 0 0)")).toBeUndefined();
  });
});

const chrome = findChrome();
const PAGE = `<!doctype html><meta name=viewport content="width=device-width"><title>Fixture</title>
<style>body{font:16px/24px sans-serif;background:#fff;color:#000;margin:16px;height:3000px}
small{color:#aaa}#spin{width:40px;height:40px;background:blue}#spin.go{animation:s 300ms linear infinite alternate}@keyframes s{to{transform:translateX(200px)}}#box{width:80px;height:80px;background:red;transition:transform 200ms}
#box.on{transform:translateX(150px)}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}</style>
<h1>Hello</h1><p id=f style="height:24px"></p><small>Faint text</small><div style="opacity:.2"><p>Ghost text</p></div><div style="position:relative;height:24px"><i style="position:absolute;inset:0;background:#000"></i><b style="position:relative">Covered text</b></div>
<button onclick="document.querySelector('h1').textContent='Pressed'">Press me</button>
<button onclick="document.querySelector('#spin').classList.add('go')">Spin</button><div id=spin></div><button id=m onclick="document.querySelector('#box').classList.toggle('on')">Move</button><div id=box></div>
<input aria-label="Name"><input type=password aria-label=Secret value=hunter2><div id=s></div><script>document.querySelector("#s").attachShadow({mode:"open"}).innerHTML="<input type=password aria-label=Shadow value=hunter2>"</script><a href="https://example.com/">Leave</a>
<script>addEventListener("focusin",()=>{f.textContent=document.hasFocus()?"Focused page":"Unfocused page"})</script><p style="margin-top:1500px">Far below</p>`;

describe.skipIf(chrome === undefined)("web driver", () => {
  let server: Server;
  let driver: UiDriver;
  const element = async (name: string) => {
    // Wheel scrolling is animated, so wait for the target to reach the viewport.
    const found = await vi.waitFor(async () => {
      const match = (await driver.capture()).elements.find((entry) => entry.name === name);
      if (match === undefined) throw new Error(`missing ${name}`);
      return match;
    }, 5000);
    const { bounds } = found;
    return {
      element: found,
      point: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
    };
  };

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    driver = await createWebDriver({ url: `http://127.0.0.1:${port}/` });
    await driver.launch();
  }, 90_000);
  afterAll(async () => {
    await driver?.close();
    server?.close();
  });

  it("captures pixels, names and measured style without password values", async () => {
    const capture = await driver.capture();
    expect(decodePng(capture.png).width).toBe(capture.size.width * 2);
    const faint = capture.elements.find((entry) => entry.name === "Faint text");
    expect(faint?.style).toMatch(/contrast 2\.3:1/);
    const ghost = capture.elements.find((entry) => entry.name === "Ghost text");
    const covered = capture.elements.find((entry) => entry.name === "Covered text");
    expect(covered?.style).toContain("contrast not measurable");
    expect(ghost?.style).toContain("contrast not measurable");
    expect(JSON.stringify(capture.elements)).not.toContain("hunter2");
    expect(capture.elements.some((entry) => entry.name === "Shadow")).toBe(true);
    expect(capture.elements.some((entry) => entry.name === "Far below")).toBe(false);
  }, 20_000);

  it("taps, types and scrolls", async () => {
    await driver.tap(await element("Press me"));
    await element("Pressed");
    await driver.tap(await element("Name"));
    await driver.type("Zoë");
    expect((await element("Name")).element.value).toBe("Zoë");
    await driver.scroll({ point: { x: 200, y: 400 } }, { x: 0, y: 1500 });
    await element("Far below");
    await driver.scroll({ point: { x: 200, y: 400 } }, { x: 0, y: -1500 });
  }, 20_000);

  it("gives the page the focus, so focus styles show", async () => {
    await driver.tap(await element("Name"));
    await driver.key("tab");
    await element("Focused page");
  }, 20_000);

  it("records motion", async () => {
    const target = await element("Move");
    const frames = await driver.record(async () => await driver.tap(target));
    expect(frames.length).toBeGreaterThan(3);
    const slow = await driver.record(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await driver.tap(target);
    });
    expect(analyzeMotion(slow)).toMatchObject({ changed: true, settled: true });
  }, 20_000);

  it("applies viewport, zoom and dark mode", async () => {
    await driver.configure({ viewport: "compact", textScale: 2, appearance: "dark" });
    const capture = await driver.capture();
    expect(capture.size.width).toBe(195);
    const pixel = decodePng(capture.png).data.subarray(0, 3);
    expect([...pixel]).toEqual([17, 17, 17]);
    await driver.configure({ viewport: "default", textScale: 1, appearance: "light" });
  }, 20_000);

  it("stays on the target origin", async () => {
    await driver.tap(await element("Leave"));
    const capture = await driver.capture();
    expect(capture.notes.join(" ")).toContain("https://example.com");
    expect(capture.elements.some((entry) => entry.name === "Leave")).toBe(true);
  }, 20_000);

  it("does not call an endless animation settled after a long action", async () => {
    await driver.launch();
    const target = await element("Spin");
    const frames = await driver.record(async () => {
      await driver.tap(target);
      await new Promise((resolve) => setTimeout(resolve, 4000));
    });
    expect(frames.at(-1)?.atMs).toBeGreaterThan(4500);
    expect(analyzeMotion(frames)).toMatchObject({ changed: true, settled: false });
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "leaves no process or profile behind",
    async () => {
      const { port } = server.address() as AddressInfo;
      const profiles = async (): Promise<string[]> =>
        (await readdir(tmpdir())).filter((name) => name.startsWith("pioneer-chrome-")).sort();
      const before = await profiles();
      const extra = await createWebDriver({ url: `http://127.0.0.1:${port}/` });
      await extra.launch();
      const [created] = (await profiles()).filter((name) => !before.includes(name));
      expect(created).toBeDefined();
      await extra.close();
      const running = execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" });
      expect(running).not.toContain(String(created));
      expect(await profiles()).toEqual(before);
    },
    90_000,
  );
});

/** Self-signed, as a local development or home server makes it. */
function selfSigned(): { key: Buffer; cert: Buffer } | undefined {
  const folder = mkdtempSync(path.join(tmpdir(), "pioneer-cert-"));
  try {
    const [key, cert] = [path.join(folder, "key.pem"), path.join(folder, "cert.pem")];
    const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"];
    execFileSync("openssl", [...request, "-subj", "/CN=local", "-keyout", key, "-out", cert], {
      stdio: "ignore",
    });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } catch {
    return undefined;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const identity = chrome === undefined ? undefined : selfSigned();

describe.skipIf(identity === undefined)("web driver with a local HTTPS server", () => {
  it("accepts the server's own certificate and forgets the visitor on a fresh start", async () => {
    const server = createSecureServer(identity ?? {}, (request, response) => {
      const known = request.headers.cookie?.includes("seen=1") === true;
      response.setHeader("content-type", "text/html");
      response.setHeader("set-cookie", "seen=1; Secure; HttpOnly; Path=/");
      response.end(`<!doctype html><title>Hub</title><h1>${known ? "Back" : "New"}</h1>
<p id=p></p><script>p.textContent="Visit "+(sessionStorage.n=Number(sessionStorage.n||0)+1)</script>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const secure = await createWebDriver({ url: `https://127.0.0.1:${port}/` });
    const names = async () => (await secure.capture()).elements.map(({ name }) => name);
    try {
      await secure.launch();
      expect(await names()).toEqual(expect.arrayContaining(["New", "Visit 1"]));
      await secure.launch();
      expect(await names()).toEqual(expect.arrayContaining(["Back", "Visit 2"]));
      await secure.launch({ fresh: true });
      expect(await names()).toEqual(expect.arrayContaining(["New", "Visit 1"]));
    } finally {
      await secure.close();
      server.close();
    }
  }, 60_000);

  it("reads the certificate that the server has for this host name", async () => {
    const named = selfSigned();
    const server = createSecureServer({
      ...identity,
      SNICallback: (_name, done) => done(null, createSecureContext(named)),
    });
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const key = new X509Certificate(named?.cert ?? "").publicKey;
      const pin = createHash("sha256").update(key.export({ type: "spki", format: "der" }));
      expect(await localCertificatePin(new URL(`https://localhost:${port}/`))).toBe(
        pin.digest("base64"),
      );
    } finally {
      server.close();
    }
  }, 20_000);

  it("pins only certificates of this computer", async () => {
    expect(await localCertificatePin(new URL("https://example.com/"))).toBeUndefined();
    expect(await localCertificatePin(new URL("https://192.168.1.2/"))).toBeUndefined();
    expect(await localCertificatePin(new URL("http://127.0.0.1/"))).toBeUndefined();
  });
});
