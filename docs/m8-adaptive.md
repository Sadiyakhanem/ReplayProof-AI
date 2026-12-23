# M8 adaptive functional campaign

The adaptive runner uses the already-authorized es-toolkit v1.53.2 checkout at `1913a7627a2995b095249d6b0b6453b900cdd4bc`. It retains the existing dashboard and bounded M8 entry points. Live testing uses eight reviewed ordinary contracts (chunking, both clamp overloads, duplicate exclusions and membership, threshold partition, and the two descending ranges). It expands these into a lazy finite combination space; a model does not write the harness, the oracle, or the cases.

Omega schedules requirements analysis, strategy generation, adaptive batch selection, restricted native verification, result analysis, regression, the existing clamp-only repair/quality workflow, and reporting. GPT proposes a reusable ordering of documented contract domains at a few milestones. An explicitly verified no-charge Gemini route can take over only after a confirmed quota or availability receipt and only until 7:30 PM IST on the campaign's start date. Gemini requests use the time remaining to that cutoff. At or after the cutoff, if GPT had returned a confirmed limit or availability failure, the worker uses one reserved GPT strategy request to check availability and restores GPT only on a usable provider receipt. If that check fails, local verification continues; the worker does not poll quota or resume Gemini past the cutoff. It runs strategy requests alongside native batches and continues local verification after ordinary provider exhaustion, an invalid strategy, or an uncertain dispatch. A policy refusal stops the campaign. No source is sent for strategy selection; Tirion sees a scoped clamp repair input only after two distinct failures reproduce. Other reproduced mismatches are recorded for review without a repair or upload.

The worker stages only hash-checked source and license material into isolated Node test fixtures, executes at most 64 cases per native batch, and separates assertion failures from unclassified native execution. SQLite reserves case keys and commits the generation cursor with the queued batch. On recovery the same pending batch is retained; a matching finished native receipt is reused without re-running that batch. A process loss before a native receipt may require rerunning that unfinished batch. A confirmed failure gets fresh independent regression checks; these deliberate rechecks do not inflate the distinct-test count. The original deadline is unchanged on resume, and time without a measured receipt is unobserved rather than credited as active.

## Start or recover from the configured PowerShell terminal

Use your existing ChatGPT subscription and configured SonarQube scratch credentials. The fixed destination remains `sadiyakhanem_replayproof-scratch`. Ensure `sonar-scanner.bat` is on `PATH` and no other job uses that scratch project. Do not print `SONAR_TOKEN` or put it in an argument. Only set `REPLAYPROOF_GEMINI_NO_CHARGE` to `1` if the configured Gemini credential's no-charge allowance is verified; authentication alone is not billing evidence. Leave it unset to use GPT only. The worker preflights the selected sign-ins, local scanner, and exact scratch configuration without asking for credentials, then uses tool-denied and fail-on-ask model calls. The live gate is checked only if an eligible independently verified repair exists.

```powershell
Set-Location -LiteralPath 'C:\Users\T14\ReplayProof-AI'
$env:REPLAYPROOF_SONAR_UPLOAD = 'public-source-only'
$run = 'omega-m8-' + [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmssfff'Z'")
node dist/src/m8-adaptive.js --campaign $run
```

To resume, reuse the exact original run ID and Gemini setting after the previous worker has stopped. Keep its directory under `data/` intact. The existing dashboard API reads the persisted worker state; no dashboard Start click is needed. The worker stops at the 365-minute dispatch deadline, earlier exhaustion, a policy refusal, or a failure to keep verification conclusive. It does not idle to extend the run.

The settled artifacts are `runs/<id>.json`, `runs/<id>/execution.jsonl`, and `runs/<id>/morning-report.{json,md}`; the dashboard completion marker is `data/<id>/morning-report.json`. The execution log contains UTC and IST event times, Omega handoffs and checkpoints, sanitized provider and quality decisions, counts, and result digests. Raw native and repair records stay in `data/<id>/`.

## Measure production throughput without inference

```powershell
$run = 'm8-throughput-' + [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmssfff'Z'")
node dist/src/m8-adaptive.js --measure $run
```

This uses the production coordinator, isolation, batches, SQLite, and reporting. It visits a held-out ordinal slice excluded from the ordinary live queue, dispatches no models, and cannot repair or upload. Use its measured distinct checks per second and conservative distinct-space lower bound for a capacity projection. That projection does not guarantee elapsed runtime, future host availability, quota, or a live SonarQube gate.
