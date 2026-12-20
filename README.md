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

## Limits

- No private-repository authentication, tag selection, submodule or Git LFS checkout, or full Git history. HTTPS redirects are disabled. Availability of a commit requested directly by hash depends on the Git server.
- No target tests, installs, build commands, or other repository code are executed. Static discovery can miss operations and can flag comments or false positives. Non-Node manifests are identified, but their test commands are not inferred.
- A hard stop can leave a labelled container until the next retry, or a private `.ingest-*` staging directory. After verifying no run or Git child is active, an operator can remove abandoned staging directories. Do not delete the main SQLite database to resolve a corruption error; retain it for recovery or inspection.
- No dashboard, SonarQube integration, or provider calls in Milestone 1.
