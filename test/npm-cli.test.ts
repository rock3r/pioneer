import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { npmCliCommand, resolveNpmCli } from "../src/update-check.js";

it("launches npm through Node and npm-cli.js on Windows", () => {
  expect(npmCliCommand(["pack", "--silent"], "C:\\nodejs\\node.exe", "win32")).toEqual([
    "C:\\nodejs\\node.exe",
    "C:\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
    "pack",
    "--silent",
  ]);
});

it("uses the POSIX Node distribution layout off Windows", () => {
  expect(npmCliCommand(["install"], "/usr/local/bin/node", "linux")).toEqual([
    "/usr/local/bin/node",
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
    "install",
  ]);
});

it("resolves the Node distribution npm CLI and runs it through process.execPath", () => {
  const npmCli = resolveNpmCli();
  expect(npmCli).toMatch(/npm-cli\.js$/);
  const result = spawnSync(process.execPath, [npmCli, "--version"], {
    encoding: "utf8",
    shell: false,
  });
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
});

it("fails closed when Windows Node has no bundled npm CLI", () => {
  expect(() => resolveNpmCli("/missing/node.exe", "win32")).toThrow(
    "The npm CLI bundled with the running Node distribution is unavailable",
  );
});

it("keeps package smoke off the Windows npm.cmd shim", async () => {
  const source = await readFile("scripts/package-smoke.mjs", "utf8");
  expect(source).toContain('from "../dist/update-check.js"');
  expect(source).toContain("resolveNpmCli()");
  expect(source).not.toMatch(/run\("npm"/);
});
