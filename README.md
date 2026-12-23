# ReplayProof AI

ReplayProof investigates a Git checkout for reliability-sensitive code. Milestone 1 builds a reproducible checkout, verifies a restricted Docker sandbox, and produces a static investigation report. It does not require an AI provider, API key, or paid inference service.

## Setup

Requires Node.js **22.18 or later**, npm, Git, and a local Docker Engine in Linux container mode (including Docker Desktop on Windows). Start Docker and pre-pull the trusted sandbox image; ReplayProof does not pull it at runtime.

```text
npm ci
npm run build
docker pull alpine:3.22
docker pull node:22-alpine
npm test
```

On Windows, use `npm.cmd` if PowerShell blocks the `npm.ps1` shim. `npm run build` removes only the project's `dist/` and recompiles. Docker integration tests skip when they cannot access a Linux engine or a required local image. The live Tirion test is opt-in and is not needed for the local suite. The Git tests use temporary local fixtures.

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

## Milestone 4: SonarQube quality enforcement

Omega runs SonarQube analysis after a proposal passes functional verification. The report's **`decision`** is authoritative: `accepted` requires both functional verification and an `OK` quality gate for that exact patched analysis ID. The older `status: verified` field means **functional** verification only. A missing or unavailable gate leaves the decision pending; a failed gate never accepts the patch. If a failed gate provides actionable findings in the allowed target file, the workflow records a structured handoff (rule IDs, source locations and failing gate conditions) for the remaining Tirion proposal. That proposal must pass functional verification again. ReplayProof does not push, merge, edit a quality gate, or change SonarQube issue status.

### Manual setup: hackathon submission project

1. Review the official [Night Shift judging and submission requirements](https://www.wemakedevs.org/hackathons/nightshift). They require a public GitHub repository and a **passing gate on its default branch**; there is no separate hackathon gate definition on the event page. Do not publish secrets, runtime artifacts, or source you are not authorized to share.
2. Sign in to [SonarQube Cloud EU](https://sonarcloud.io/) with GitHub. Follow [Getting started with GitHub](https://docs.sonarsource.com/sonarqube-cloud/getting-started/github): import your GitHub organization/account, select the **Free** plan, and import only the public ReplayProof AI repository. Grant access only to the intended repository. Leave **Sonar way** unchanged.
3. For an eligible project, automatic analysis runs on the default branch after import and after pushes. To use the checked-in `sonar-project.properties` and coverage import instead, choose scanner-based analysis: in the project's **Administration → Analysis Method**, turn off **Automatic Analysis** (this changes the trigger, not the gate). Install the official [SonarScanner CLI](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/scanners/sonarscanner-cli) 8.x and put its `bin` on `PATH`. In [**My Account → Access Tokens → Personal Tokens**](https://docs.sonarsource.com/sonarqube-cloud/managing-your-account/managing-tokens), generate a personal access token for a user with Execute Analysis and Browse permissions. Note the organization key and project key from the project UI. Do not select a trial or paid upgrade.
4. From a clean checkout of the published default branch (`main`, or its configured name), generate coverage with the local suite before running the scanner. Preload both Docker images from Setup so container tests run rather than skip. In PowerShell:

   ```powershell
   npm.cmd ci
   $env:REPLAYPROOF_LIVE_REPAIR = '0'
   $env:REPLAYPROOF_SONAR_UPLOAD = ''
   npm.cmd run test:coverage
   if ($LASTEXITCODE -ne 0) { throw 'Tests or coverage generation failed; do not scan.' }
   ```

5. In the same checkout, run the scanner in PowerShell. Supply the actual keys at the prompts. The masked token is held in the process environment, not in the command arguments, history or project file:

```powershell
$env:SONAR_ORGANIZATION = Read-Host 'SonarQube Cloud organization key'
$env:SONAR_PROJECT_KEY = Read-Host 'SonarQube Cloud submission project key'
$env:SONAR_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Sonar token' -AsSecureString)).Password
try {
    sonar-scanner.bat "-Dsonar.organization=$env:SONAR_ORGANIZATION" "-Dsonar.projectKey=$env:SONAR_PROJECT_KEY" '-Dsonar.qualitygate.wait=true'
    if ($LASTEXITCODE -ne 0) { throw 'Scanner or quality gate did not pass; inspect the SonarQube project.' }
} finally { Remove-Item Env:SONAR_TOKEN }
```

On Linux/macOS use `sonar-scanner` with the same properties and environment. The config analyzes `src` and `scripts`, classifies `tests` separately, and imports `coverage/lcov.info` generated by `npm run test:coverage`. The coverage command records V8 execution from the local Node suite and remaps compiled JavaScript to the original TypeScript through compiler source maps. It is not a substitute for a live quality gate and does not measure code running inside Docker workloads. Verify the default branch, commit and gate in SonarQube Cloud before submitting the project link. If coverage or another condition fails, address the real finding; do not change thresholds or exclusions to pass. No live submission-project result has been recorded.

### Optional: scan a public repair candidate

Free-plan branch analysis is limited to the main branch ([SonarQube Cloud plans](https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/managing-subscription/subscription-plans)). **Do not use the submission project for scratch scans.** In the same Free organization, use **Analyze new project → Create a project manually** to provision a separate public scratch project for approved public source, using scanner-based analysis and the unchanged Sonar way gate. Run only one repair job per scratch project at a time. Each job submits baseline then patched snapshots to that scratch project's default branch; its dashboard will reflect the latest snapshot, not the submission repository. The scanner receives only tracked JavaScript/TypeScript files and a ReplayProof-generated configuration. This scope does not include coverage or execute repository code.

Opt in only after reviewing that particular source and project for public upload. The submission scan clears its token, so read it again at a masked prompt for the scratch scan:

```powershell
$env:SONAR_ORGANIZATION = Read-Host 'SonarQube Cloud organization key'
$env:SONAR_PROJECT_KEY = Read-Host 'Dedicated SonarQube scratch project key'
$jobId = Read-Host 'Experiment job ID'
$env:SONAR_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Sonar token' -AsSecureString)).Password
$env:REPLAYPROOF_SONAR_UPLOAD = 'public-source-only'
try {
    npm.cmd start -- quality $jobId
    npm.cmd start -- repair-status $jobId
} finally { Remove-Item Env:SONAR_TOKEN, Env:REPLAYPROOF_SONAR_UPLOAD }
```

Replace `<experiment-job-id>` with the ID of a functionally verified repair; use the same `--workspace` if nondefault. `quality` resumes scanner polling and never calls Tirion. Use `repair` only when provider invocation is permitted; it consumes a recorded handoff if a second proposal is available. Report JSON and SQLite include task/analysis IDs, gate conditions, available measures and findings. Missing or superseded measurements are unknown; new issues are compared by server issue key only when both bounded snapshots are complete. The [Cloud Web API](https://docs.sonarsource.com/sonarqube-cloud/appendices/web-api) uses a Bearer token. An API rate limit is recorded with its retry time, and known task IDs are reused on resume. If upload was interrupted before a scanner receipt was written, ReplayProof leaves the decision pending and does not blindly submit again. Inspect the scratch project's background tasks before starting a fresh job.

The automated SonarQube tests are **mocked**, not live scans. To run all local tests without SonarQube uploads or the live Tirion test:

```powershell
$env:REPLAYPROOF_LIVE_REPAIR = '0'
$env:REPLAYPROOF_SONAR_UPLOAD = ''
npm.cmd test
```

## M5: standalone local correctness testing

Use this command only for **owned, trusted local fixtures**. Node's process isolation is not a security sandbox. The command runs discovered native `node:test` files serially (use names such as `unit.test.js` or `unit.test.ts`). TypeScript uses Node's built-in type stripping; this does not typecheck the fixture. Tests inherit the caller's working directory. No package scripts, dependency installation, Docker, repair generation, or external integrations are used by the workflow.

```text
npm run build
node dist/src/local-testing.js <trusted-fixture-directory> <new-report.json>
```

Use a new report path for the first run. Keep the report and its `.sqlite` checkpoint sidecar in the same location; restart with the same fixture and report arguments to resume. A local Omega workflow runs discovery, unit-test execution, and reporting in that order. The JSON records stage outcomes and Omega checkpoint IDs and timestamps as the workflow progresses, along with timings, test counts, and failures. Assertion failures include bounded expected and actual values when Node provides them; other errors are not classified as functional assertions. Exit status is `0` for a passing suite, `1` for failure, no tests, or an inconclusive run, and `2` for incorrect usage. Completed stages, including recorded test failures, are retained. An interrupted stage may run again, so use trusted tests that can safely be repeated and keep the fixture unchanged between attempts. An invalid or mismatched checkpoint is rejected; use a fresh report path to start a separate run.

### M5: bounded autonomous correctness verification

This executable accepts only reviewed, digest-pinned cases. `cart` uses the existing owned fixture in `data/omega-demo-20261221T081454260Z/fixture/` and authorizes its two previously demonstrated corrections. `simple-statistics` uses the authorized [v8.0.0 release](https://github.com/simple-statistics/simple-statistics/releases/tag/simple-statistics@8.0.0) at commit `a9ec6767820e3fc7c29ab5f179778308c75a2f47`, already checked out under `data/m5-simple-statistics-8.0.0`. It stages only the hash-checked harmonic-mean source, the unchanged upstream harmonic-mean tests, the ISC license, and a dependency-free module shim and [#920](https://github.com/simple-statistics/simple-statistics/issues/920) regression. It does not execute the full upstream repository, install dependencies, or use the checkout as a provider workspace.

The historical `simple-statistics` case retains its exact-source rule. The separate `simple-statistics-v2` case uses the same pinned upstream revision and unchanged upstream tests, and adds mixed-magnitude and finite-path checks. It gives Tirion a fixed overflow-only scaffold and permits editing only its parenthesized return expression. The expression can use three primitive operands (`scale`, `count`, `scaledSum`), finite numeric literals and arithmetic, but cannot add calls, property access or changes elsewhere. No proposal is applied without a valid provider response. See [the scope design](docs/m5-proposal-validation.md). Only the scoped target source, license notice and assertion evidence go to Tirion, and only the patched module, its coverage and the license are staged for the scratch scan. The live adapter uses the existing `chatgpt` subscription, tools denied and fail-on-ask. An unavailable, restricted, or ambiguous provider response stops that task, without switching providers or retrying a possibly dispatched request.

From the repository root, build first (`npm.cmd run build`). Use the normal PowerShell environment where the auth-only Tirion preflight recognized the subscription, with `sonar-scanner.bat` on `PATH`. Before starting, authorize upload of the case's scoped source to `sadiyakhanem_replayproof-scratch` and make the existing scratch token available as `SONAR_TOKEN` using a masked prompt. Do not run other scans on the scratch project concurrently. This is the single live launch command for Simple Statistics v2; use a fresh run name, not the historical Simple Statistics evidence directory. The process has no input prompts:

```powershell
$env:SONAR_ORGANIZATION = 'sadiyakhanem'; $env:SONAR_PROJECT_KEY = 'sadiyakhanem_replayproof-scratch'; $env:REPLAYPROOF_SONAR_UPLOAD = 'public-source-only'; node dist/src/local-campaign.js "m5-simple-statistics-v2-$([DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'))"
```

The normal exit is `0` for acceptance or no repair needed; rejected, blocked, or unfinished work exits `1`. The scheduler dispatches only eligible handoffs, stops when exhausted, and uses a 15-minute dispatch window, not a six-hour run. Use the same evidence directory name to recover an interrupted campaign within that window. Eligible transient Sonar polling errors are retried at most twice using the same scanner receipt; an unconfirmed upload is not submitted again. If the environment hides credentials or requires approval, the run cannot grant itself access. Clear `SONAR_TOKEN` from the terminal environment after the run.

Under `data/<run-name>/`, `campaign.sqlite` and `campaign-report.json` record dispatches, handoffs, and retries; `baseline.json` and `verification.json` have independent Omega checkpoints and SQLite sidecars. `proposal.json`, `working-copy/`, `coverage.tap`, `native.lcov`, `scan/lcov.info`, `quality.json`, and `result.json` record the proposal, unchanged tests, measured coverage, analysis ID bound to the patch and LCOV digests, and verdict respectively as each stage is reached. An accepted patch remains in the working copy; it is never merged or pushed.

### M6: local reliability dashboard

From the repository root, install dependencies with `npm.cmd ci` and compile with `npm.cmd run build`. Then use two PowerShell windows:

```powershell
# Terminal 1: Express API at 127.0.0.1:4317
npm.cmd run dashboard:api
```

```powershell
# Terminal 2: React/Vite at 127.0.0.1:5173
npm.cmd run dashboard:dev
```

Open `http://127.0.0.1:5173`. History is read from SQLite and saved evidence even without credentials. For current CLI and dashboard launches, see [Omega's requirements-driven functional campaign](docs/m8-functional.md). The default target selects the local digest-pinned Simple Statistics v8.0.0 checkout, not a repository to clone. The optional es-toolkit target preserves the separate scoped repair and SonarQube authorization. Do not expose either service beyond loopback. `npm.cmd run dashboard:build` builds the frontend bundle.

The API uses the same bounded CLI, refusing concurrent dashboard launches and reusing persisted launch IDs on client retries. The CLI's existing lock also guards against concurrent command-line launches. If the API restarts without an exit record or final report, the launch is shown as unconfirmed and the API refuses to start another; inspect the existing run and recover it with the same directory name if appropriate. The dashboard does not expose tokens, raw provider transcripts or rejected proposal text. Polling reflects saved evidence rather than synthesizing activity.

### M7: review-only GitHub artifacts and public dashboard

From the repository root (with the original reviewed M5 evidence and pinned Simple Statistics checkout present):

```powershell
npm.cmd run build
npm.cmd run github:drafts
npm.cmd run dashboard:export
```

Drafts are written to a new `data/m7-drafts-<timestamp>/` directory: `issue.md`, `pull-request.md`, and `harmonic-mean.patch`. Review the existing upstream issue before any separate publication decision. No GitHub credentials, network request, publication, or merge is performed by these commands or by autonomous execution.

For free static hosting, deploy **only** the generated `frontend/dist-public/` directory as a static site (no server functions or environment variables). Do not deploy this checkout or the `data/` directory. The snapshot is built offline, has no execution API or launch control, and includes only the explicitly reviewed public-repository campaign. This export is not deployed automatically and a clean checkout without the reviewed local evidence cannot regenerate it. The loopback operator dashboard separates owned historical demonstrations from public-repository campaigns and allowlists API fields. Additional public diffs require explicit review and evidence pins; a successful campaign alone never exposes a diff.

## Limits

- No private-repository authentication, tag selection, submodule or Git LFS checkout, or full Git history. HTTPS redirects are disabled. Availability of a commit requested directly by hash depends on the Git server.
- Static discovery can miss operations and flag false positives; non-Node test commands are not inferred. Milestone 1 does not execute target code. Milestone 2 runs only the opt-in adapter, not arbitrary package scripts, install hooks, or whole repository suites.
- Milestone 2 currently exercises one fault pattern; it does not discover synchronization points automatically, prove an adapter truthful, or provide a total disk quota for disposable Docker volumes. Keep the workspace on a trusted local filesystem.
- A hard stop can leave labelled Docker resources until retry or a private `.ingest-*` or preparation directory. After verifying no worker is active, an operator can remove abandoned staging directories. Retain the main SQLite database to inspect or recover corruption.
- No dashboard, automatic merge, or live SonarQube result. The optional repair agent is not invoked by the local test suite or `quality` command.
