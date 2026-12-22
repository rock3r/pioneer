import {
  openPiDecisionRuntime,
  type PiDecisionModel,
  type PiDecisionOutcome,
  type PiDecisionQuestion,
  type PiDecisionRuntime,
} from "../pi-decision.js";
import type { DiffComment } from "./extract.js";
import { assertPiCommentScoring, createPiCommentScorer } from "./pi.js";
import {
  COMMENT_CATEGORIES,
  type CommentCategory,
  type CommentScores,
  commentEvidencePolicy,
  commentQuestions,
} from "./providers.js";

export type PiModelType = "decision" | "chat";

export interface CommentBatchReport {
  modelType(type: PiModelType): void;
  scores(index: number, scores: CommentScores): void;
  failure(index: number, error: unknown): void;
}

export type CommentBatchScorer = (
  comments: readonly DiffComment[],
  scope: string,
  report: CommentBatchReport,
) => Promise<void>;

/** Bounds the scores lost when one sandboxed worker fails or is interrupted. */
const DECISION_BATCH_SIZE = 32;

const decisionQuestions: Readonly<Record<string, PiDecisionQuestion>> = Object.fromEntries(
  COMMENT_CATEGORIES.map((category) => [
    category,
    {
      type: "bool",
      instructions: `${commentEvidencePolicy} ${commentQuestions[category]}`,
      criteria: {
        true: "Every condition in the question holds for this comment.",
        false: "At least one condition in the question does not hold for this comment.",
      },
    },
  ]),
);

function decisionFailure(outcome: Exclude<PiDecisionOutcome, { probabilities: unknown }>): Error {
  const { status } = outcome;
  if (status === undefined || (status >= 200 && status < 300))
    return new Error(
      "[COMMENT_PI_DECISION_FAILED] Pi's decision model returned no usable answer. Check the provider's network access and credentials.",
    );
  const hint =
    status === 401 || status === 403
      ? " Check the credential and model permissions in Pi."
      : status === 429
        ? " Check the provider quota."
        : "";
  return new Error(`[COMMENT_PI_DECISION_FAILED] HTTP ${status}.${hint}`);
}

function selectDecisionModel(
  model: string,
  requested: PiModelType | undefined,
  runtime: PiDecisionRuntime | undefined,
): PiDecisionModel | undefined {
  const matches = (runtime?.models ?? []).filter(
    ({ provider, id }) => `${provider}/${id}`.toLowerCase() === model.toLowerCase(),
  );
  const exact = matches.find(({ provider, id }) => `${provider}/${id}` === model);
  if (exact === undefined && matches.length > 1)
    throw new Error(
      "[COMMENT_PI_DECISION_AMBIGUOUS] Several decision models match this name when letter case is ignored. Copy the exact name from `pioneer models --type decision`.",
    );
  const match = exact ?? matches[0];
  if (match?.available === true) return match;
  if (match !== undefined)
    throw new Error(
      "[COMMENT_PI_DECISION_UNAVAILABLE] Pi has no usable credential for this decision model. Sign in or store the API key in Pi, because the sandbox does not receive API-key environment variables. Pass --pi-model-type chat to use a chat model with the same name.",
    );
  if (requested !== "decision") return undefined;
  throw new Error(
    runtime === undefined
      ? "[COMMENT_PI_DECISION_UNSUPPORTED] Decision models require the official Pi package, version 0.99.0 or newer."
      : "[COMMENT_PI_DECISION_UNKNOWN] Pi has no decision model with this name. List names with `pioneer models --type decision`.",
  );
}

async function scoreDecisions(
  runtime: PiDecisionRuntime,
  model: PiDecisionModel,
  comments: readonly DiffComment[],
  scope: string,
  report: CommentBatchReport,
  signal: AbortSignal | undefined,
): Promise<void> {
  for (let start = 0; start < comments.length; start += DECISION_BATCH_SIZE) {
    signal?.throwIfAborted();
    const batch = comments.slice(start, start + DECISION_BATCH_SIZE);
    let outcomes: readonly PiDecisionOutcome[];
    try {
      outcomes = await runtime.classify(
        model,
        batch.map(({ text, context }) => ({ taskScope: scope, comment: text, context })),
        decisionQuestions,
      );
    } catch {
      signal?.throwIfAborted();
      const error = new Error(
        "[COMMENT_PI_TRANSPORT_FAILED] Pi failed during sandboxed decision scoring",
      );
      for (const offset of batch.keys()) report.failure(start + offset, error);
      continue;
    }
    for (const [offset, outcome] of outcomes.entries()) {
      if ("probabilities" in outcome)
        report.scores(
          start + offset,
          outcome.probabilities as Readonly<Record<CommentCategory, number>>,
        );
      else report.failure(start + offset, decisionFailure(outcome));
    }
  }
}

async function scoreChat(
  model: string,
  comments: readonly DiffComment[],
  scope: string,
  report: CommentBatchReport,
  signal: AbortSignal | undefined,
): Promise<void> {
  const score = createPiCommentScorer(model, signal);
  for (const [index, comment] of comments.entries()) {
    signal?.throwIfAborted();
    try {
      report.scores(index, await score(comment, scope));
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      report.failure(index, error);
    }
  }
}

/**
 * Scores comments with Pi's native decision-model API when the exact name belongs to a decision
 * model. A chat model is used only when the operator names one, never because a decision failed.
 */
export function createPiCommentBatchScorer(
  model: string,
  requested: PiModelType | undefined,
  signal?: AbortSignal,
): CommentBatchScorer {
  assertPiCommentScoring(model);
  return async (comments, scope, report) => {
    if (comments.length === 0) return;
    if (requested !== "chat") {
      let runtime: PiDecisionRuntime | undefined;
      try {
        runtime = await openPiDecisionRuntime({
          requestedModel: model,
          network: "provider-only",
          ...(signal === undefined ? {} : { signal }),
        });
      } catch {
        signal?.throwIfAborted();
        throw new Error(
          "[COMMENT_PI_READINESS_FAILED] Verify native sandbox support and that Pi and its models.json load normally. For a chat model, --pi-model-type chat skips decision-model discovery",
        );
      }
      try {
        const selected = selectDecisionModel(model, requested, runtime);
        if (runtime !== undefined && selected !== undefined) {
          report.modelType("decision");
          await scoreDecisions(runtime, selected, comments, scope, report, signal);
          return;
        }
      } finally {
        await runtime?.close().catch(() => {
          throw new Error(
            "[COMMENT_PI_CLEANUP_FAILED] Pioneer could not remove the private Pi scoring runtime",
          );
        });
      }
    }
    report.modelType("chat");
    await scoreChat(model, comments, scope, report, signal);
  };
}
