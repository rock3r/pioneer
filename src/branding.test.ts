import { access, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));

describe("Pioneer distribution identity", () => {
  it("uses the Pioneer identity across npm and the client-specific plugin formats", async () => {
    const packageManifest = await readJson("package.json");
    const codexManifest = await readJson("plugins/pioneer/.codex-plugin/plugin.json");
    const claudeManifest = await readJson("plugins/pioneer/.claude-plugin/plugin.json");
    const codexMarketplace = await readJson(".agents/plugins/marketplace.json");
    const claudeMarketplace = await readJson(".claude-plugin/marketplace.json");

    expect(packageManifest.name).toBe("@rock3r/pioneer");
    expect(packageManifest.bin).toEqual({ pioneer: "dist/review-cli.js" });
    expect(packageManifest.main).toBe("./dist/index.js");
    expect(packageManifest.types).toBe("./dist/index.d.ts");
    expect(packageManifest.exports).toEqual({
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
      },
      "./package.json": "./package.json",
    });
    expect(packageManifest.files).toContain("plugins/pioneer/");
    expect(codexManifest.name).toBe("pioneer");
    expect(codexManifest.interface.displayName).toBe("Pioneer");
    expect(codexManifest.interface.composerIcon).toBe("./assets/pioneer-mascot.png");
    expect(codexManifest.interface.logo).toBe("./assets/pioneer-mascot.png");
    expect(codexManifest.interface.logoDark).toBe("./assets/pioneer-mascot.png");
    expect(claudeManifest.name).toBe("pioneer");
    expect(claudeManifest.displayName).toBe("Pioneer");
    expect(codexMarketplace.name).toBe("pioneer");
    expect(codexMarketplace.interface.displayName).toBe("Pioneer");
    expect(claudeMarketplace.name).toBe("pioneer");
    expect(codexMarketplace.plugins[0].source.path).toBe("./plugins/pioneer");
    expect(claudeMarketplace.plugins[0].source).toBe("./plugins/pioneer");
    await access("plugins/pioneer/skills/pioneer/SKILL.md");
    await access("plugins/pioneer/assets/pioneer-mascot.png");
    await access("plugins/pioneer/assets/pioneer-banner.jpg");
  });

  it("publishes an Agent Plugins 1.0 portable manifest", async () => {
    const packageManifest = await readJson("package.json");
    const portableManifest = await readJson("plugins/pioneer/plugin.json");
    const pluginReadme = await readFile("plugins/pioneer/README.md", "utf8");

    expect(portableManifest).toEqual({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "pioneer",
      version: packageManifest.version,
      description:
        "Delegate sandboxed code reviews to Pi on macOS and Linux, and check changed comments for skipped work.",
      author: {
        name: "Pioneer contributors",
      },
      homepage: "https://github.com/rock3r/pioneer#readme",
      repository: "https://github.com/rock3r/pioneer",
      license: "UEL-1.0",
      keywords: ["code-review", "pi", "sandbox", "models"],
    });

    await access("plugins/pioneer/skills/pioneer/SKILL.md");
    expect(pluginReadme).toContain(
      "https://github.com/rock3r/pioneer/blob/main/user-guide/plugins.md",
    );
  });

  it("requires agent integrations to preserve review terminal evidence", async () => {
    const skill = await readFile("plugins/pioneer/skills/pioneer/SKILL.md", "utf8");

    expect(skill).toContain(
      "description: Delegate a code review from a coding agent to the locally installed Pi coding agent.",
    );
    expect(skill).toContain("license: UEL-1.0");
    expect(skill).not.toContain("from Codex or Claude Code");
    expect(skill).toContain("run `pioneer doctor` before the first review");
    expect(skill).toContain("outside any enclosing agent sandbox");
    expect(skill).toContain("Do not use `--network none`");
    expect(skill).toContain("exit status is zero");
    expect(skill).toContain("stdout contains a non-empty report");
    expect(skill).toContain("Preserve the command's exit status, stdout, and stderr");
    expect(skill).toContain("session ID");
    expect(skill).toContain("does not use `fs.watch`");
    expect(skill).toContain("Read the report to determine the findings");
    expect(skill).toContain(
      "A no-findings result must explicitly say that the review found no issues",
    );
    expect(skill).toContain("Windows custom targets inherit their parent directory ACL");
  });

  it("routes CI and release sandbox setup through the unified CLI", async () => {
    for (const workflow of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
      const source = await readFile(workflow, "utf8");
      expect(source).toContain("dist/review-cli.js eval install-linux");
      expect(source).not.toContain("dist/eval-run-cli.js");
    }
  });

  it("keeps the installed-artifact smoke in the cross-platform release matrix", async () => {
    const [workflow, releasing] = await Promise.all([
      readFile(".github/workflows/release.yml", "utf8"),
      readFile("docs/RELEASING.md", "utf8"),
    ]);

    expect(workflow).toMatch(
      /verify-package:[\s\S]*os: \[ubuntu-latest, macos-latest, windows-latest\][\s\S]*pnpm run package:smoke release/,
    );
    // package:smoke builds first, so the job needs pnpm and the development dependencies.
    const verifyPackage = /\n {2}verify-package:\n([\s\S]*?)\n {2}\S/.exec(workflow)?.[1];
    expect(verifyPackage).toMatch(
      /pnpm\/action-setup[\s\S]*pnpm install --frozen-lockfile[\s\S]*pnpm run package:smoke release/,
    );
    expect(releasing).toContain("installs the tested-maximum real Pi npm package");
    expect(releasing).toContain("npm's generated `pi.cmd`");
    expect(releasing).toContain("invokes the installed `pioneer.cmd doctor`");
    expect(releasing).toContain("retains `WINDOWS_STRICT_ISOLATION_UNAVAILABLE`");
    expect(releasing).toContain("rejects `PI_NOT_FOUND` or `PI_LAUNCHER_UNSAFE` regressions");
  });

  it("pins pnpm 10 for development installs without constraining npm consumers", async () => {
    const packageManifest = await readJson("package.json");
    expect(packageManifest.packageManager).toMatch(/^pnpm@10\.\d+\.\d+$/);
    expect(packageManifest.engines).toEqual({ node: ">=22.19.0" });
    expect(packageManifest.files).not.toContain("pnpm-lock.yaml");
    expect(packageManifest.files).not.toContain("pnpm-workspace.yaml");
    await access("pnpm-lock.yaml");
    await expect(access("package-lock.json")).rejects.toMatchObject({ code: "ENOENT" });

    const workspace = await readFile("pnpm-workspace.yaml", "utf8");
    expect(workspace).toMatch(/onlyBuiltDependencies:\s*\[\]/);

    for (const workflow of [
      ".github/workflows/ci.yml",
      ".github/workflows/release.yml",
      ".github/workflows/deep-review.yml",
    ]) {
      const source = await readFile(workflow, "utf8");
      expect(source).toContain("pnpm/action-setup");
      expect(source).toContain("cache: pnpm");
      expect(source).toContain("pnpm install --frozen-lockfile");
      expect(source).not.toContain("npm ci");
      expect(source).not.toContain("cache: npm");
    }

    const release = await readFile(".github/workflows/release.yml", "utf8");
    expect(release).toContain("npm pack --pack-destination release");
    expect(release).toContain("npm publish ./release/*.tgz --access public");
    expect(release).toContain("pnpm run pi:compat:latest");
    expect(release).not.toContain("pnpm run pi:compat:smoke --");
    expect(release).not.toContain("pnpm run release:verify --");
    const ci = await readFile(".github/workflows/ci.yml", "utf8");
    expect(ci).not.toContain("pnpm run pi:compat:smoke --");
  });
});
