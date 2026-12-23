# Historical M8 overnight plan — Simple Statistics only

For new CLI and dashboard launches, use [the requirements-driven functional campaign](m8-functional.md). The instructions below describe the legacy enumerated plan and its single-provider behavior.

**Bounded live investigation, not six hours of productive work.** This plan pins Simple Statistics v8.0.0 at `a9ec6767820e3fc7c29ab5f179778308c75a2f47` and covers ten documented functions: sum, mean, median, min, max, product, population variance, sample variance, standard deviation and root mean square. Each has a boundary, fractional precision and permutation lane. Omega chooses the inputs and proposes an expected result; the runner uses a separate reference built from exact integer sums, products, and moments on a bounded dyadic domain, sorted order statistics, and bounded floating-point tolerances where needed. A wrong proposal is recorded separately; a failed reference check requires a second failure on a distinct input multiset before confirmation. No test inputs or expected patches are supplied by the plan. The legacy intermediate-overflow lane is not part of this plan.

## Provider and quality prerequisites

- Tirion's `google` profile reported a usable stored credential in the standalone CLI. The launch must run as that authorized user in a PowerShell environment where the child process can read the same sign-in. The plan requests `gemini-3.5-flash-lite`. **Authentication does not establish model availability, billing tier, or remaining quota.** Before launching, verify this exact model is available to the existing Google project at no cost and that the project has enough quota. If not, do not launch this plan; it does not fall back to another provider. Never put credentials in the plan.
- No repair or SonarQube upload is authorized by this plan. `clamp-upper-v1` is the sole automatic repair policy in M8 and applies to es-toolkit, not to Simple Statistics. Enabling it in a Simple Statistics-only plan is rejected. Leave `repair` disabled. This launch needs no SonarQube token, scratch project, upload flag, or ChatGPT OAuth. A separate eligible repair campaign would require the existing ChatGPT OAuth profile plus `REPLAYPROOF_SONAR_UPLOAD=public-source-only`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, and `SONAR_TOKEN` for the authorized scratch project. Do not enable these for this plan.

## Capacity and quota

**30 distinct lanes; at most 60 probes and 60 investigation dispatches.** A passing or inconclusive first probe closes its lane. Only a reference failure allows a second probe; closed work is not repeated. At the historical ChatGPT pilot's ~7,486 input tokens per call, 30–60 calls would be about 225,000–450,000 input tokens, not a Gemini measurement. The adapter requests up to 900 output tokens per call. Use the project's actual daily and per-minute request and token limits; reduce the approved budget or workload before launch if needed. Dispatch reservations are not a hard cap on physical transport attempts. The scheduler exits early on exhaustion or stops dispatching on a rate limit; it does not pad the run. This workload does not qualify as six productive hours.

## Start from the dashboard

Verify that `gemini-3.5-flash-lite` is available at no cost on the selected project and that it has enough quota for the approved budget. Run the backend as the authorized operator, in a PowerShell environment whose child processes can read the existing Google profile. Do not opt in if those checks fail.

```powershell
tirion auth status google
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'ReplayProof build failed' }
$env:REPLAYPROOF_M8_DASHBOARD_START = '1'
npm.cmd run dashboard:api
```

In a second PowerShell terminal from the repository root, run `npm.cmd run dashboard:dev`. Open `http://127.0.0.1:5173`, enter `https://github.com/simple-statistics/simple-statistics`, and click **Start**. The backend snapshots the approved plan, refuses other repositories by default, and does not clone the input URL. Keep the backend and worker running; the browser can close. Reopening the dashboard shows persisted progress. A Start request is not replayed automatically after interruption.

To opt in to the separate pinned `https://github.com/toss/es-toolkit` target, set `REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR=1` before starting the backend **only** after authorizing the existing `clamp-upper-v1` policy and public-source upload. The backend process needs the already-authorized ChatGPT OAuth profile (`tirion auth status chatgpt`) and `REPLAYPROOF_SONAR_UPLOAD=public-source-only`, `SONAR_ORGANIZATION=sadiyakhanem`, `SONAR_PROJECT_KEY=sadiyakhanem_replayproof-scratch`, and `SONAR_TOKEN` supplied from the approved credential source. Gemini remains the investigation provider. Only a matching confirmed clamp defect can invoke Tirion, independent verification and the SonarQube gate; without one there is no upload. Simple Statistics still has no automatic repair policy.

## Direct CLI launch or recovery

For a fresh CLI run instead of the dashboard, after the same provider checks run from the repository root:

```powershell
tirion auth status google
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'ReplayProof build failed' }
$run = 'omega-m8-' + [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmssfff'Z'")
node dist/src/omega-live.js --campaign $run docs/m8-simple-statistics.overnight.json
```

The 360-minute value is a ceiling; `exhausted` is expected when the approved work closes. The report is `data/<run-id>/morning-report.json`. Resume using the original run ID and unchanged plan. For a dashboard run that has no confirmed exit, first ensure the prior worker has stopped and then run `node dist/src/omega-live.js --campaign $run "data/$run/launch-plan.json"` with its actual run ID in `$run`. A persisted report clears that launch guard; recovery does not reopen a settled provider rejection or redispatch an ambiguous request. No model request or scan was needed to prepare this plan.
