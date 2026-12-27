#!/usr/bin/env node
import path from "node:path";
import { runCheckCommentsCli } from "./check-comments/command.js";
import { cliErrorMessage } from "./cli-error.js";
import { runDeepReviewCli } from "./deep-review-command.js";
import { CliUsageError } from "./diagnostics.js";
import { runDoctor } from "./doctor.js";
import { runEvalCli } from "./eval-command.js";
import { runGitHubDeepReviewCli } from "./github/deep-review/command.js";
import { formatModelCatalog, modelCatalogJson } from "./model-catalog-output.js";
import { PIONEER_VERSION } from "./package-metadata.js";
import { openPiDecisionRuntime } from "./pi-decision.js";
import { checkPiReadiness } from "./pi-readiness.js";
import { canonicalControllerOutputPath } from "./review/isolation.js";
import { validateRpcOutputLimitMiB } from "./review/rpc-limits.js";
import { resumeReview, runReview } from "./review/runner.js";
import { openReviewWorkLog } from "./review/work-log.js";
import { parseReviewCliArgs } from "./review-cli-args.js";
import { REVIEW_USAGE } from "./review-cli-usage.js";
import { isThinkingLevel } from "./thinking-level.js";
import { runUiCritiqueCli } from "./ui-critique/command.js";
import { checkForUpdate, type UpdateCheckResult } from "./update-check.js";
import { runUpdateCommand } from "./update-command.js";

function usage(): never {
  throw new CliUsageError(REVIEW_USAGE);
}

function takeOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) usage();
  args.splice(index, 2);
  return value;
}

function takeFlag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function automaticallyCheckForUpdates(cliArgs: readonly string[]): boolean {
  const [subcommand] = cliArgs;
  if (subcommand === "check-update" || subcommand === "update" || subcommand === "check-comments") {
    return false;
  }
  return !(
    cliArgs.length === 1 &&
    (subcommand === "--version" ||
      subcommand === "-v" ||
      subcommand === "--help" ||
      subcommand === "-h")
  );
}

function reportUpdate(result: UpdateCheckResult): void {
  if (!result.updateAvailable || result.latestVersion === undefined) return;
  process.stderr.write(
    `Update available: Pioneer ${PIONEER_VERSION} -> ${result.latestVersion}. Run \`pioneer update\` to install it.\n`,
  );
}

async function main(): Promise<void> {
  const cliArgs = process.argv.slice(2);
  const updateCheck = automaticallyCheckForUpdates(cliArgs)
    ? checkForUpdate({ currentVersion: PIONEER_VERSION }).catch(() => undefined)
    : undefined;
  try {
    if (cliArgs.length === 1 && (cliArgs[0] === "--version" || cliArgs[0] === "-v")) {
      process.stdout.write(`${PIONEER_VERSION}\n`);
      return;
    }
    if (
      cliArgs[0] !== "eval" &&
      cliArgs[0] !== "deep-review" &&
      cliArgs[0] !== "check-comments" &&
      cliArgs[0] !== "github" &&
      cliArgs[0] !== "ui-critique" &&
      (cliArgs.includes("--help") || cliArgs.includes("-h"))
    ) {
      process.stdout.write(`${REVIEW_USAGE}\n`);
      return;
    }
    const [subcommand, ...rawArgs] = cliArgs;
    if (subcommand === "check-comments") {
      process.exitCode = await runCheckCommentsCli(rawArgs);
      return;
    }
    if (subcommand === "eval") {
      await runEvalCli(rawArgs, "pioneer eval");
      return;
    }
    if (subcommand === "deep-review") {
      await runDeepReviewCli(rawArgs, "pioneer deep-review");
      return;
    }
    if (subcommand === "ui-critique") {
      try {
        process.exitCode = await runUiCritiqueCli(rawArgs);
      } catch (error) {
        // 1 means that a finished critique recommends changes, so a failure must differ from it.
        process.stderr.write(`${cliErrorMessage(error)}\n`);
        process.exitCode = error instanceof CliUsageError ? 2 : 3;
      }
      return;
    }
    if (subcommand === "github") {
      const [githubSubcommand, ...githubArgs] = rawArgs;
      if (githubSubcommand !== "deep-review") usage();
      await runGitHubDeepReviewCli(githubArgs, "pioneer github deep-review");
      return;
    }
    if (subcommand === "check-update") {
      if (rawArgs.length > 0) usage();
      const result = await checkForUpdate({ currentVersion: PIONEER_VERSION, force: true });
      process.stdout.write(
        result.updateAvailable && result.latestVersion !== undefined
          ? `Update available: Pioneer ${PIONEER_VERSION} -> ${result.latestVersion}. Run \`pioneer update\` to install it.\n`
          : `Pioneer ${PIONEER_VERSION} is already up to date.\n`,
      );
      return;
    }
    if (subcommand === "update") {
      await runUpdateCommand(rawArgs);
      return;
    }
    if (subcommand === "doctor") {
      const args = [...rawArgs];
      const noExtensions = takeFlag(args, "--no-extensions");
      if (args.length > 0) usage();
      const result = await runDoctor(!noExtensions);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (!result.supported) process.exitCode = 1;
      return;
    }
    if (subcommand === "models") {
      const args = [...rawArgs];
      const logPath = takeOption(args, "--work-log");
      const piHomeSource = takeOption(args, "--pi-home");
      const type = takeOption(args, "--type") ?? "chat";
      const json = takeFlag(args, "--json");
      const noExtensions = takeFlag(args, "--no-extensions");
      if (args.length > 0 || (type !== "chat" && type !== "decision")) usage();
      // Decision-model discovery never loads or stages user extensions.
      if (type === "decision" && logPath !== undefined) usage();
      const environment =
        piHomeSource === undefined
          ? process.env
          : { ...process.env, PI_CODING_AGENT_DIR: path.resolve(piHomeSource) };
      if (type === "decision") {
        const runtime = await openPiDecisionRuntime({ environment, network: "full" });
        if (runtime === undefined)
          throw new Error(
            "[PI_DECISION_UNSUPPORTED] Decision models require the official Pi package, version 0.99.0 or newer.",
          );
        const models = runtime.models.filter((model) => model.available);
        await runtime.close();
        process.stdout.write(
          json
            ? `${JSON.stringify(modelCatalogJson(runtime.version, models), null, 2)}\n`
            : formatModelCatalog(models),
        );
        return;
      }
      const workLog =
        logPath === undefined
          ? undefined
          : await openReviewWorkLog(await canonicalControllerOutputPath(logPath, "work log"));
      let readiness: Awaited<ReturnType<typeof checkPiReadiness>>;
      try {
        readiness = await checkPiReadiness({
          environment,
          extensions: !noExtensions,
          ...(workLog === undefined
            ? {}
            : {
                onExtensionSnapshot: (event) => workLog.record("extension_snapshot", { ...event }),
              }),
        });
      } finally {
        workLog?.close();
      }
      if (!readiness.ready) throw new Error(readiness.errors.join("\n"));
      if (readiness.warning !== undefined) {
        process.stderr.write(`WARNING: ${readiness.warning}\n`);
      }
      const models = readiness.models ?? [];
      process.stdout.write(
        json
          ? `${JSON.stringify(modelCatalogJson(readiness.version ?? "unknown", models), null, 2)}\n`
          : formatModelCatalog(models),
      );
      return;
    }
    if (subcommand !== "review") usage();
    const parsed = parseReviewCliArgs(rawArgs);
    const {
      sourceDir,
      prompt,
      model,
      thinkingText,
      piHomeSource,
      piHomeIncludes,
      allowReadPaths,
      allowWritePaths,
      reportPath,
      workLogPath,
      networkText,
      networkSpecified,
      timeoutText,
      maxRpcOutputMbText,
      noResume,
      resumeToken,
      gitTargets,
      allowPartialClone,
      gitSymlinkRoots,
      androidRepoRoots,
      allowUnsandboxedWindows,
    } = parsed;
    const timeoutMs = timeoutText === undefined ? undefined : Number(timeoutText);
    const maxRpcOutputBytes =
      maxRpcOutputMbText === undefined
        ? undefined
        : validateRpcOutputLimitMiB(Number(maxRpcOutputMbText));
    if (resumeToken !== undefined) {
      if (
        sourceDir !== undefined ||
        prompt !== undefined ||
        model !== undefined ||
        thinkingText !== undefined ||
        piHomeSource !== undefined ||
        piHomeIncludes.length > 0 ||
        allowReadPaths.length > 0 ||
        allowWritePaths.length > 0 ||
        gitTargets.length > 0 ||
        allowPartialClone ||
        gitSymlinkRoots.length > 0 ||
        androidRepoRoots.length > 0 ||
        networkText !== "full" ||
        noResume ||
        parsed.noExtensions ||
        parsed.controllerProviderAuth ||
        networkSpecified ||
        parsed.allowHosts.length > 0 ||
        parsed.blockHosts.length > 0 ||
        parsed.remaining.length > 0 ||
        (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
      ) {
        usage();
      }
      const result = await resumeReview({
        resumeToken,
        onNetworkPolicy: (message) => process.stderr.write(message + "\n"),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(maxRpcOutputBytes === undefined ? {} : { maxRpcOutputBytes }),
        ...(reportPath === undefined ? {} : { reportPath }),
        ...(workLogPath === undefined ? {} : { workLogPath }),
        allowUnsandboxedWindows,
        onWorkLogReady: (logPath) => process.stderr.write(`[PIONEER_WORK_LOG] ${logPath}\n`),
        onReportReady: (reportFile) => process.stderr.write(`[PIONEER_REPORT] ${reportFile}\n`),
      });
      if (result.warning) process.stderr.write(`WARNING: ${result.warning}\n`);
      process.stdout.write(`${result.report}\n`);
      if (result.resumeToken !== undefined) {
        process.stderr.write(`[PIONEER_REVIEW_RESUME] ${result.resumeToken}\n`);
      }
      if (result.cleanupError !== undefined) {
        process.stderr.write(`${result.cleanupError}\n`);
        process.exitCode = 1;
      }
      if (result.reportWriteError !== undefined) {
        process.stderr.write(`${result.reportWriteError}\n`);
        process.exitCode = 1;
      }
      if (result.workLogWriteError !== undefined) {
        process.stderr.write(`${result.workLogWriteError}\n`);
        process.exitCode = 1;
      }
      return;
    }
    if (
      !sourceDir ||
      !prompt ||
      resumeToken !== undefined ||
      parsed.remaining.length > 0 ||
      !["full", "public", "provider-only", "none"].includes(networkText) ||
      (thinkingText !== undefined && !isThinkingLevel(thinkingText)) ||
      (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
    )
      usage();
    const result = await runReview({
      ...(parsed.noExtensions ? { extensions: false } : {}),
      ...(parsed.controllerProviderAuth ? { controllerProviderAuth: true } : {}),
      sourceDir: path.resolve(sourceDir),
      prompt,
      allowReadPaths,
      allowWritePaths,
      piHomeIncludes,
      ...(reportPath === undefined ? {} : { reportPath }),
      ...(workLogPath === undefined ? {} : { workLogPath }),
      onWorkLogReady: (logPath) => process.stderr.write(`[PIONEER_WORK_LOG] ${logPath}\n`),
      // Preserve the actionable diagnostic for the retired CLI spelling.
      network: networkText as "full" | "public" | "provider-only",
      ...(parsed.allowHosts.length ? { allowHosts: parsed.allowHosts } : {}),
      ...(parsed.blockHosts.length ? { blockHosts: parsed.blockHosts } : {}),
      onNetworkPolicy: (message) => process.stderr.write(message + "\n"),
      allowUnsandboxedWindows,
      ...(model === undefined ? {} : { model }),
      ...(thinkingText === undefined ? {} : { thinking: thinkingText }),
      ...(piHomeSource === undefined ? {} : { piHomeSource: path.resolve(piHomeSource) }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(maxRpcOutputBytes === undefined ? {} : { maxRpcOutputBytes }),
      ...(noResume ? { resumable: false } : {}),
      ...(gitTargets.length === 0 ? {} : { gitTargets }),
      ...(allowPartialClone ? { allowPartialClone } : {}),
      ...(gitSymlinkRoots.length === 0 ? {} : { gitSymlinkRoots }),
      ...(androidRepoRoots.length === 0 ? {} : { androidRepoRoots }),
      onReportReady: (reportFile) => process.stderr.write(`[PIONEER_REPORT] ${reportFile}\n`),
    });
    if (result.warning) process.stderr.write(`WARNING: ${result.warning}\n`);
    process.stdout.write(`${result.report}\n`);
    if (result.resumeToken !== undefined) {
      process.stderr.write(`[PIONEER_REVIEW_RESUME] ${result.resumeToken}\n`);
    }
    if (result.cleanupError !== undefined) {
      process.stderr.write(`${result.cleanupError}\n`);
      process.exitCode = 1;
    }
    if (result.reportWriteError !== undefined) {
      process.stderr.write(`${result.reportWriteError}\n`);
      process.exitCode = 1;
    }
    if (result.workLogWriteError !== undefined) {
      process.stderr.write(`${result.workLogWriteError}\n`);
      process.exitCode = 1;
    }
  } finally {
    if (updateCheck !== undefined) {
      const result = await updateCheck;
      if (result !== undefined) reportUpdate(result);
    }
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${cliErrorMessage(error)}\n`);
  process.exitCode = 1;
});
