# es-toolkit offline calibration

The reviewed target is es-toolkit v1.53.2 at `1913a7627a2995b095249d6b0b6453b900cdd4bc`, using the existing `data/m8-es-toolkit-1.53.2` Git checkout. The runner checks `HEAD` and binds the reviewed source files and their local dependency closures to Git object bytes. It keeps the MIT `LICENSE` and `NOTICE` in the isolated copy. It does not fetch, install dependencies, run upstream package scripts, upload, repair, or call GPT/Gemini or SonarQube.

The approved calibration inventory in `src/toolkit-functional-contracts.ts` covers 24 composed functional requirements: array selection and record alignment, object projection, numeric series, text normalization, map and set transformations, and bounded iterator pipelines. Each one uses an independently computed expectation, not the implementation as the oracle. Existing `chunk`, clamp and decimal-rounding probes are not repeated. Tests use only deterministic synthetic data. An assertion failure gets one automatic, scoped confirmation with a different input; execution errors and mixed/unclassifiable reports are inconclusive, not defects. Confirmation does not authorize repair. Existing Tirion and SonarQube lanes are unchanged and out of scope.

```powershell
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'ReplayProof build failed' }
$run = 'toolkit-calibration-' + [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmssfff'Z'")
node dist/src/toolkit-functional.js --calibrate-local $run
```

This runs only the bounded calibration, not a six-hour campaign. To recover an interrupted run or read settled evidence without replaying it, use the same ID with the same code and pinned checkout. The scheduler and native test checkpoints live under `data/<run-id>/`, with the automatically generated `morning-report.json`. `runs/<run-id>.json` holds the timestamped projection with test behaviors, report digests, passes, assertion failures, confirmed or unresolved failures, measured durations, and requirement coverage. The local dashboard shows the latest settled full-workload calibration; a focused retry has its own report and does not overwrite the earlier evidence. Code coverage is explicitly unmeasured: Node's native coverage collector did not return counters under the restricted child-process mode, and the runner does not relax those restrictions or run passing work again solely for a coverage number.

A newly timestamped run can use `--requirement <reviewed-id>` to calibrate a single corrected requirement without repeating passing work. The report extrapolates distinct batches from recorded scheduler-active time for conclusive initial batches, including fixture staging and worker startup; it also records native execution time separately. This small workload does not establish six-hour capacity or provider allowance. Native Vitest's 710 committed specs are inventory, not calibrated or approved additional work. The strict runner and model-free calibration do not require provider credentials.
