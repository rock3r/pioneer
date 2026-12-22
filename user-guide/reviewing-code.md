# Reviewing code

## Ask through an agent

With the plugin installed, use ordinary language:

> Ask Pi to review the current working-tree changes with xAI Grok at max thinking. Focus on sandbox escapes and regressions.

> Have Pi compare this implementation with `/path/to/reference-project`, which should be read-only.

> Ask Pi to review the local deployment too; it may access LAN services but must not modify the repository.

The portable Agent Plugin and the Codex and Claude adapters all call `pioneer review`. The CLI owns the shared review implementation.

## Describe the review target

Pioneer grants access to a source directory. For Git-target reviews, the controller collects bounded read-only Git context on every platform. Use Git 2.45 or newer and set `--source` to the repository root.

Prefer an explicit `--git` target. Without it, Pioneer infers conservative scopes from Git-target prompts. GitHub pull requests cannot serve as Git targets.

In a partial clone, pass `--allow-partial-clone` after making the required objects available locally. Pioneer inspects Git offline.

### Working tree

```bash
pioneer review \
  --source "$PWD" \
  --git working-tree \
  --prompt "Review tracked and untracked working-tree changes against HEAD. Ignore unrelated pre-existing files."
```

### Staged changes

```bash
pioneer review \
  --source "$PWD" \
  --git staged \
  --prompt "Review only the staged changes. Check the surrounding code when needed for correctness."
```

### Commit or branch comparison

```bash
pioneer review \
  --source "$PWD" \
  --git commit:abc123 \
  --prompt "Review commit abc123 against its first parent. Report regressions introduced by that commit."
```

```bash
pioneer review \
  --source "$PWD" \
  --git range:origin/main...HEAD \
  --prompt "Review the changes on this branch compared with origin/main using the merge base."
```

## Add read-only reference material

Use repeated `--allow-read` grants for specifications, sibling repositories, generated APIs, or reference implementations:

```bash
pioneer review \
  --source "$PWD" \
  --allow-read /absolute/path/to/specifications \
  --allow-read /absolute/path/to/reference-project \
  --prompt "Review this implementation against both granted reference directories."
```

Pi cannot see arbitrary neighboring directories. Grant each required directory explicitly.

## Observe a review in real time

Pioneer creates a private JSONL work log before readiness checks or Pi startup. It immediately prints `[PIONEER_WORK_LOG] ABSOLUTE_PATH` on stderr. Tail the file to inspect review activity.

Five-second `heartbeat` records show the last sanitized Pi event, idle duration, RPC and stderr byte counts, and child process ID. They exclude prompts, model text, and tool content.

Pass `--work-log` to choose an exact create-only destination:

```bash
pioneer review \
  --source "$PWD" \
  --work-log /absolute/path/review.jsonl \
  --prompt "Review this source tree."
```

The target must be absolute, absent, and outside every actor-visible grant. Its parent must be an existing writable directory without a symlink. [Getting started](getting-started.md) lists the default platform log directories.

Windows custom targets inherit their parent ACL. Use the default unless the parent is already private to your user. A write failure or the 16 MiB per-run cap stops the review.

## Persist a report

Pioneer prints the report to stdout and saves every verified final report in a private default directory. It prints `[PIONEER_REPORT] ABSOLUTE_PATH` on stderr.

During execution, that path is a protected reservation. It can contain an ownership marker or report bytes during publication. Read it as a completed durable report only after terminal success. Use `--report` to choose another controller-owned target:

```bash
pioneer review \
  --source "$PWD" \
  --prompt "Review the working tree." \
  --report /absolute/path/to/review.md
```

The report path must be absolute, absent, and outside every source, reference, and writable grant. Pioneer writes it after Pi settles, exits zero, and returns a non-empty report.

Stdout receives the same Markdown. If saving fails, Pioneer keeps the stdout report and exits nonzero with `[REVIEW_REPORT_WRITE_FAILED]`.

Use `--allow-write` only when Pi itself must create artifacts during the review:

```bash
mkdir -p /absolute/path/to/review-artifacts
pioneer review \
  --source "$PWD" \
  --allow-write /absolute/path/to/review-artifacts \
  --prompt "Review the working tree and save supporting analysis under the granted artifact directory."
```

An explicit write grant is a real host capability. It must not overlap the source or a read-only grant.

Pioneer removes private scratch after every run. After a failed new review, it retains a bounded opaque native Pi session only when it proves containment. If stderr includes `[REVIEW_RPC_OUTPUT_LIMIT]` and `[PIONEER_REVIEW_RESUME] TOKEN`, retry exactly:

```bash
pioneer review --resume TOKEN
```

Resume keeps the source, grants, model, thinking, Pi-home, and network policy unchanged. Only timeout, RPC bound, and controller-owned output paths can change. Windows requires a fresh `--allow-unsandboxed-windows` acknowledgement.

Use `--no-resume` for a new review only when the caller explicitly requests ephemeral execution without session retention.

## Choose network scope

- `--network full` is the review default and permits public destinations and other LAN hosts through the proxy.
- `--network public` uses public destinations by default and accepts explicit host grants.
- `--network provider-only` restricts DNS and connections to the selected model provider and explicit host grants.

All native tiers block loopback, host interface addresses, and metadata destinations through the proxy. Use `--allow-host` and `--block-host` for individual names, wildcard subdomains, IP addresses, or CIDRs. The `[PIONEER_NETWORK]` line reports the effective policy. Windows reviews rely on the host's network policy. [Sandbox and path grants](sandbox-and-paths.md#network-modes)

For compatible models, `--controller-provider-auth` keeps the credential in the controller and gives Pi a per-run placeholder. [Controller-only provider authentication](sandbox-and-paths.md#controller-only-provider-authentication)

## Check changed comments

Comments can show that a change skips a requirement, dismisses an edge case, leaves required work for later, relies on an unverified guess, or cuts a corner. This example checks staged comments against the task scope in `task.md`.

```bash
pioneer check-comments --source . --git staged --scope-file task.md --json --fail-on-findings
```

The default direct decision API receives the task scope, candidate comments, and nearby diff context. Direct decision APIs run independently of Pi and work on Windows.

On macOS or Linux, you can use a decision model already configured in Pi `0.99.0` or newer. List the available names, then pass one with `--provider pi`:

```bash
pioneer models --type decision
```

```bash
pioneer check-comments --source . --git staged --scope-file task.md \
  --provider pi --model typesafe/jev-latest --json --fail-on-findings
```

Pioneer uses credentials stored in Pi. API-key environment variables do not reach the sandbox.

Prefer a dedicated decision model for routine checks. General-purpose LLMs typically cost more per comment and can miss findings or flag valid comments. You can explicitly choose an LLM by passing a qualified name from `pioneer models --no-extensions`. Pi runs without tools in the native sandbox and returns self-estimated scores. If a decision API fails, Pioneer reports incomplete scoring. CI jobs and agent integrations must never automatically retry with an LLM.

A completed check with findings exits `2` when you pass `--fail-on-findings`. Incomplete scoring exits `3`. [Comment-check CLI reference](../docs/CLI-REFERENCE.md#pioneer-check-comments)

## Set a timeout

Reviews default to 15 minutes:

```bash
pioneer review \
  --source "$PWD" \
  --timeout-ms 1800000 \
  --prompt "Perform a deep architectural review."
```

On timeout the Pi process is killed and temporary state is removed.
