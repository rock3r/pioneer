import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findChrome } from "../../src/ui-critique/web-driver.js";
import {
  createEvalWorkspace,
  type EvalWorkspace,
  nativeEvalSandboxAvailable,
  runPioneer,
} from "./support/harness.js";

// This Pi loads Pioneer's real device extension inside the real sandbox and plays a fixed script
// against it. It does no inference and reaches only the controller's tool gateway.
const CLI = `
const { readFileSync } = require("node:fs");
const { connect } = require("node:net");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("1.6.0"); process.exit(0); }
if (argv.includes("--list-models")) {
  console.log("provider  model  context  max-out  thinking  images\\nscripted  eyes  1K  1K  no  yes");
  process.exit(0);
}
const extension = argv.filter((_, index) => argv[index - 1] === "--extension")
  .find((value) => value.endsWith("device-extension.js"));
const scores = Object.fromEntries(["visual","motion","usability","content","accessibility","platform","adaptivity"].map((area) => [area, area === "motion" ? null : 3]));
const reachable = (port) => new Promise((resolve) => {
  const socket = connect({ host: "127.0.0.1", port, timeout: 2000 });
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  for (const event of ["error", "timeout"]) socket.once(event, () => { socket.destroy(); resolve(false); });
});
process.stdin.once("data", async (bytes) => {
  const { message } = JSON.parse(bytes.toString("utf8"));
  const tools = new Map();
  (await import(extension)).default({ registerTool: (tool) => tools.set(tool.name, tool) });
  const call = (name, args = {}) => tools.get(name).execute("id", args, undefined, undefined, { model: { input: ["text", "image"] } });
  const seat = process.env.PIONEER_UI_CRITIQUE_ROLE;
  const site = Number(/127\\.0\\.0\\.1:(\\d+)/.exec(message)[1]);
  if (await reachable(site)) throw new Error("The actor reached the app without the gateway");
  try { readFileSync(PRIVATE_FILE); throw new Error("private file was readable"); }
  catch (error) { if (!["ENOENT", "EPERM", "EACCES"].includes(error.code)) throw error; }
  const seen = await call("look");
  if (!seen.content.some((part) => part.type === "image")) throw new Error("no screenshot");
  const ref = /(e\\d+) button "Save"/.exec(seen.content[0].text)[1];
  const after = await call("tap", { ref });
  if (!after.content[0].text.includes("Saved")) throw new Error("the tap had no effect");
  await call("look");
  if (seat === "reviewer") {
    await call("submit", { summary: "Plain.", scores, screens: [{ name: "Notes", score: 3, note: "Plain", evidence: ["visual-01"] }], coverage: [], unreached: [], strengths: [], untested: [], findings: [{ title: "Weak title", area: "visual", severity: "minor", evidence: ["visual-01"], observation: "o", impact: "i", recommendation: "r" }] });
  } else {
    await call("submit", { verdict: "ship", thesis: "Good.", scores, screens: [{ name: "Notes", score: 3, note: "Plain", evidence: ["director-01"] }], coverage: [], unreached: [], missing: [{ title: "Character", description: "Add some." }], issues: [], keep: [], signatureMoves: [], recheck: [], rejected: [{ candidates: ["visual-f1"], reason: "Matter of taste." }] });
  }
  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: "Done" } }));
  console.log(JSON.stringify({ type: "agent_settled" }));
  process.stdin.pause();
});
`;

const ready = (await nativeEvalSandboxAvailable()) && findChrome() !== undefined;
let workspace: EvalWorkspace | undefined;
let server: Server | undefined;

afterEach(async () => {
  server?.close();
  await workspace?.remove();
  workspace = undefined;
});

async function setup() {
  const created = await createEvalWorkspace("ui-critique");
  workspace = created;
  const secret = path.join(created.root, "private.txt");
  await writeFile(secret, "private");
  const core = path.join(created.piPackageRoot, "dist", "core");
  await mkdir(core, { recursive: true });
  await writeFile(
    path.join(created.piPackageRoot, "package.json"),
    '{"name":"@earendil-works/pi-coding-agent","version":"1.6.0","bin":{"pi":"bin/pi"}}',
  );
  await writeFile(
    path.join(created.binDir, "pi"),
    `#!${process.execPath}\nrequire("../dist/cli.js");\n`,
    { mode: 0o755 },
  );
  await writeFile(
    path.join(created.piPackageRoot, "dist", "cli.js"),
    `const PRIVATE_FILE = ${JSON.stringify(secret)};\n${CLI}`,
  );
  await writeFile(
    path.join(core, "settings-manager.js"),
    "exports.SettingsManager = { inMemory() {} };",
  );
  await writeFile(
    path.join(core, "package-manager.js"),
    "exports.DefaultPackageManager = class { async resolve() { return { extensions: [] }; } };",
  );
  await writeFile(
    path.join(core, "resource-loader.js"),
    "exports.DefaultResourceLoader = class { getExtensions() { return { extensions: [], errors: [] }; } };",
  );
  const site = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(
      `<!doctype html><title>App</title><h1>Notes</h1><button onclick="document.querySelector('h1').textContent='Saved'">Save</button>`,
    );
  });
  server = site;
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  return { created, url: `http://127.0.0.1:${(site.address() as AddressInfo).port}/` };
}

describe("ui-critique CLI", () => {
  it("documents its targets", async () => {
    workspace = await createEvalWorkspace("ui-critique-help");
    const result = await runPioneer(workspace, ["ui-critique", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("android:PACKAGE");
  });

  it.skipIf(!ready)("lets sandboxed reviewers use the app only through the gateway", async () => {
    const { created, url } = await setup();
    const output = path.join(created.root, "critique");
    const result = await runPioneer(created, [
      "ui-critique",
      "--target",
      url,
      "--model",
      "scripted/eyes",
      "--panel",
      "visual",
      "--pi-home",
      created.piHome,
      "--output",
      output,
    ]);
    const log = await readFile(path.join(output, "work-log.jsonl"), "utf8").catch(() => "");
    expect(result.exitCode, `${result.stderr}\n${result.stdout}\n${log}`).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "complete", verdict: "ship" });
    expect(await readFile(path.join(output, "report.md"), "utf8")).toContain("Matter of taste.");
  });
});
