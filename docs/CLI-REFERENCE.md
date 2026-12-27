# CLI reference

## Executables

Build and link the source checkout to use the executable:

- `pioneer` — review readiness, model discovery, synchronous code reviews, comment checks, and isolated eval workflows.

Repository scripts build before running Pioneer:

```bash
pnpm pioneer review ...
pnpm pioneer doctor
```

## Version output

Print the installed Pioneer version without probing Pi:

```bash
pioneer --version
```

## Package updates

Normal commands start a background npm update check without waiting for it. Pioneer checks at most once every 24 hours and caches the newest published version. Any update notice goes to stderr after the command finishes. A failed check prints nothing and leaves the command's exit status unchanged.

Direct `pioneer check-comments` providers contact the configured decision endpoint. With explicit `--provider pi`, Pi uses the selected model's configured provider for scoring.

Force a check now:

```bash
pioneer check-update
```

For global npm updates, Pioneer forces that check first. If a newer version exists, it asks whether to print its changelog and install it. It runs `npm install --global @rock3r/pioneer@VERSION` to install.

```bash
pioneer update
pioneer update --changelog --yes
```

`--yes` or `-y` installs without prompts or changelog output. `--changelog` prints the changelog without asking. Combine `--changelog` and `--yes` to print it before a non-interactive install.

## `pioneer review`

```text
pioneer review --source DIR --prompt TEXT
  [--model PROVIDER/MODEL]
  [--thinking LEVEL]
  [--pi-home DIR]
  [--pi-home-include RELATIVE_PATH]...
  [--allow-read DIR]...
  [--allow-write DIR]...
  [--report FILE]
  [--work-log FILE]
  [--network full|public|provider-only] [--allow-host PATTERN]... [--block-host PATTERN]...
  [--git TARGET]...
  [--allow-git-symlink-root DIR]...
  [--allow-android-repo-root DIR]...
  [--timeout-ms N]
  [--max-rpc-output-mb N]
  [--no-resume]
  [--no-extensions]
  [--allow-unsandboxed-windows]

pioneer review --resume TOKEN
  [--timeout-ms N] [--max-rpc-output-mb N] [--report FILE] [--work-log FILE]
  [--allow-unsandboxed-windows]
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--source DIR` | required | Repository or source directory, mounted read-only on macOS/Linux |
| `--prompt TEXT` | required | Exact review request sent after the safety preamble |
| `--model NAME` | Pi default | Configured qualified model, unique model ID, or model with `:thinking` suffix |
| `--thinking LEVEL` | model/Pi default | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `--pi-home DIR` | `PI_CODING_AGENT_DIR` or `~/.pi/agent` | Source Pi agent directory to copy into the run |
| `--pi-home-include RELATIVE_PATH` | none | Review-only, repeatable exact path relative to the selected Pi home; may select otherwise skipped content but not hard exclusions |
| `--allow-read DIR` | none | Additional read-only directory; repeatable; exact broad system roots such as `/tmp` are refused |
| `--allow-write DIR` | none | Additional writable directory; repeatable, forbidden from overlapping read grants, and refused for broad or protected-system roots |
| `--git TARGET` | inferred for Git-target prompts | Repeatable controller Git inspection target: `working-tree`, `staged`, `untracked`, `commit:REF`, or `range:FROM...TO` / `range:FROM..TO`. Incompatible with `--resume`. |
| `--allow-partial-clone` | false | Inspect locally available objects in a partial clone. Git inspection runs offline. Resume reuses the original opt-in. |
| `--allow-git-symlink-root DIR` | none | Repeatable. Lets symbolic links in Git metadata resolve under this directory during controller Git collection. Refused for symbolic links, broad roots, and directories that are or contain your home or `/`. Not granted to the review actor. Incompatible with `--resume`, which reuses the stored canonical path and fails if it now resolves elsewhere. |
| `--allow-android-repo-root DIR` | none | Repeatable. Same as `--allow-git-symlink-root`, for the `.repo` directory of an Android `repo` checkout; the directory must be named `.repo` and hold `projects/` or `project-objects/`. |
| `--report FILE` | private default | Absolute controller-owned output path for the final report; must not exist, must not be visible to the review actor, and on macOS and Linux every folder above it must be owned by you or root and not writable by other users unless sticky |
| `--work-log FILE` | platform log directory | Absolute controller-owned create-only JSONL path; must not exist, contain control characters, or be visible to the review actor |
| `--network MODE` | `full` | Proxy destination policy. Evals default to `public`. |
| `--allow-host PATTERN`, `--block-host PATTERN` | none | Repeatable exact hostname, wildcard subdomain, IP address or CIDR. |
| `--timeout-ms N` | `900000` | Positive integer review timeout |
| `--max-rpc-output-mb N` | `20` | Integral cumulative Pi RPC stdout bound from 1 through 64 MiB |
| `--no-extensions` | false | Explicitly use built-in providers only; also available for models and doctor |
| `--no-resume` | false | Explicitly disables private native-session retention for this new review |
| `--allow-unsandboxed-windows` | false | Required acknowledgement for instruction-only Windows reviews |

Exit zero requires Pi to settle with a non-empty report. Pioneer prints the report to stdout and saves it privately. `--report` changes the default save target.

Before printing `[PIONEER_REPORT] ABSOLUTE_PATH` to stderr, Pioneer exclusively creates a private reservation file and a randomly named controller-owned sibling link. A random ownership marker binds the file to the controller's OS process-start identity. Pioneer writes verified report bytes through that inode. A separate random publication lease prevents retention from pruning it during writing.

If writing fails, Pioneer restores the marker. If target identity changes, it fails without overwriting or deleting the replacement. Failed runs remove only reservations they still own. After controller exit, retention reclaims abandoned reservation/publication siblings and inactive post-publication hard links. Cleanup after durable publication is best effort and cannot invalidate a delivered report.

If saving fails, stdout still contains the verified report. Pioneer retains a recoverable session when available and exits nonzero with `[REVIEW_REPORT_WRITE_FAILED]`. Diagnostics and warnings go to stderr.

Pioneer rejects `--network none` before Pi starts with `[REVIEW_NETWORK_DISABLED]`. The actor needs access to its model provider. Start a new review with `--network public`. Use `--network full` for LAN access. All native modes deny host interfaces, loopback and metadata destinations. Use an exact `--allow-loopback` port for an eval that needs a local service. `provider-only` limits DNS and connections to the resolved model's provider endpoint and explicit grants. Select a qualified model, a uniquely configured bare model, or set Pi's default model and provider. For an unknown endpoint, configure `models.json` or pass `--allow-host`. Windows cannot enforce host filters or provider-only networking.

RPC stdout has a cumulative 20 MiB default bound. Images that the model reads do not count. `--max-rpc-output-mb` accepts integral values from 1 through 64. Overflow terminates the process tree with `[REVIEW_RPC_OUTPUT_LIMIT]` and logs byte metadata. After the first 1,000 high-volume delta events, Pioneer batches metadata by type/subtype in five-second windows. The independent 16 MiB work-log cap still fails closed.

After strict failure, new reviews retain a private native Pi session only when Pioneer proves process-tree containment and finds a regular opaque session tree. A committed attempt cannot exceed 32 MiB/5,000 entries. This reserves room for the next crash-safe copy within the total archive cap of 64 MiB/10,000 entries.

Pioneer prints `[PIONEER_REVIEW_RESUME] TOKEN`. Resume keeps the stored source, grants, prompt scope, model, thinking, Pi-home, Git targets, and network policy unchanged. Only timeout, bounded RPC output, and controller-owned output paths can change. Windows always requires fresh acknowledgement.

Earlier archives using `--network none` fail with `[REVIEW_NETWORK_DISABLED]`. Start a new review with `--network public` or `--network full`. If `[REVIEW_RPC_OUTPUT_LIMIT]` and a resume token both appear, run exactly `pioneer review --resume TOKEN`. Tokenless failures cannot resume. `--no-resume` neither creates nor prunes the private resume store.

Pioneer prints `[PIONEER_WORK_LOG] ABSOLUTE_PATH` to stderr immediately after opening the controller-owned log. Without `--work-log`, it creates a unique `review-*.jsonl` file in:

- macOS: `~/Library/Logs/Pioneer/reviews/`;
- Linux: `${XDG_STATE_HOME:-~/.local/state}/pioneer/logs/reviews/`;
- Windows: `%LOCALAPPDATA%\Pioneer\Logs\reviews\`.

Pioneer writes each schema-versioned JSONL record synchronously before continuing, so `tail -f` sees it immediately. A dirty-log timer syncs to disk within one second, even while Pi is silent. Pioneer syncs again on close.

Records include timestamps, elapsed time, run/sequence IDs, controller stages, Pi process state, restricted RPC metadata, stderr byte activity, retries, and tool lifecycle. They also cover settlement, termination, and a five-second heartbeat while Pi RPC is active.

Pi-controlled strings appear only as allowlisted protocol values, tool-call hashes, booleans, or presence/byte-count metadata. Unknown event types use `unrecognized`. Known unsummarized Pi session event names use `unrecognizedEventType`; others use a short hash in `unrecognizedEventTypeHash`.

Logs exclude prompts, model text, thinking, tool arguments/output, unrestricted Pi reasons/diagnostics, queue contents, environment values, and credentials. Auto-created logs have a 16 MiB cap. Reaching it writes `work_log_truncated` and fails the review.

Private leases carry a nonce and OS process-start identity. A worker thread refreshes them even if the controller event loop hangs. Retention preserves an old-looking lease after suspend/resume or a clock step if PID and process identity still match. Legacy markers and temporarily unverifiable identities get one renewal interval. PID liveness alone never protects a current log.

Abandoned leases expire after crashes or PID reuse. Retention reclaims expired leases after default-log creation and lease removal on close. It prunes only inactive auto-named files toward the newest 100 total, including after large overlapping batches finish.

Both retention passes run bounded synchronous critical sections under a private cross-process lock. Lock publication atomically records PID, nonce, and OS process-start identity. Windows uses a narrow millisecond-scale hashed start-time window to allow clock-source rounding without practical PID reuse. Linux uses kernel boot/start ticks. macOS canonicalizes OS start time with the C locale and UTC.

Suspension preserves process identity; PID reuse changes it. Release checks the exact owner record before unlinking. Closing logs renew their leases until they own the lock and protect their targets. Retention prefers older last-write times, so concurrently finishing logs cannot delete each other while older completed logs remain.

Custom targets must be absolute and absent, with an existing writable non-symlink parent. Pioneer does not rotate custom targets outside its reserved auto-name pattern.

Windows custom targets inherit the parent directory ACL. POSIX mode bits do not establish a DACL. Pioneer cannot validate arbitrary Windows ACLs. Use the default path unless the custom parent is already private to you.

`[REVIEW_WORK_LOG_CREATE_FAILED]` means Pioneer could not create the requested log. `[REVIEW_WORK_LOG_WRITE_FAILED]` means real-time flushing failed after creation. Either failure stops the review.

Transport success confirms report delivery. The report itself states the review findings. A no-findings review still returns non-empty Markdown. Completion failures use these codes:

- `[REVIEW_REPORT_MISSING]`: Pi settled without a report.
- `[REVIEW_ASSISTANT_FAILED]`: Pi reported a failed or aborted assistant run. The message includes a sanitized cause when Pi supplied one.
- `[REVIEW_INPUT_UNAVAILABLE]`: an explicit source or `--allow-read` path could not be read before Pi started.
- `[REVIEW_RPC_INCOMPLETE]`: RPC ended before settling.
- `[REVIEW_PROCESS_FAILED]`: Pi settled with a report, then exited nonzero or by signal.
- `[REVIEW_PROCESS_CONTAINMENT_FAILED]`: Pioneer could not prove the tree stopped after child exit.
- `[REVIEW_RESUME_SESSION_INVALID]`: the native session was torn.
- `[REVIEW_RESUME_PI_VERSION_MISMATCH]`: the exact Pi version differed.
- `[REVIEW_RESUME_ATTEMPT_LIMIT]`: the bounded retry layout was exhausted.
- `[REVIEW_RESUME_IN_USE]`: another controller owned the active archive lease.
- The work-log failures above.

Containment, retry-layout, and in-use failures never issue a usable resume token.

## Controller-only provider authentication

Pass `--controller-provider-auth` to `review` or before the `--` separator in `eval run`. Select an exact `--model PROVIDER/MODEL` on the review or Pi command. Define the selected provider and model in the source Pi home's `models.json` with a public HTTPS `baseUrl` and an `openai-completions`, `openai-responses`, or `anthropic-messages` API.

Pioneer accepts a literal API key, Pi environment interpolation in the configured key, or a current standard bearer OAuth credential for an OpenAI-compatible API. Renew expired OAuth in Pi. Specialized OAuth transports and custom authentication headers are unsupported. Protected reviews disable extensions and resumption. Protected evals use the official Pi actor with user extensions disabled. Pi home includes, explicit extensions, `--pi-extension`, `--api-key`, and eval `--env` are incompatible with this mode.

Pioneer gives Pi a per-run placeholder and routes requests for the selected model through a private loopback gateway. The original credential stays in the controller. Windows does not support this option.

## `pioneer check-comments`

Check added or edited comments for skipped requirements, dismissed edge cases, unfinished TODOs, unverified assumptions, and cut corners within a task's scope. Direct decision APIs are available on macOS, Linux, and Windows and run independently of Pi.

```bash
pioneer check-comments --source . --git staged --scope-file task.md --json --fail-on-findings
git diff --no-color origin/main...HEAD |
  pioneer check-comments --diff-file - --scope "Implement retries for transient failures"
```

Choose one diff input and one task-scope input. Git mode accepts `staged`, `working-tree`, `commit:REF`, and `range:FROM...TO` or `range:FROM..TO`. Repeat `--git` or list multiple targets after it. Working-tree mode checks tracked changes. Use `--diff-file FILE` for a UTF-8 unified diff, or `--diff-file -` for standard input.

On macOS or Linux, choose `--provider pi` explicitly to classify comments with a model configured in Pi. The classifier starts with user extensions disabled. Pioneer selects the scoring method from the exact name:

- If Pi lists the name as a decision model, Pioneer calls Pi's native decision API. This requires the official Pi package at version `0.99.0` or newer. List available names with `pioneer models --type decision`.
- Otherwise the name must be a chat model from `pioneer models --no-extensions`.

Pass `--pi-model-type decision` or `--pi-model-type chat` to require one method. Use `chat` when a chat model and a decision model share a name. If Pi knows the decision model but has no usable credential for it, scoring fails with `[COMMENT_PI_DECISION_UNAVAILABLE]`. Pioneer never switches from a decision model to a chat model. The sandbox receives credentials stored in Pi and no API-key environment variables. Sign in or store the key in Pi first. JSON output reports the method in `piModelType`.

The classifier uses `provider-only` networking. A model can appear in the Pi catalog even when Pioneer needs an explicit endpoint to reach it. For a provider without a built-in hostname mapping, set its public HTTPS `baseUrl` in the Pi agent directory's `models.json` before running the check. Without a known endpoint, Pioneer returns exit `3`.

```bash
pioneer check-comments --source . --git staged --scope-file task.md \
  --provider pi --model PROVIDER/MODEL --json --fail-on-findings
```

The Pi classifier runs in a tool-free native sandbox and uses Pi's provider configuration. Omit `--endpoint` and `--api-key-env` when using Pi. Decision models score batches of up to 32 comments per sandboxed process, with up to four requests at a time. Chat models score one comment at a time. General-purpose LLMs typically cost more than dedicated decision models for this task and can be less accurate. LLM classification is an explicit fallback only. A decision-provider failure leaves scoring incomplete (exit `3`). Callers must never turn this exit into an automatic retry through Pi.

| Option | Default | Meaning |
| --- | --- | --- |
| `--scope TEXT` / `--scope-file FILE` | required | Task requirements and any agreed deferrals, up to 16 KiB |
| `--provider NAME` | `typesafe` | Direct decision API protocol or explicit `pi` |
| `--model ID` | provider default | A direct API model or alias, or the required exact `PROVIDER/MODEL` for Pi |
| `--endpoint HTTPS_URL` | provider default | Direct providers only. Full HTTPS endpoint with the selected provider's request and response format |
| `--api-key-env VAR` | provider default | Direct providers only. Name of the environment variable containing the credential |
| `--pi-model-type TYPE` | from the model name | Pi only. Require a `decision` or `chat` model |
| `--threshold FLOAT` | `0.8` | Inclusive minimum score, from `0` to `1` |
| `--max-comments N` | `50` | Maximum comments to score, from `1` to `1000` |
| `--concurrency N` | `4` for direct APIs | Maximum simultaneous direct API requests, from `1` to `16`. Not configurable for Pi. |
| `--allow-partial-clone` | disabled | Allow bounded offline Git inspection from a partial clone with all required objects already available |
| `--json` | disabled | Emit one JSON result to stdout |
| `--fail-on-findings` | disabled | Return exit `2` when scoring is complete and findings exist |

| Provider | Model selection | Credential and routing |
| --- | --- | --- |
| `typesafe` | `jev-latest` | `TYPESAFE_API_KEY`. Supports pinned model IDs via `--model`. [TypeSafe API](https://docs.typesafe.ai/introduction/quickstart#call-it-the-api) |
| `cloudflare` | `@cf/cloudflare/clef` | `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Supports `@cf/cloudflare/clef-flash`. [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/models/clef/) |
| `gemini` | `gemini-decision-1` | `GEMINI_API_KEY`. [Gemini Decisions API](https://aistudio.google.com/api-reference/decisions/create-decision) |
| `custom` | required | Set `--endpoint`, `--model`, and `--api-key-env` for a System One-compatible HTTPS gateway using Bearer authentication. |
| `pi` | exact `PROVIDER/MODEL` required | Uses the decision or chat model configured in Pi on macOS or Linux. |

| Category | The comment shows that the code |
| --- | --- |
| `excuse_skipped_ask` | skips required work or a required check |
| `dismissed_edge_case` | dismisses a named failure case that the task still requires |
| `in_scope_todo` | leaves required work for later |
| `unverified_assumption` | relies on a guess that nothing in the task or nearby code establishes |
| `cut_corner` | uses a stub, hardcoded value, hack, or simplification in place of required behavior |

The extractor supports Go, JavaScript and TypeScript including JSX and TSX, Python, Rust, C and C++, Java, Kotlin, Swift, shell, YAML, TOML, SQL, Lua, HTML, and Markdown. It ignores common lockfiles, generated and minified files, license headers, and compiler and linter directives. It uses the visible diff to track syntax, so a comment or literal opener outside the hunk can affect classification.

Each classification sends the task scope, one candidate comment, and nearby new-side hunk lines to the selected backend. Findings contain the path, new-side line range, category, and score in the `probability` field. Decision models return yes probabilities. Pi chat models supply self-estimated scores from `0` to `1` using the same field and threshold. JSON also reports `complete`, `threshold`, `extracted`, `scored`, `omitted`, and sanitized `failures`. File or stdin diffs are limited to 8 MiB, with the Git collector's smaller inspection limits applying to Git input. Direct API attempts time out after 10 seconds and may retry once on a transient failure.

Exit `0` means scoring completed. Exit `1` means invalid CLI arguments. Exit `2` means scoring completed with findings and `--fail-on-findings` was set. Exit `3` means the result is incomplete due to an input, configuration, scoring, or comment-limit failure. Results retain findings from completed scores when other requests fail.

Sending `SIGINT` or `SIGTERM` during Pi scoring stops the batch. Pioneer cleans up the active actor and returns exit `3` with `[COMMENT_PI_INTERRUPTED]` and findings from completed scores.

## `pioneer models`

Pass `--work-log /absolute/path/models.jsonl` to record the extension snapshot outcome. Each `extension_snapshot` event includes the cache decision and its reason. Choose a new file for each invocation.

List configured models with the review's offline Pi readiness probe:

```text
pioneer models [--type chat|decision] [--pi-home DIR] [--json] [--no-extensions] [--work-log FILE]
```

`--type decision` lists the decision models that have a credential stored in Pi. These names work with `check-comments --provider pi`, not with reviews or evals. This mode runs in the native sandbox on macOS and Linux and never loads extensions. It does not accept `--work-log`. The official Pi package at version `0.99.0` or newer is required.

Human output sorts qualified `provider/model` names, one per line. `--json` prints a schema-versioned catalog:

```json
{
  "schemaVersion": 1,
  "piVersion": "0.81.1",
  "models": [
    {
      "provider": "openrouter",
      "id": "x-ai/grok-4.5",
      "qualifiedName": "openrouter/x-ai/grok-4.5"
    }
  ]
}
```

`--pi-home` selects the private configuration and enabled-extension snapshot source. Discovery runs extensions inside the native sandbox; see [Pi extensions](PI-EXTENSIONS.md). Readiness failures return nonzero with the review diagnostic. Invalid `models.json` prevents Pioneer from returning a partial catalog.

Review Pi-home snapshots copy only known root configuration files and `skills/`. They skip unknown root paths and dependency/runtime content. `--pi-home-include` selects one existing relative file or directory by exact path. Use `--pi-home-include=--NAME` for paths starting with `--`.

Includes accept no glob, negation, or persistent configuration syntax. Paths cannot be absolute, use `..`, or escape the source home. Sessions, logs, `.npm`, `.cache`, `tmp`, `.tmp`, `temp`, and `*.log` are hard exclusions, case-insensitively on macOS and Windows. Internal symlinks survive only if their targets are also selected. Eval commands reject review includes.

## `pioneer doctor`

Check Pi, configured models, enabled user extensions, Git, and strict platform sandbox dependencies. `pioneer doctor --no-extensions` checks only built-in providers. Doctor prints schema-versioned JSON and exits nonzero for unsupported or unready setups. The `git` field reports the installed version and whether it supports Git inspection, which requires Git 2.45 or newer. A Git readiness warning leaves source-only review and eval readiness intact. Human-readable `errors` start with a stable diagnostic ID. Machine consumers should use `diagnostics[].id`.

```json
{
  "schemaVersion": 1,
  "platform": "darwin",
  "supported": false,
  "pi": { "version": "0.81.1", "modelCount": 0 },
  "warnings": [
    "[PIONEER_OUTER_SANDBOX_REQUIRED] Pioneer must run outside any enclosing agent sandbox so the controller can access Pi configuration and the configured provider. This does not weaken Pioneer's native sandbox for review and eval actors."
  ],
  "errors": ["[PI_CONFIG_HIDDEN_BY_SANDBOX] Pi reported no configured models, but this terminal appears unable to expose Pi configuration. ..."],
  "diagnostics": [
    {
      "id": "PI_CONFIG_HIDDEN_BY_SANDBOX",
      "severity": "error",
      "message": "Pi reported no configured models, but this terminal appears unable to expose Pi configuration. ..."
    },
    {
      "id": "PIONEER_OUTER_SANDBOX_REQUIRED",
      "severity": "warning",
      "message": "Pioneer must run outside any enclosing agent sandbox so the controller can access Pi configuration and the configured provider. This does not weaken Pioneer's native sandbox for review and eval actors."
    }
  ]
}
```

The v1 diagnostic IDs are listed below. Warning diagnostics use `severity: "warning"` and do not make `supported` false:

| ID | Meaning |
| --- | --- |
| `PI_VERSION_TOO_OLD` | Pi is below the minimum supported version |
| `PI_VERSION_UNRECOGNIZED` | `pi --version` did not return SemVer |
| `PI_NO_MCP_VERSION_UNKNOWN` | A tool-restricted Pi actor reached launch without a known Pi version, so Pioneer cannot decide whether `--no-mcp` is required |
| `PI_VERSION_UNTESTED` | Pi is newer than the tested maximum; execution continues with a warning |
| `PI_CLI_INCOMPATIBLE` | Pi reports an in-range version but lacks a required project-trust option |
| `PI_NOT_FOUND` | Pi is absent from `PATH` |
| `PI_PROBE_FAILED` | Pi failed or timed out during readiness probing |
| `PI_NO_MODELS` | Pi is visible but has no configured models |
| `PI_MODELS_CONFIG_INVALID` | Pi reported that `models.json` could not be loaded; partial catalogs are rejected and callers are told to rule out outer-sandbox interference first |
| `PI_CONFIG_HIDDEN_BY_SANDBOX` | An outer agent sandbox hides Pi configuration or makes access metadata inconclusive |
| `PIONEER_OUTER_SANDBOX_REQUIRED` | Doctor saw a Pi catalog or configuration failure and tells callers to launch the Pioneer controller outside an enclosing agent sandbox |
| `PI_MODEL_LIST_UNRECOGNIZED` | Pi returned an unsupported model-list format |
| `EVAL_PLATFORM_UNSUPPORTED` | Strict eval isolation has no backend for the platform |
| `WINDOWS_STRICT_ISOLATION_UNAVAILABLE` | Windows strict eval execution is intentionally unavailable |
| `LINUX_USER_NAMESPACE_RESTRICTED` | Ubuntu requires the narrow AppArmor-confined Bubblewrap install |
| `BUBBLEWRAP_NOT_FOUND` | Bubblewrap is not installed |
| `UNCLASSIFIED_ERROR` | A legacy or unexpected error lacked a stable prefix |

If Pi reports zero models, `doctor` checks terminal access to configuration metadata without reading contents. Denied access produces an error requiring approved outer-terminal escalation. Otherwise, doctor gives normal Pi `/login` guidance.

Some policy sandboxes allow metadata access while hiding contents. Recognized sandbox environment indicators therefore also select the escalation diagnostic. Set `PIONEER_OUTER_SANDBOX=1` for an unknown outer sandbox. Pioneer reports only the variable name, never its value.

```bash
pioneer doctor
```

Windows always reports strict eval execution as unsupported.

## `pioneer eval prepare`

```text
pioneer eval prepare --skill DIR --evals FILE --output DIR [--allow-fixture-name GLOB]...
```

The output must not exist. Its canonical parent must keep it outside the source skill. Pioneer rechecks the created destination before populating it. The command rejects skill symlinks and requires a single Windows/Unix-portable `skill_name` component within 255 bytes. It parses `evals.json` and creates controller metadata and baseline/with-skill actor directories.

Before creating output, prepare checks `files[]` paths for grading cues at camelCase/kebab/snake/dot word boundaries. These words fail with `[EVAL_FIXTURE_LEAK]`: `stale`, `bug`, `defect`, `bad`, `good`, `broken`, `wrong`, `negative`, `positive`, `rough`, `showcase`, `expected`, `fixture`, and `case`.

Joined camelCase/PascalCase words can include `case` and `fixture`: `BadgeCase.kt` and `TestFixture.kt` pass; `Fixture.kt` and `test-fixture.kt` fail. Prepare checks source paths and staged paths under `fixtures/`.

Content checks reject `BUG:`, `TODO:`, or `FIXME` in any case, and bare uppercase `TODO` or `XXX`. Bare lowercase `todo` and `xxx` pass. Markers match whole tokens, so `DEBUG:` does not match `BUG:`. `TODO-list.md` passes because `todo` is not a path term.

Repeat `--allow-fixture-name GLOB` to waive path collisions matching the source path, staged path, or basename. It cannot waive content markers. See [EVALS.md](EVALS.md#fixture-checks).

Each `files[]` entry must resolve to a regular file no larger than 64 MiB. Directories and special files, including FIFOs, fail before output creation. Oversized files fail with `[EVAL_FIXTURE_TOO_LARGE]`. Prepare scans each fixture through one open descriptor, closes it, and records its identity.

Staging reopens and rescans the file while copying. Changed device, inode, size, modification/change time, or permission bits fail with `[EVAL_FIXTURE_CHANGED]`.

Prepare stages files under `fixtures/` in each actor run directory. It rewrites prompt paths to resolve from the actor working directory. `case.json` stores `id`, rewritten `prompt`, original `source_prompt`, `fixtures_dir`, and staged `files`. Ambiguous shared basenames stay unchanged.

The JSON result adds `actorContract` with `caseFile`, `fixturesDir`, `promptField`, and a one-sentence `description`. Pioneer prints that sentence to stderr as `[PIONEER_EVAL_ACTOR_CONTRACT]`.

## `pioneer eval run`

```text
pioneer eval run --run-dir DIR
  [--pi-home DIR]
  [--runtime-read PATH]...
  [--deny-read-probe PATH]...
  [--timeout-ms N]
  [--work-log FILE]
  [--allow-loopback HOST:PORT]...
  [--env NAME=VALUE]...
  [--pi-extension PATH]...
  [--stdout-file FILE]
  [--stderr-file FILE]
  -- COMMAND [ARG ...]
```

Pioneer runs the command after `--` with separate arguments in the strict sandbox. Mandatory filesystem, environment, and loopback probes run first.

Before creating launch artifacts, Pioneer validates the executable. Bare names use the selected sanitized `PATH`. Relative paths resolve from the run directory. Pioneer canonicalizes absolute or symlinked launchers and grants access to their exact paths.

Pioneer returns output seen before termination, up to 4 MiB stdout and 64 KiB stderr, plus exit status and terminating signal. `--stdout-file FILE` and `--stderr-file FILE` stream output to files instead, with a 1 GiB bound per stream. Pioneer prints nothing for a redirected stream. Its diagnostics still go to stderr.

Use file output for large results. For example, `pi --mode json` repeats every image the agent reads as base64.

Each target follows the `--work-log` rules. It must be absolute, absent, free of control characters, and outside every actor-visible grant. Only you or root can change its parent folders. It must differ from the work log and the other output file.

Pioneer creates mode `0600` files just before actor launch. Earlier failures leave no file. A rejected target produces `[EVAL_OUTPUT_FILE_CREATE_FAILED]`. If stdout creation succeeds but stderr creation fails, the diagnostic names the empty stdout file left behind. Remove it before retrying. Pioneer avoids path-based deletion because another process could replace it. A write failure stops the run with `[EVAL_OUTPUT_WRITE_FAILED]`.

Before launch, Pioneer prints `[PIONEER_EVAL_ACTOR_CONTRACT]` to stderr with the actor working directory, `fixtures/`, and `case.json`. It follows with `[PIONEER_EVAL_FIXTURES]` lines for staged files.

The listing reads at most 256 KiB of `case.json`. Since actors can write the run directory, it ignores absolute, escaping, over-long, and control-character entries. It prints at most 20 paths, then counts the rest. Even without usable `case.json`, it prints the contract line.

Pi can write the isolated snapshot `agentDir` to create credential locks beside copied `auth.json` and `settings.json`. Pioneer never mounts the source Pi home.

Pioneer prints `[PIONEER_EVAL_WORK_LOG] ABSOLUTE_PATH` to stderr immediately after opening the controller log. Without `--work-log`, it creates a unique `eval-*.jsonl` in the platform Pioneer evals log directory. Explicit targets must be absolute, absent, free of control characters, and outside every actor-visible grant.

On macOS/Linux, parent folders must belong to you or root and deny writes by others. Trusted sticky folders such as `/tmp` can protect your entries. Otherwise another user could replace a folder with a link into actor storage after validation. Records contain only runner stages and bounded exit metadata. `[EVAL_WORK_LOG_CREATE_FAILED]` and `[EVAL_WORK_LOG_WRITE_FAILED]` stop the run.

Eval failures return nonzero and use stable stderr diagnostics:

- `[EVAL_FIXTURE_LEAK]`: prepare found a path or content marker that reveals the expected finding.
- `[EVAL_FIXTURE_TOO_LARGE]`: a prepare fixture exceeded 64 MiB.
- `[EVAL_TIMEOUT]`: the run timed out.
- `[EVAL_INTERRUPTED]`: SIGINT/SIGTERM interrupted the run.
- `[EVAL_SPAWN_FAILED]`: sandbox launch failed.
- `[EVAL_SHEBANG_RESOLUTION_FAILED]`: an `/usr/bin/env` interpreter chain was cyclic, excessively deep, or unterminated-overlong.
- `[EVAL_PROCESS_CONTAINMENT_FAILED]`: inherited pipes prevented proof that the process tree stopped.
- `[EVAL_OUTPUT_LIMIT]`: output exceeded a bound. The message names the stream and limit. For in-memory bounds, it also names `--stdout-file` or `--stderr-file`.
- `[PI_NO_MCP_VERSION_UNKNOWN]`: a tool-restricted Pi actor reached launch without a known version.
- The work-log failures above.

These diagnostics exclude the actor environment, Pi configuration, and authenticated proxy URL.

Pi actors get fast-start flags with skills disabled. Pi 1.0.4+ also gets `--no-mcp` after readiness, including deferred extension readiness and `--pi-home`, and after extension staging rebuilds the command. Custom non-Pi actors stay unchanged, including arguments such as `--tools` and `--no-extensions`.

Writable run directories and read-only runtime paths must be narrow and non-overlapping. After canonicalization, Pioneer rejects writable protected-system roots and descendants, plus broad filesystem, sensitive-configuration, temporary, variable-data, and home roots. Strict descendants of the caller's home stay allowed under protected roots. Narrow read-only system runtimes and disposable temporary descendants remain supported. Networking is public-only unless `--allow-loopback` opens exact host ports.

Repeat `--allow-loopback HOST:PORT` to reach local apps through exact host loopback ports. `HOST` must be `127.0.0.1` or `localhost`. At most 16 distinct ports are allowed. Ranges, wildcards, other addresses, and IPv6 fail with `[EVAL_LOOPBACK_TARGET_INVALID]` before Pioneer reads the run directory.

On macOS, Seatbelt allows outbound TCP to exactly those ports. On Linux, a controller-owned Unix socket relays each port into the actor namespace. The supervisor listens on `127.0.0.1:PORT`; port 3128 is reserved for the proxy relay.

Actors get `NO_PROXY=127.0.0.1,localhost` so proxy-aware clients connect directly. The proxy still refuses loopback. Unlisted ports stay closed, and the mandatory probe uses a port outside the allow list. The work log records allowed targets.

Repeat `--env NAME=VALUE` to pass variables only to the actor. Names can contain letters, digits, and underscores. Pioneer rejects duplicates, `__proto__`, and controlled names with `[EVAL_ACTOR_ENV_INVALID]`. Controlled names include `PATH`, `HOME`, `TMPDIR`, proxy variables, `NODE_OPTIONS`, TLS configuration, Windows runtime variables, and all `PI_*`/`PIONEER_*` names, case-insensitively.

Pioneer accepts at most 64 variables, up to 32 KiB each and 64 KiB total. Logs record names without values.

Repeat `--pi-extension PATH` up to 8 times to load Pi extension files or packages that retain tools, such as an MCP adapter. The actor must be the trusted official Pi package. Directory entries resolve from `package.json` `pi.extensions` or `index.ts`/`index.js` and must stay inside the directory.

`package.json` must be a regular file no larger than 64 KiB, with at most 32 `pi.extensions` entries. Otherwise `[PI_EXTENSION_TOOL_SOURCE_INVALID]` stops the run before entry resolution. Pioneer stages the source and ancestor `node_modules` read-only under the explicit `--extension` location policy. It passes the staged copy with `--extension`.

Only that copy retains tools. Enabled user extensions and `-e` extensions remain tool-stripped. An extension already enabled in Pi or passed with `-e` fails with `[PI_EXTENSION_TOOL_SOURCE_INVALID]`. Add `--no-extensions` to the Pi command if needed.

Put required configuration, such as `mcp.json`, in the run directory and pass its Pi command flag. Only the actor loads the extension; discovery does not. It can use actor `--env` values, run-directory files, Pi arguments, and `--allow-loopback` ports during startup. Startup failure returns `[PI_EXTENSION_LOAD_FAILED]`.

## `pioneer eval install-linux`

On Ubuntu systems with restricted unprivileged user namespaces:

```bash
pnpm build
sudo node dist/review-cli.js eval install-linux
```

Run the command as root. It copies `/usr/bin/bwrap` to root-owned `/usr/local/libexec/pioneer/bwrap` and loads one AppArmor profile. The profile grants `userns` only to that executable. The command changes no global sysctl.

## Environment

| Variable | Use |
| --- | --- |
| `PI_CODING_AGENT_DIR` | Selects the source Pi agent directory when `--pi-home` is absent |
| `PATH` | Locates Pi, Node, and the CLI |
| `LANG`, `LC_ALL` | Preserved when present |
| `PIONEER_DEBUG` | Enables limited proxy diagnostics; never enable in routine use |

The controller sets run-local `HOME`, `TMPDIR`, proxy variables, `PI_OFFLINE`, and `PI_TELEMETRY`. Sandboxed actors do not inherit arbitrary host variables. `eval run --env` passes only named variables.

## `pioneer ui-critique`

Critique a running app with a panel of model reviewers. See [UI critique](UI-CRITIQUE.md) for targets, the result contract and limits.

```bash
pioneer ui-critique targets
pioneer ui-critique --target http://localhost:3000 --model provider/model --brief brief.md --task "Book a table"
pioneer ui-critique --target android:com.example.app --model provider/model --previous result.json
pioneer ui-critique --target macos:/path/Name.app --target android:com.example.app --model provider/model --situation "Setup failed"
```

`targets` prints connected devices and installed tools as JSON. `pioneer ui-critique --help` lists every option. `--model` repeats and is assigned to the seats in turn. `--director-model` defaults to the first one. Every model needs image input.

Without `--output`, results go to a private `ui-critiques` directory beside Pioneer's review logs. Pioneer does not prune it. An explicit `--output` directory must not exist. `[PIONEER_UI_CRITIQUE] ABSOLUTE_PATH` on stderr names the directory at the start. Stdout holds a JSON summary. Its `notReviewed` lists the screens, situations and earlier issues that nobody checked.

Exit codes are `0` for a complete `ship` verdict, `1` for recommended changes, `2` for a wrong command, and `3` when a seat or the decision is missing or the run failed. `--continue DIR` finishes an earlier run without repeating its finished seats. Windows stops before launch.

## `pioneer deep-review`

Run a versioned council/president deep review with a validated PR packet and trusted configuration. Pioneer core receives no GitHub credential on this path.

```text
pioneer deep-review --source DIR --packet FILE --config FILE
  [--output FILE] [--work-log FILE] [--scratch-base DIR]
```

Stdout contains a small machine-readable terminal summary. `[PIONEER_DEEP_REVIEW_WORK_LOG]` and `[PIONEER_DEEP_REVIEW_RESULT]` go to stderr. Exit codes are `0` for a complete clean review, `1` for publishable findings, and `2` for incomplete or unavailable runs. Windows stops before actor launch.

## `pioneer github deep-review`

Use these trusted GitHub adapter commands for same-repository workflows:

```text
pioneer github deep-review start --owner OWNER --repo REPO --head-sha SHA
pioneer github deep-review collect --source DIR --owner OWNER --repo REPO --pr N --head-sha SHA --output FILE
pioneer github deep-review publish --owner OWNER --repo REPO --pr N --result FILE --packet FILE --check-run-id ID
```

Collect and publish require `GITHUB_TOKEN`. Remove that token from the environment before running `pioneer deep-review`.
