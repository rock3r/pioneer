import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { deviceExtensionFiles } from "./actor.js";

const root = path.resolve(import.meta.dirname, "..", "..");

describe("device extension", () => {
  it("grants the sandbox every module the extension loads", async () => {
    const files = deviceExtensionFiles(root);
    for (const file of files.filter((entry) => entry.endsWith(".js"))) {
      const source = file.replace(`${path.sep}dist${path.sep}`, `${path.sep}src${path.sep}`);
      const text = await readFile(source.replace(/\.js$/, ".ts"), "utf8");
      for (const match of text.matchAll(
        /^(?:import|export|\})(?! type)[^;]*?from "(\.[^"]+)";/gm,
      )) {
        expect(files, `${file} imports ${match[1]}`).toContain(
          path.resolve(path.dirname(file), match[1] ?? ""),
        );
      }
    }
  });
});
