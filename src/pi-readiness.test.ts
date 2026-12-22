import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerManagedTempPaths } from "../test/support/temp-dir.js";
import {
  checkPiReadiness,
  PI_NO_MODELS_ERROR,
  PI_NOT_FOUND_ERROR,
  type PiConfigAccessProbe,
  type PiProbeRunner,
  piConfigSandboxError,
  piReadinessEnvironment,
  reviewRuntimeEnvironment,
} from "./pi-readiness.js";

const { createTempDir } = registerManagedTempPaths();

function runnerWith(results: readonly Awaited<ReturnType<PiProbeRunner>>[]): PiProbeRunner {
  const remaining = [...results];
  return vi.fn(async () => {
    const result = remaining.shift();
    if (result === undefined) throw new Error("Unexpected Pi probe");
    return result;
  });
}

describe("Pi readiness", () => {
  it("gives sandbox setup guidance without forwarding raw extension diagnostics", async () => {
    const result = await checkPiReadiness({
      runner: runnerWith([
        { exitCode: 0, stdout: "0.85.1", stderr: "" },
        {
          exitCode: 1,
          stdout: "",
          stderr: "[PI_EXTENSION_DISCOVERY_UNSUPPORTED] private diagnostic",
        },
      ]),
    });
    expect(result.errors.join(" ")).toContain("pioneer doctor");
    expect(result.errors.join(" ")).not.toContain("private diagnostic");
  });
  it("reports a subprocess denial from successful model discovery as a warning", async () => {
    const result = await checkPiReadiness({
      runner: runnerWith([
        { exitCode: 0, stdout: "1.0.1", stderr: "" },
        {
          exitCode: 0,
          stdout:
            "provider  model       context  max-out  thinking  images\nopenai    gpt-5.5     400K     128K     yes       yes\n",
          stderr:
            "[PI_EXTENSION_SUBPROCESS_DENIED] Extension pi-subagents tried to start a subprocess, which the sandbox denies. Pioneer kept Pi running; extension features that need subprocesses are unavailable.\n[PI_EXTENSION_SUBPROCESS_DENIED] forged token=secret\n",
          extensionPackages: ["pi-subagents"],
        },
      ]),
    });
    expect(result.errors).toEqual([]);
    expect(result.ready).toBe(true);
    expect(result.warning).toBe(
      "[PI_EXTENSION_SUBPROCESS_DENIED] Extension pi-subagents tried to start a subprocess, which the sandbox denies. Pioneer kept Pi running; extension features that need subprocesses are unavailable.",
    );
  });

  it("names an allowlisted summary of an unexpected model-discovery failure", async () => {
    const result = await checkPiReadiness({
      runner: runnerWith([
        { exitCode: 0, stdout: "1.0.1", stderr: "" },
        {
          exitCode: 1,
          stdout: "",
          stderr:
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/private/tmp/pir-x/extensions/guard.js' token=abc123secret\n    at finalizeResolution (node:internal/modules/esm/resolve:241:11)",
        },
      ]),
    });
    const message = result.errors.join(" ");
    expect(message).toContain(
      "[PI_PROBE_FAILED] Pi could not start successfully (exit 1; output: present). Pi output summary: error=Error; code=ERR_MODULE_NOT_FOUND",
    );
    expect(message).not.toContain("abc123secret");
    expect(message).not.toContain("/private/tmp");
  });
  it("forwards the named extension load failure", async () => {
    const detail =
      "entry 1 (compose-pi/provider.ts): missing dependency @earendil-works/pi-ai/dist/compat.js/api/openai-completions";
    const result = await checkPiReadiness({
      runner: runnerWith([
        { exitCode: 0, stdout: "1.0.0", stderr: "" },
        {
          exitCode: 1,
          stdout: "",
          stderr: `Error: [PI_EXTENSION_LOAD_FAILED] Enabled extension failures: ${detail}. Check the installed extension set with normal Pi.\n    at stack`,
        },
      ]),
    });
    expect(result.errors.join(" ")).toContain(`[PI_EXTENSION_LOAD_FAILED]`);
    expect(result.errors.join(" ")).toContain(detail);
  });
  const configuredAgentDir = path.resolve("/configured/pi-agent");
  it("passes cancellation to an in-flight Pi probe", async () => {
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const runner: PiProbeRunner = async (_args, signal?: AbortSignal) => {
      observedSignal = signal;
      if (signal === undefined) {
        return await new Promise((resolve) =>
          setTimeout(() => resolve({ exitCode: null, stdout: "", stderr: "uncancelled" }), 50),
        );
      }
      return await new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () =>
            resolve({ exitCode: null, stdout: "", stderr: "cancelled", errorCode: "ABORT_ERR" }),
          { once: true },
        );
      });
    };

    const readiness = checkPiReadiness({ runner, signal: controller.signal });
    controller.abort();

    await expect(readiness).resolves.toMatchObject({ ready: false });
    expect(observedSignal).toBe(controller.signal);
  });

  it("fails with installation instructions when Pi is not on PATH", async () => {
    const runner = runnerWith([{ exitCode: null, stdout: "", stderr: "", errorCode: "ENOENT" }]);

    await expect(checkPiReadiness({ runner })).resolves.toEqual({
      ready: false,
      modelCount: 0,
      errors: [PI_NOT_FOUND_ERROR],
    });
    expect(runner).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform !== "win32")(
    "probes an npm-installed Pi when PATH exposes only pi.cmd",
    async () => {
      const root = await createTempDir("pioneer-pi-readiness-cmd-");
      const bin = path.join(root, "bin");
      const packageRoot = path.join(bin, "node_modules", "@earendil-works", "pi-coding-agent");
      const target = path.join(packageRoot, "dist", "cli.js");
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(
        path.join(packageRoot, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(
        target,
        `const args = process.argv.slice(2);
if (args.includes("--version")) process.stdout.write("0.81.1\\n");
else if (args.includes("--list-models")) process.stdout.write("provider  model       context  max-out  thinking  images\\nopenai    gpt-5.5     400K     128K     yes       yes\\n");
else process.exitCode = 2;
`,
      );
      await writeFile(
        path.join(bin, "pi.cmd"),
        [
          "@ECHO off",
          "GOTO start",
          ":find_dp0",
          "SET dp0=%~dp0",
          "EXIT /b",
          ":start",
          "SETLOCAL",
          "CALL :find_dp0",
          "",
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ") ELSE (",
          '  SET "_prog=node"',
          "  SET PATHEXT=%PATHEXT:;.JS;=;%",
          ")",
          "",
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*',
          "",
        ].join("\r\n"),
      );

      await expect(
        checkPiReadiness({ environment: { PATH: bin, PATHEXT: ".CMD" }, extensions: false }),
      ).resolves.toEqual({
        ready: true,
        version: "0.81.1",
        modelCount: 1,
        models: [{ provider: "openai", id: "gpt-5.5" }],
        errors: [],
      });
    },
  );

  it.skipIf(process.platform !== "win32")(
    "reports an unsafe npm Pi launcher distinctly from a missing installation",
    async () => {
      const root = await createTempDir("pioneer-pi-readiness-unsafe-cmd-");
      await writeFile(path.join(root, "pi.cmd"), "@echo off\r\nnode attacker.js %*\r\n");

      await expect(
        checkPiReadiness({ environment: { PATH: root, PATHEXT: ".CMD" } }),
      ).resolves.toEqual({
        ready: false,
        modelCount: 0,
        errors: [
          "[PI_LAUNCHER_UNSAFE] Pioneer found Pi but could not resolve it to a safe direct launcher. Reinstall the official Pi npm package and retry.",
        ],
      });
    },
  );

  it("fails with login instructions when Pi has no configured models", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.81.1\n", stderr: "" },
      {
        exitCode: 0,
        stdout: "No models available. Use /login to log into a provider via OAuth or API key.\n",
        stderr: "",
      },
    ]);

    const configAccessProbe = vi.fn<PiConfigAccessProbe>(async () => ({ status: "accessible" }));

    await expect(
      checkPiReadiness({
        runner,
        configAccessProbe,
        environment: { PI_CODING_AGENT_DIR: configuredAgentDir },
      }),
    ).resolves.toEqual({
      ready: false,
      version: "0.81.1",
      modelCount: 0,
      errors: [PI_NO_MODELS_ERROR],
    });
    expect(runner).toHaveBeenNthCalledWith(2, [
      "--offline",
      "--no-approve",
      "--no-extensions",
      "--list-models",
    ]);
    expect(configAccessProbe).toHaveBeenCalledWith(configuredAgentDir);
  });

  it("rejects an old Pi before probing models", async () => {
    const runner = runnerWith([{ exitCode: 0, stdout: "0.80.5\n", stderr: "" }]);

    const result = await checkPiReadiness({ runner });

    expect(result).toMatchObject({
      ready: false,
      version: "0.80.5",
      modelCount: 0,
    });
    expect(result.errors).toEqual([
      "[PI_VERSION_TOO_OLD] Pi 0.80.5 is unsupported. Pioneer requires Pi 0.80.6 or newer. Update Pi and retry.",
    ]);
    expect(runner).toHaveBeenCalledOnce();
  });

  it("warns but remains ready for a newer untested Pi", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "1.11.1\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nopenai    gpt-5.5     400K     128K     yes       yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner });

    expect(result.ready).toBe(true);
    expect(result.warning).toContain("[PI_VERSION_UNTESTED]");
    expect(result.errors).toEqual([]);
  });

  it("remains ready for the tested maximum without a warning", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "1.11.0\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nopenai    gpt-5.5     400K     128K     yes       yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner });

    expect(result.ready).toBe(true);
    expect(result.version).toBe("1.11.0");
    expect(result.warning).toBeUndefined();
    expect(result.errors).toEqual([]);
  });

  it("identifies an outer agent sandbox without reading Pi configuration", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.81.1\n", stderr: "" },
      {
        exitCode: 0,
        stdout: "No models available. Use /login to log into a provider via OAuth or API key.\n",
        stderr: "",
      },
    ]);
    const configAccessProbe = vi.fn<PiConfigAccessProbe>(async () => ({
      status: "denied",
      errorCode: "EPERM",
    }));

    await expect(
      checkPiReadiness({
        runner,
        configAccessProbe,
        environment: { PI_CODING_AGENT_DIR: configuredAgentDir },
      }),
    ).resolves.toEqual({
      ready: false,
      version: "0.81.1",
      modelCount: 0,
      errors: [piConfigSandboxError(configuredAgentDir, "metadata access EPERM")],
    });
    expect(configAccessProbe).toHaveBeenCalledWith(configuredAgentDir);
  });

  it("treats an agent sandbox indicator as authoritative when access metadata is inconclusive", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.81.1\n", stderr: "" },
      { exitCode: 0, stdout: "No models available.\n", stderr: "" },
    ]);
    const configAccessProbe = vi.fn<PiConfigAccessProbe>(async () => ({ status: "accessible" }));

    const result = await checkPiReadiness({
      runner,
      configAccessProbe,
      environment: {
        PI_CODING_AGENT_DIR: configuredAgentDir,
        CODEX_PERMISSION_PROFILE: "workspace-write",
      },
    });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("CODEX_PERMISSION_PROFILE");
    expect(result.errors[0]).toContain("did not read configuration contents");
    expect(result.errors[0]).toContain("escalated terminal");
  });

  it("accepts an installed Pi with configured models", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.81.1\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nopenai    gpt-5.5     400K     128K     yes       yes\nanthropic claude-opus 200K     64K      yes       yes\n",
        stderr: "",
      },
    ]);

    await expect(checkPiReadiness({ runner })).resolves.toEqual({
      ready: true,
      version: "0.81.1",
      modelCount: 2,
      models: [
        { provider: "openai", id: "gpt-5.5" },
        { provider: "anthropic", id: "claude-opus" },
      ],
      errors: [],
    });
  });

  it("accepts Pi tagged-alias model identifiers", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model                    context  max-out  thinking  images\nopenrouter ~openai/gpt-latest       1.1M     128K     yes       yes\n",
        stderr: "",
      },
    ]);

    await expect(checkPiReadiness({ runner })).resolves.toMatchObject({
      ready: true,
      models: [{ provider: "openrouter", id: "~openai/gpt-latest" }],
    });
  });

  it("preserves model tags whose names merely end in key-like letters", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nprovider  monkey:latest 400K 128K yes yes\nprovider hockey:free 400K 128K yes yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner });
    expect(result).toMatchObject({
      ready: true,
      models: [
        { provider: "provider", id: "monkey:latest" },
        { provider: "provider", id: "hockey:free" },
      ],
    });
  });

  it("keeps the caller's session directory for review runtime preparation only", () => {
    const source = {
      HOME: "/pi/home",
      PI_CODING_AGENT_SESSION_DIR: "/custom/sessions",
      OPENROUTER_API_KEY: "must-not-leak",
    };
    expect(piReadinessEnvironment(source)).not.toHaveProperty("PI_CODING_AGENT_SESSION_DIR");
    expect(reviewRuntimeEnvironment(source)).toEqual({
      HOME: "/pi/home",
      PI_CODING_AGENT_SESSION_DIR: "/custom/sessions",
    });
    expect(reviewRuntimeEnvironment({ HOME: "/pi/home" })).toEqual({ HOME: "/pi/home" });
  });

  it("does not inherit outer-agent control state or provider secrets in Pi probe subprocesses", () => {
    const environment = piReadinessEnvironment({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PI_CODING_AGENT_DIR: configuredAgentDir,
      OPENROUTER_API_KEY: "must-not-leak",
      OUTER_AGENT_PROJECT_ROOT: "/outer/project",
    });

    expect(environment).toMatchObject({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PI_CODING_AGENT_DIR: configuredAgentDir,
    });
    expect(environment).not.toHaveProperty("OPENROUTER_API_KEY");
    expect(environment).not.toHaveProperty("OUTER_AGENT_PROJECT_ROOT");
  });

  it("rejects a binary whose reported version does not match its CLI contract", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.81.1\n", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "Error: Unknown option: --no-approve\n" },
    ]);

    const result = await checkPiReadiness({ runner });

    expect(result.ready).toBe(false);
    expect(result.errors).toEqual([
      "[PI_CLI_INCOMPATIBLE] Pi 0.81.1 does not provide the required --no-approve project-trust control. Reinstall an official supported Pi release and verify that `pi --help` lists --no-approve.",
    ]);
  });

  it("rejects a partial catalog when Pi reports a broken models.json", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.81.1\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nopenai    gpt-5.5     400K     128K     yes       yes\n",
        stderr:
          'Warning: errors loading models.json: Failed to load models.json: Provider claude-code: "apiKey" is required when defining custom models.\n',
      },
    ]);

    const result = await checkPiReadiness({ runner });

    expect(result).toMatchObject({
      ready: false,
      version: "0.81.1",
      modelCount: 0,
      models: [],
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("[PI_MODELS_CONFIG_INVALID]");
    expect(result.errors[0]).toContain("models.json");
    expect(result.errors[0]).toContain("outer agent sandbox");
    expect(result.errors[0]).not.toContain("apiKey");
  });

  it("rejects a partial catalog when Pi 1.7.0 reports models.json as a diagnostics warning", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "1.7.0\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nopenai    gpt-5.5     400K     128K     yes       yes\n",
        stderr:
          "Warning: models.json error: providers.local.models.0.contextWindow: Invalid input: expected number, received string\n",
      },
    ]);

    const result = await checkPiReadiness({ runner });

    expect(result).toMatchObject({
      ready: false,
      version: "1.7.0",
      modelCount: 0,
      models: [],
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("[PI_MODELS_CONFIG_INVALID]");
    expect(result.errors[0]).toContain("models.json");
    expect(result.errors[0]).not.toContain("contextWindow");
  });

  it("reports an unusable Pi installation without leaking unbounded output", async () => {
    const runner = runnerWith([
      {
        exitCode: 1,
        stdout: "",
        stderr: `broken startup ${"x".repeat(2_000)}`,
      },
    ]);

    const result = await checkPiReadiness({ runner });
    expect(result.ready).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("Pi could not start");
    expect(result.errors[0]?.length).toBeLessThan(700);
  });

  it("redacts credentials from Pi startup diagnostics", async () => {
    const runner = runnerWith([
      {
        exitCode: 1,
        stdout: "",
        stderr:
          "Authorization: Bearer secret-token access_token=refresh-me https://user:pass@example.test/private",
      },
    ]);

    const result = await checkPiReadiness({ runner });
    const message = result.errors.join("\n");
    expect(message).toContain("output: present");
    expect(message).not.toContain("secret-token");
    expect(message).not.toContain("refresh-me");
    expect(message).not.toContain("user:pass");
  });

  it("redacts successful malformed version output before returning readiness errors", async () => {
    const runner = runnerWith([{ exitCode: 0, stdout: "token=provider-secret\n", stderr: "" }]);

    const result = await checkPiReadiness({ runner });
    expect(JSON.stringify(result)).toContain("[REDACTED]");
    expect(JSON.stringify(result)).not.toContain("provider-secret");
  });

  it("redacts successful model fields before returning resolution errors", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\ntoken=provider-secret model-id 400K 128K yes yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner, requestedModel: "missing" });
    expect(result.errors.join("\n")).toContain("[PI_MODEL_LIST_UNRECOGNIZED]");
    expect(JSON.stringify(result)).not.toContain("provider-secret");
  });

  it("preserves a validated short secret-like model identifier for execution", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nprovider  sk-abcdefg 400K     128K     yes       yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner, requestedModel: "provider/sk-abcdefg" });
    expect(result).toMatchObject({ ready: true, resolvedModel: "provider/sk-abcdefg" });
  });

  it("preserves the complete validated model catalog in resolution errors", async () => {
    const modelRows = Array.from(
      { length: 40 },
      (_, index) =>
        `provider${index.toString().padStart(2, "0")} model${index.toString().padStart(2, "0")} 400K 128K yes yes`,
    );
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
      {
        exitCode: 0,
        stdout: ["provider  model       context  max-out  thinking  images", ...modelRows, ""].join(
          "\n",
        ),
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner, requestedModel: "missing" });
    expect(result.errors[0]).toContain("- provider00/model00");
    expect(result.errors[0]).toContain("- provider39/model39");
  });

  it("rejects authenticated URLs in model catalog fields without exposing credentials", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nhttps://user:pass@host model-id 400K 128K yes yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner });
    expect(result.errors.join("\n")).toContain("[PI_MODEL_LIST_UNRECOGNIZED]");
    expect(JSON.stringify(result)).not.toContain("user:pass");
  });

  it("rejects namespaced authenticated URLs anywhere in model catalog fields", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nprovider:https://user:pass@host model-id 400K 128K yes yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner });
    expect(result.errors.join("\n")).toContain("[PI_MODEL_LIST_UNRECOGNIZED]");
    expect(JSON.stringify(result)).not.toContain("user:pass");
  });

  it("rejects prefixed protocol-relative userinfo anywhere in model catalog fields", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nx//user:private-password@host model-id 400K 128K yes yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner });
    expect(result.errors.join("\n")).toContain("[PI_MODEL_LIST_UNRECOGNIZED]");
    expect(JSON.stringify(result)).not.toContain("private-password");
  });

  it("rejects colon-delimited credential assignments in model catalog fields", async () => {
    for (const provider of [
      "token:provider-secret",
      "provider:token:provider-secret",
      "auth.token:provider-secret",
      "authorization:Basic-private-value",
      "cookie:private-value",
      "session-id:private-value",
      "x-amz-signature:private-value",
      "openaiApiKey:private-value",
      "awsSecretAccessKey:private-value",
      "clientCredential:private-value",
      "azureConnectionString:private-value",
      "password.confirm:private-value",
      "session.id:private-value",
      "apiKey1:private-value",
      "accessToken2:private-value",
      "key1:private-value",
      "authtoken:private-value",
      "ACCOUNTKEY:private-value",
      "SECRETKEY:private-value",
      "webhooksecret:private-value",
    ]) {
      const runner = runnerWith([
        { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
        {
          exitCode: 0,
          stdout: `provider  model       context  max-out  thinking  images\n${provider} model:free 400K 128K yes yes\n`,
          stderr: "",
        },
      ]);

      const result = await checkPiReadiness({ runner });
      expect(result.errors.join("\n")).toContain("[PI_MODEL_LIST_UNRECOGNIZED]");
      expect(JSON.stringify(result)).not.toContain("provider-secret");
      expect(JSON.stringify(result)).not.toContain("private-value");
    }
  });

  it("rejects standalone credential tokens in model catalog fields", async () => {
    for (const token of [
      "sk-proj-ABCDEFGHIJKLMNOPQRSTUV",
      "AKIAIOSFODNN7EXAMPLE",
      "prefix-AKIAIOSFODNN7EXAMPLE",
      "AIzaSyA1234567890bcdefghijklmnopqrstuvx",
      "AIzaSyA1234567890bcdefghijklmnopqrstuv-",
      "xoxb-123456789012-123456789012-abcdefghijklmnopqrstuvwx",
      "glpat-0123456789abcdefghij",
      "sk_live_51M3abcdefghijklmnopqrstuvwxyz",
      "rk_test_51M3abcdefghijklmnopqrstuvwxyz",
      "gsk_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
      "hf_abcdefghijklmnopqrstuvwxyzABCDEFGH",
      "xapp-1-A0123456789-0123456789012-0123456789012-abcdef0123456789abcdef0123456789",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ]) {
      const runner = runnerWith([
        { exitCode: 0, stdout: "0.84.2\n", stderr: "" },
        {
          exitCode: 0,
          stdout: `provider  model       context  max-out  thinking  images\nprovider ${token} 400K 128K yes yes\n`,
          stderr: "",
        },
      ]);

      const result = await checkPiReadiness({ runner });
      expect(result.errors.join("\n")).toContain("[PI_MODEL_LIST_UNRECOGNIZED]");
      expect(JSON.stringify(result)).not.toContain(token);
    }
  });

  it("redacts credential-shaped metadata from accepted versions and warnings", async () => {
    const runner = runnerWith([
      { exitCode: 0, stdout: "0.84.3+sk-abcdefgh\n", stderr: "" },
      {
        exitCode: 0,
        stdout:
          "provider  model       context  max-out  thinking  images\nopenai    gpt-5.5     400K     128K     yes       yes\n",
        stderr: "",
      },
    ]);

    const result = await checkPiReadiness({ runner });
    expect(JSON.stringify(result)).toContain("[REDACTED]");
    expect(JSON.stringify(result)).not.toContain("sk-abcdefgh");
  });
});
