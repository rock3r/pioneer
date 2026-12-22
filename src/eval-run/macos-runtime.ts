import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function packageRoot(candidate: string): string {
  const parts = candidate.split(path.posix.sep);
  const cellar = parts.indexOf("Cellar");
  if (cellar >= 0 && parts.length > cellar + 2) {
    return parts.slice(0, cellar + 3).join(path.posix.sep) || path.posix.sep;
  }
  const optPrefix = `${path.posix.sep}opt${path.posix.sep}homebrew${path.posix.sep}opt${path.posix.sep}`;
  if (candidate.startsWith(optPrefix) && parts.length > 4) {
    return parts.slice(0, 5).join(path.posix.sep) || path.posix.sep;
  }
  return path.posix.dirname(candidate);
}

const HOMEBREW_PREFIX = "/opt/homebrew/";

interface LoadCommands {
  readonly libraries: readonly string[];
  readonly rpaths: readonly string[];
}

/** Reads `otool -l` output for one or more files, keyed by the path that otool prints. */
function parseLoadCommands(output: string): ReadonlyMap<string, LoadCommands> {
  const files = new Map<string, { libraries: string[]; rpaths: string[] }>();
  let current: { libraries: string[]; rpaths: string[] } | undefined;
  let command = "";
  for (const line of output.split("\n")) {
    const file = /^(\/.*?)(?: \(architecture [^)]+\))?:$/.exec(line)?.[1];
    if (file !== undefined) {
      current = files.get(file) ?? { libraries: [], rpaths: [] };
      files.set(file, current);
      command = "";
      continue;
    }
    command = /^\s*cmd (LC_\w+)$/.exec(line)?.[1] ?? command;
    const value = /^\s*(?:name|path) (.+) \(offset \d+\)$/.exec(line)?.[1];
    if (value === undefined) continue;
    if (command === "LC_RPATH") current?.rpaths.push(value);
    else if (/^LC_(?:LOAD|LOAD_WEAK|REEXPORT|LAZY_LOAD|LOAD_UPWARD)_DYLIB$/.test(command))
      current?.libraries.push(value);
  }
  return files;
}

async function readLoadCommandsWithOtool(files: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("/usr/bin/otool", ["-l", ...files], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

export interface MacosRuntimeOperations {
  readonly platform?: NodeJS.Platform;
  readonly resolve?: (candidate: string) => Promise<string>;
  readonly readLoadCommands?: (files: readonly string[]) => Promise<string>;
}

/**
 * Read-only grants for an executable and the Homebrew libraries that it loads.
 *
 * Follows `@rpath`, `@loader_path` and `@executable_path` as dyld does, because Homebrew's
 * Node keeps its code in a shared library. Only Homebrew packages are granted, one by one.
 * A relative reference that leaves Homebrew adds nothing.
 */
export async function macosRuntimeReadPaths(
  executable: string,
  {
    platform = process.platform,
    resolve = realpath,
    readLoadCommands = readLoadCommandsWithOtool,
  }: MacosRuntimeOperations = {},
): Promise<string[]> {
  if (platform !== "darwin") return [];
  const main = await resolve(executable);
  const roots = new Set([packageRoot(main)]);
  const inspected = new Set([main]);
  // Each file keeps the rpaths of the files that loaded it, because dyld searches those too.
  let pending = new Map<string, readonly string[]>([[main, []]]);
  while (pending.size > 0) {
    const commands = parseLoadCommands(await readLoadCommands([...pending.keys()]));
    const next = new Map<string, readonly string[]>();
    for (const [file, inherited] of pending) {
      const { libraries, rpaths } = commands.get(file) ?? { libraries: [], rpaths: [] };
      const expand = (value: string): string =>
        path.posix.normalize(
          value
            .replace(/^@loader_path(?=\/|$)/, path.posix.dirname(file))
            .replace(/^@executable_path(?=\/|$)/, path.posix.dirname(main)),
        );
      const searched = [...rpaths.map(expand), ...inherited];
      for (const library of libraries) {
        const absolute = library.startsWith("/");
        const candidates = library.startsWith("@rpath/")
          ? searched.map((rpath) => path.posix.join(rpath, library.slice("@rpath/".length)))
          : [expand(library)];
        for (const candidate of candidates) {
          if (!candidate.startsWith(HOMEBREW_PREFIX)) continue;
          const canonical = await resolve(candidate).catch(() => undefined);
          if (canonical === undefined) continue;
          if (!absolute && !canonical.startsWith(HOMEBREW_PREFIX)) continue;
          roots.add(packageRoot(candidate));
          roots.add(packageRoot(canonical));
          if (!inspected.has(canonical)) {
            inspected.add(canonical);
            next.set(canonical, searched);
          }
          break;
        }
      }
    }
    pending = next;
  }
  return [...roots];
}

const MACOS_SELECT_ROOT = "/private/var/select";
const COMMAND_LINE_TOOLS = "/Library/Developer/CommandLineTools";
const XCODE_PREFERENCES = "/Library/Preferences/com.apple.dt.Xcode.plist";
const XCODE_DEVELOPER_DIR = /^(\/Applications\/[^/]+\.app)\/Contents\/Developer$/;

/**
 * `/bin/sh` reads its shell choice from `/private/var/select/sh`, and the `/usr/bin` Git
 * shim reads `developer_dir` there and then runs the selected toolchain. Grant the selector
 * and that toolchain read-only, but only for Command Line Tools or an Xcode bundle.
 */
export async function macosSystemToolReadPaths(
  platform: NodeJS.Platform = process.platform,
  resolve: (candidate: string) => Promise<string> = realpath,
): Promise<string[]> {
  if (platform !== "darwin") return [];
  let selectRoot: string;
  try {
    selectRoot = await resolve(MACOS_SELECT_ROOT);
  } catch {
    return [];
  }
  if (selectRoot !== MACOS_SELECT_ROOT) return [];
  let developerDir: string;
  try {
    developerDir = await resolve(path.posix.join(MACOS_SELECT_ROOT, "developer_dir"));
  } catch {
    return [selectRoot];
  }
  if (developerDir === COMMAND_LINE_TOOLS) {
    const preferences = await resolve(XCODE_PREFERENCES).catch(() => undefined);
    return preferences === XCODE_PREFERENCES
      ? [selectRoot, developerDir, preferences]
      : [selectRoot, developerDir];
  }
  // Xcode's tools read the bundle's Info.plist and load its SharedFrameworks, so grant the
  // whole application bundle read-only rather than only Contents/Developer.
  const xcodeBundle = XCODE_DEVELOPER_DIR.exec(developerDir)?.[1];
  if (xcodeBundle === undefined) return [selectRoot];
  // xcrun checks Xcode license acceptance in this one preferences file and exits 69 when
  // it cannot read it; Command Line Tools skip that check.
  const preferences = await resolve(XCODE_PREFERENCES).catch(() => undefined);
  return preferences === XCODE_PREFERENCES
    ? [selectRoot, xcodeBundle, preferences]
    : [selectRoot, xcodeBundle];
}

/**
 * The active developer directory when `/private/var/select/developer_dir` is absent.
 *
 * `xcode-select -p` is read-only and does not switch the system selection. Its stdout is
 * accepted only when it names Command Line Tools or an Xcode bundle, the same bound used
 * for the selector symlink.
 */
export async function selectedMacosDeveloperDir(
  platform: NodeJS.Platform = process.platform,
  printPath: () => Promise<string> = async () => {
    const { stdout } = await execFileAsync("/usr/bin/xcode-select", ["-p"], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 1024,
    });
    return stdout;
  },
  resolve: (candidate: string) => Promise<string> = realpath,
): Promise<string | undefined> {
  if (platform !== "darwin") return undefined;
  let printed: string;
  try {
    printed = (await printPath()).trim();
  } catch {
    return undefined;
  }
  if (printed.length === 0 || printed.includes("\0")) return undefined;
  let canonical: string;
  try {
    canonical = await resolve(printed);
  } catch {
    return undefined;
  }
  if (canonical === COMMAND_LINE_TOOLS || XCODE_DEVELOPER_DIR.test(canonical)) return canonical;
  return undefined;
}

/**
 * Read-only grants for a developer directory that is active without a selector symlink.
 * An unexpected path grants nothing, so a printed path cannot widen the sandbox.
 */
export async function macosFallbackDeveloperReadPaths(
  developerDir: string | undefined,
  resolve: (candidate: string) => Promise<string> = realpath,
): Promise<readonly string[]> {
  if (developerDir === undefined) return [];
  const toolchain =
    developerDir === COMMAND_LINE_TOOLS
      ? developerDir
      : XCODE_DEVELOPER_DIR.exec(developerDir)?.[1];
  if (toolchain === undefined) return [];
  const preferences = await resolve(XCODE_PREFERENCES).catch(() => undefined);
  return preferences === XCODE_PREFERENCES ? [toolchain, preferences] : [toolchain];
}

/**
 * xcrun ignores `TMPDIR` and writes its tool cache in the shared per-user temporary
 * directory. An absolute `xcrun_db` keeps that write inside the actor's private scratch,
 * so the shared cache used by unsandboxed commands stays ungranted.
 */
export function macosPrivateToolEnvironment(privateDir: string): Readonly<Record<string, string>> {
  return {
    xcrun_db: path.join(privateDir, "xcrun_db"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
}
