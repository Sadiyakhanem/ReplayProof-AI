# ReplayProof AI

ReplayProof investigates a Git checkout for reliability-sensitive code. Milestone 1 builds a reproducible checkout, verifies a restricted Docker sandbox, and produces a static investigation report. It does not require an AI provider, API key, or paid inference service.

## Setup

Requires Node.js **22.18 or later**, npm, Git, and a local Docker Engine in Linux container mode (including Docker Desktop on Windows). Start Docker and pre-pull the trusted sandbox image; ReplayProof does not pull it at runtime.

```text
npm ci
npm run build
docker pull alpine:3.22
npm test
```

On Windows, use `npm.cmd` if PowerShell blocks the `npm.ps1` shim. `npm run build` removes only the project's `dist/` and recompiles. Docker integration tests skip if a Linux engine or the local sandbox image is unavailable. The Git tests use temporary local fixtures.

## Run an investigation

```text
npm start -- --help
npm start -- run <repository-url> --ref main
npm start -- status <run-id>
npm start -- resume <run-id>
```

Use a credential-free `https://` repository URL, or an explicit `file://` URL for a local Git fixture. Omit `--ref` to resolve the repository's `HEAD`; otherwise pass a branch or a full commit hash. All three commands accept `--workspace <directory>` (default `./data/replayproof`); use the same workspace when resuming. Keep it on a trusted local filesystem and do not edit a managed checkout while a run is active.

For machine-readable stdout, invoke `node dist/src/index.js` with the same arguments (or use `npm --silent start --`). Progress and the run ID go to stderr; `run`, `resume`, and `status` return JSON on success. Exit status is `2` for invalid CLI arguments and `1` for a failed operation. `status` is an inspection command: it can successfully print an earlier run that failed.

## What the workflow does

1. **Ingests Git.** Fetches a shallow snapshot into a per-run staging directory, checks out a detached commit, then publishes the checkout and records the actual commit hash. ReplayProof invokes Git with argument arrays rather than shell interpolation and disables interactive credentials, hooks, and submodule fetching. A published checkout is reused even if its source branch moves.
2. **Verifies Docker isolation.** Starts a short-lived Linux container using the locally resolved Alpine image ID. It has no network, a read-only root and checkout mount, an unprivileged user, dropped capabilities, no privileged access or Docker socket, and CPU, memory, PID, and time limits. The container runs a fixed read-access probe, **not repository scripts or tests**. Cleanup matches ReplayProof's run label and exact container name.
3. **Discovers targets.** Reads the checkout as data without following symlinks. Reports top-level structure, recognized manifests, Node package test scripts, test-file paths, and file/line candidates for database writes, async work, file persistence, retries, and state transitions. The scan is bounded and heuristic; candidates are **not confirmed bugs**.

The public `@future-agi/omega-core/workflow` graph validator and `AgentWorkflowRunner` execute the three tools, and the synchronous checkpoint hook records Omega checkpoint identifiers, phases, and times. ReplayProof's SQLite database owns application recovery: it records repository metadata, steps, attempts, failures, and the report. `resume` runs the graph again but skips actions already committed as successful. A per-run SQLite lock prevents concurrent execution, and an interrupted attempt is recorded before retry. Unrecognized or corrupt checkpoint data is rejected, not replaced. Per-run JSONL progress logs live alongside the checkout under `runs/<run-id>/`.

## Milestone 2: executable crash consistency experiments

Experiments are **explicitly opt-in** after a successful Milestone 1 investigation. A static candidate alone never selects a command to run. The first supported experiment checks that a previously acknowledged operation survives and that retry after a process interruption applies an operation exactly once.

```text
docker pull node:22-alpine
npm start -- experiment <run-id> [--workspace <directory>]
npm start -- experiment-status <experiment-job-id> [--workspace <directory>]
npm start -- experiment-resume <experiment-job-id> [--workspace <directory>]
npm start -- replay <experiment-job-id> [--workspace <directory>]
```

A supported repository declares a root `replayproof.experiment.json` with `{"version":1,"entry":"workload.cjs","timeoutMs":12000}`. The root CommonJS entry must match a discovered persistence, retry, or state-change candidate. The planner includes the candidate lines, hypothesis, workload, invariant, timeout, and an executable replay argv array in the report. Other candidates remain unsupported.

The adapter writes durable state only under `$HOME` in its disposable Docker volume. It accepts `apply seed normal`, `apply retry normal`, `apply retry pause`, and `inspect`. In pause mode it emits `REPLAYPROOF_READY` on its own stdout line **after** the intended durable effect, then blocks before acknowledging the operation. `inspect` emits one line such as `REPLAYPROOF_STATE {"valid":true,"seed":1,"retry":1}`. Use an adapter that observes actual persisted effects; it is the application's invariant oracle.

ReplayProof runs a normal repeat as a baseline, then two independent fault trials. Docker kills the process at the marker; exit `137` is expected only when Docker acknowledged that injection. The restart uses the same trial volume and a fresh container. Only matching invariant violations in both trials after a passing baseline are `confirmed`; timeouts or an unusable baseline are `inconclusive`, and differing trials are `not-reproduced`. The JSON report retains exit codes, capped output, stage attempts, pinned repository and image identities, and replay arguments. `replay` creates a fresh job using the pinned image and original plan. A completed verdict is reported in JSON, not as a CLI transport failure.

Dependency preparation is separate: a fresh preparation container invokes `npm ci --ignore-scripts` on validated metadata, not on the checkout. Dependency-free workloads prepare offline. Exact production dependencies can use integrity-locked npm registry tarballs in a v3 lockfile; only the preparation container gets a network. Workload containers have no network, run non-root with a read-only repo and dependency mount, and receive only a disposable writable state volume. Omega executes the native plan, execute, and validate graph; the SQLite ledger persists each stage. Resume discards owned abandoned Docker resources and retries an interrupted execution from clean state.

### Controlled Windows validation fixtures

These fixtures are intentionally constructed examples, **not real-world findings**. The first writes an effect before an independent acknowledgement and can duplicate the effect on recovery. The correction deduplicates using the durable effects log itself. The generator creates new repositories under `data/fixtures/` and refuses to overwrite them.

```powershell
$faulty = node scripts/crash-fixture.mjs vulnerable | ConvertFrom-Json
$fixed = node scripts/crash-fixture.mjs corrected | ConvertFrom-Json
$bad = node dist/src/index.js run $faulty.url | ConvertFrom-Json
$good = node dist/src/index.js run $fixed.url | ConvertFrom-Json
node dist/src/index.js experiment $($bad.run.id)
node dist/src/index.js experiment $($good.run.id)
node dist/src/index.js replay $($bad.run.id)
```

The default job ID from `experiment` is the Milestone 1 run ID. `replay` prints a separate job ID. Run `npm test` after preloading both Docker images to include live defect, correction, timeout, and recovery checks.

## Milestone 3: isolated repair verification

The repair workflow consumes a confirmed experiment, records each proposal and Git diff, and verifies a single source-file change in a separate checkout. It runs the discovered Node tests on the original and patched code and repeats the fault twice on fresh state. During repair trials, the original, unpatched adapter reads the persisted state. The report records which checks passed; it does not prove behavior the tests or invariant do not cover.

To run the local demonstration and suite without invoking Tirion or any model provider, preload both Docker images listed above, then run in PowerShell:

```powershell
$env:REPLAYPROOF_LIVE_REPAIR = '0'
npm.cmd test
```

The `real Docker verifier` test generates only a vulnerable repository for its repair demonstration. It tries a regression and a known test patch; neither is model output. The separate `mocked repair and verifier` test exercises resuming from a saved proposal and the two-proposal limit without Docker or a model. The full suite also runs the Milestone 2 controlled fixtures.

Use `npm start -- repair-status <experiment-job-id>` to inspect a saved repair report in the same workspace. `npm start -- repair <experiment-job-id>` may invoke Tirion, so it is not part of the local demonstration. A previous live run succeeded on an older fixture that exposed a prewritten correction switch. It is not evidence of live repair on the current hint-free fixture.

## Limits

- No private-repository authentication, tag selection, submodule or Git LFS checkout, or full Git history. HTTPS redirects are disabled. Availability of a commit requested directly by hash depends on the Git server.
- Static discovery can miss operations and flag false positives; non-Node test commands are not inferred. Milestone 1 does not execute target code. Milestone 2 runs only the opt-in adapter, not arbitrary package scripts, install hooks, or whole repository suites.
- Milestone 2 currently exercises one fault pattern; it does not discover synchronization points automatically, prove an adapter truthful, or provide a total disk quota for disposable Docker volumes. Keep the workspace on a trusted local filesystem.
- A hard stop can leave labelled Docker resources until retry or a private `.ingest-*` or preparation directory. After verifying no worker is active, an operator can remove abandoned staging directories. Retain the main SQLite database to inspect or recover corruption.
- No dashboard, SonarQube integration, or model calls.
