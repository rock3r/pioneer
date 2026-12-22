import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  macosFallbackDeveloperReadPaths,
  macosPrivateToolEnvironment,
  macosRuntimeReadPaths,
  macosSystemToolReadPaths,
  selectedMacosDeveloperDir,
} from "./macos-runtime.js";

function resolver(links: Readonly<Record<string, string>>): (candidate: string) => Promise<string> {
  return async (candidate) => {
    const target = links[candidate];
    if (target === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return target;
  };
}

interface FakeBinary {
  readonly libraries?: readonly string[];
  readonly rpaths?: readonly string[];
}

function loadCommands(
  binaries: Readonly<Record<string, FakeBinary>>,
): (files: readonly string[]) => Promise<string> {
  return async (files) =>
    files
      .flatMap((file) => [
        `${file}:`,
        "Load command 0",
        "          cmd LC_ID_DYLIB",
        "         name /opt/homebrew/opt/identity-only/lib/libself.dylib (offset 24)",
        ...(binaries[file]?.libraries ?? []).flatMap((name) => [
          "Load command 1",
          "          cmd LC_LOAD_DYLIB",
          "      cmdsize 56",
          `         name ${name} (offset 24)`,
        ]),
        ...(binaries[file]?.rpaths ?? []).flatMap((rpath) => [
          "Load command 2",
          "          cmd LC_RPATH",
          "      cmdsize 32",
          `         path ${rpath} (offset 12)`,
        ]),
      ])
      .join("\n");
}

describe("macOS runtime library read paths", () => {
  const cellar = "/opt/homebrew/Cellar";
  const node = `${cellar}/node/26.15.1/bin/node`;
  const libnode = `${cellar}/node/26.15.1/lib/libnode.147.dylib`;

  it("follows Homebrew Node's shared library and the libraries that it loads", async () => {
    const uv = `${cellar}/libuv/1.52.0/lib/libuv.1.dylib`;
    const hash = `${cellar}/abseil/1/lib/libabsl_hash.dylib`;
    const city = `${cellar}/abseil/1/lib/libabsl_city.dylib`;
    const icu = `${cellar}/icu4c@79/79.1/lib/libicuuc.79.dylib`;
    const icuData = `${cellar}/icu4c@79/79.1/lib/libicudata.79.dylib`;
    const paths = await macosRuntimeReadPaths("/opt/homebrew/bin/node", {
      platform: "darwin",
      resolve: resolver({
        "/opt/homebrew/bin/node": node,
        [libnode]: libnode,
        "/opt/homebrew/opt/libuv/lib/libuv.1.dylib": uv,
        "/opt/homebrew/opt/abseil/lib/libabsl_hash.dylib": hash,
        [city]: city,
        "/opt/homebrew/opt/icu4c@79/lib/libicuuc.79.dylib": icu,
        [icuData]: icuData,
      }),
      readLoadCommands: loadCommands({
        [node]: {
          libraries: ["@rpath/libnode.147.dylib", "/usr/lib/libSystem.B.dylib"],
          rpaths: ["@loader_path", "@loader_path/../lib"],
        },
        [libnode]: {
          libraries: [
            "/opt/homebrew/opt/libuv/lib/libuv.1.dylib",
            "/opt/homebrew/opt/abseil/lib/libabsl_hash.dylib",
            "/opt/homebrew/opt/icu4c@79/lib/libicuuc.79.dylib",
          ],
        },
        [hash]: { libraries: ["@rpath/libabsl_city.dylib"], rpaths: ["@loader_path"] },
        [icu]: { libraries: ["@loader_path/libicudata.79.dylib"] },
      }),
    });
    expect(new Set(paths)).toEqual(
      new Set([
        `${cellar}/node/26.15.1`,
        "/opt/homebrew/opt/libuv",
        `${cellar}/libuv/1.52.0`,
        "/opt/homebrew/opt/abseil",
        `${cellar}/abseil/1`,
        "/opt/homebrew/opt/icu4c@79",
        `${cellar}/icu4c@79/79.1`,
      ]),
    );
  });

  it("inherits rpaths from the loader and resolves the executable path", async () => {
    const shared = `${cellar}/node/26.15.1/lib/libshared.dylib`;
    const extra = `${cellar}/extra/1/lib/libextra.dylib`;
    await expect(
      macosRuntimeReadPaths(node, {
        platform: "darwin",
        resolve: resolver({ [node]: node, [shared]: shared, [extra]: extra }),
        readLoadCommands: loadCommands({
          [node]: {
            libraries: ["@executable_path/../lib/libshared.dylib"],
            rpaths: ["/opt/homebrew/Cellar/extra/1/lib"],
          },
          [shared]: { libraries: ["@rpath/libextra.dylib"] },
        }),
      }),
    ).resolves.toEqual([`${cellar}/node/26.15.1`, `${cellar}/extra/1`]);
  });

  it("grants no library outside Homebrew, even through an rpath or a symlink", async () => {
    const paths = await macosRuntimeReadPaths(node, {
      platform: "darwin",
      resolve: resolver({
        [node]: node,
        "/Users/someone/private/libsecret.dylib": "/Users/someone/private/libsecret.dylib",
        [`${cellar}/node/26.15.1/lib/liblink.dylib`]: "/Users/someone/private/liblink.dylib",
      }),
      readLoadCommands: loadCommands({
        [node]: {
          libraries: [
            "@rpath/libsecret.dylib",
            "@rpath/liblink.dylib",
            "@rpath/libmissing.dylib",
            "/Users/someone/private/libsecret.dylib",
          ],
          rpaths: ["/Users/someone/private", "@loader_path/../lib"],
        },
      }),
    });
    expect(paths).toEqual([`${cellar}/node/26.15.1`]);
  });

  it("adds nothing on other platforms", async () => {
    await expect(macosRuntimeReadPaths(node, { platform: "linux" })).resolves.toEqual([]);
  });

  it.runIf(process.platform === "darwin")("resolves the running Node executable", async () => {
    const paths = await macosRuntimeReadPaths(process.execPath);
    expect(paths.length).toBeGreaterThan(0);
    for (const broad of ["/", "/opt", "/opt/homebrew", "/opt/homebrew/Cellar", "/opt/homebrew/opt"])
      expect(paths).not.toContain(broad);
  });
});

describe("macOS system tool read paths (#87)", () => {
  it("grants the shell selector and the Command Line Tools developer directory", async () => {
    await expect(
      macosSystemToolReadPaths(
        "darwin",
        resolver({
          "/private/var/select": "/private/var/select",
          "/private/var/select/developer_dir": "/Library/Developer/CommandLineTools",
        }),
      ),
    ).resolves.toEqual(["/private/var/select", "/Library/Developer/CommandLineTools"]);
  });

  it("grants the whole Xcode bundle, whose tools load its Info.plist and SharedFrameworks", async () => {
    await expect(
      macosSystemToolReadPaths(
        "darwin",
        resolver({
          "/private/var/select": "/private/var/select",
          "/private/var/select/developer_dir": "/Applications/Xcode-beta.app/Contents/Developer",
          "/Library/Preferences/com.apple.dt.Xcode.plist":
            "/Library/Preferences/com.apple.dt.Xcode.plist",
        }),
      ),
    ).resolves.toEqual([
      "/private/var/select",
      "/Applications/Xcode-beta.app",
      // xcrun reads the Xcode license acceptance here and exits 69 when it cannot.
      "/Library/Preferences/com.apple.dt.Xcode.plist",
    ]);
  });

  it.each([
    "/",
    "/Library",
    "/Library/Developer",
    "/Users/someone/Developer",
    "/Applications",
    "/Applications/Xcode.app",
    "/private/var/select/../../etc",
  ])("does not widen the grant to an unexpected developer directory: %s", async (target) => {
    await expect(
      macosSystemToolReadPaths(
        "darwin",
        resolver({
          "/private/var/select": "/private/var/select",
          "/private/var/select/developer_dir": target,
        }),
      ),
    ).resolves.toEqual(["/private/var/select"]);
  });

  it("omits the Xcode preferences file when it is absent", async () => {
    await expect(
      macosSystemToolReadPaths(
        "darwin",
        resolver({
          "/private/var/select": "/private/var/select",
          "/private/var/select/developer_dir": "/Applications/Xcode.app/Contents/Developer",
        }),
      ),
    ).resolves.toEqual(["/private/var/select", "/Applications/Xcode.app"]);
  });

  it("omits paths that are absent on the host", async () => {
    await expect(macosSystemToolReadPaths("darwin", resolver({}))).resolves.toEqual([]);
  });

  it("uses the printed developer directory only when the selector symlink is absent", async () => {
    const identity = async (candidate: string): Promise<string> => candidate;
    await expect(
      selectedMacosDeveloperDir(
        "darwin",
        async () => "/Applications/Xcode.app/Contents/Developer\n",
        identity,
      ),
    ).resolves.toBe("/Applications/Xcode.app/Contents/Developer");
    await expect(
      selectedMacosDeveloperDir(
        "darwin",
        async () => "/Library/Developer/CommandLineTools",
        identity,
      ),
    ).resolves.toBe("/Library/Developer/CommandLineTools");
    await expect(
      selectedMacosDeveloperDir("darwin", async () => "/Users/someone/Developer", identity),
    ).resolves.toBeUndefined();
    await expect(
      selectedMacosDeveloperDir("linux", async () => "/Applications/Xcode.app"),
    ).resolves.toBeUndefined();
    await expect(
      macosFallbackDeveloperReadPaths("/Applications/Xcode.app/Contents/Developer", async () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }),
    ).resolves.toEqual(["/Applications/Xcode.app"]);
    await expect(macosFallbackDeveloperReadPaths("/")).resolves.toEqual([]);
    expect(macosPrivateToolEnvironment("/private/tmp/pioneer-eval-control/actor-scratch")).toEqual({
      xcrun_db: path.join("/private/tmp/pioneer-eval-control/actor-scratch", "xcrun_db"),
      GIT_CONFIG_NOSYSTEM: "1",
    });
  });

  it("adds nothing on other platforms", async () => {
    await expect(
      macosSystemToolReadPaths("linux", resolver({ "/private/var/select": "/private/var/select" })),
    ).resolves.toEqual([]);
  });
});
