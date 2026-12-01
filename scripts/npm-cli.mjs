import { existsSync } from "node:fs";
import path from "node:path";

export function npmCliCommand(
  args,
  nodeExecutable = process.execPath,
  platform = process.platform,
) {
  const pathApi = platform === "win32" ? path.win32 : path;
  const nodeDirectory = pathApi.dirname(nodeExecutable);
  const npmCliPath =
    platform === "win32"
      ? pathApi.join(nodeDirectory, "node_modules", "npm", "bin", "npm-cli.js")
      : pathApi.join(nodeDirectory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  return [nodeExecutable, npmCliPath, ...args];
}

export function systemNpmCliPaths(platform = process.platform) {
  if (platform === "win32") return [];
  const paths = [
    "/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js",
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
    "/usr/lib/node_modules/npm/bin/npm-cli.js",
  ];
  return platform === "linux" ? [...paths, "/usr/share/nodejs/npm/bin/npm-cli.js"] : paths;
}

export function resolveNpmCli(nodeExecutable = process.execPath, platform = process.platform) {
  const [, bundled] = npmCliCommand([], nodeExecutable, platform);
  if (existsSync(bundled)) return bundled;
  if (platform === "win32") {
    throw new Error("The npm CLI bundled with the running Node distribution is unavailable");
  }
  for (const candidate of systemNpmCliPaths(platform)) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("A trusted npm executable is unavailable");
}
