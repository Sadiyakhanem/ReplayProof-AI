# M8 six-hour readiness

**Not ready to launch.** The six-hour scheduler ceiling is not a workload guarantee. The two live M5 successes are saved evidence, not new work to repeat. Both finished in roughly one to two minutes. Neither historical replay, idle padding nor running extra random seeds solely to extend runtime counts toward the requirement.

## Authorized local workload

Use the existing Simple Statistics checkout at `a9ec6767820e3fc7c29ab5f179778308c75a2f47`. Scope includes only the named modules and the pinned local dependencies needed to import them. No repair, external upload, or timed run is implied by local test authorization.

| Target | Distinct numerical contracts to review and test |
| --- | --- |
| `sum.js` | Compare cancellation-prone bounded integer sequences to an exact integer oracle; check identity and singleton cases. |
| `mean.js` | Uniform and singleton inputs; translation and positive scaling for bounded numbers; check range containment. |
| `median.js` | Independent sorted oracle; odd/even lengths, ties, permutations, and input preservation. |
| `quantile.js` | Endpoint and invalid-probability behavior from the pinned contract; monotonicity and input preservation on deterministic samples. |
| `variance.js` | Compare to a high-precision oracle on bounded integer samples; constant inputs and translation invariance. |
| `standard_deviation.js` | Check nonnegativity, positive scaling and the relation to variance using documented floating-point tolerances. |

Pin the source dependency closure, independent oracles, sampling budgets, and tests before launch. Treat errors in the test or undocumented behavior as inconclusive, not genuine product defects. A scheduler may discover and enqueue only new task identities inside an authorized manifest; discovery must not fetch more repositories or authorize proposals. Fingerprint a finding by pinned revision, source, and violated contract, not by seed or input order. Group equivalent counterexamples under the original finding.

## Repository-wide local audit

The later repository-wide authorization enables the pinned Simple Statistics v8.0.0 tree. Launch the expanded, local-only campaign from the ReplayProof root after `npm.cmd run build`:

```powershell
node dist/src/repository-numeric-audit.js --local-only
```

The runner discovers upstream test files from the pinned Git tree, verifies staged source and test bytes against that tree, and generates dependency-free tests from reviewed numerical contracts. Fixed seeds, exact integer/rational oracles, sorted reference results, and numerical edge inputs make checks reproducible. Five upstream stochastic suites import the unavailable `random-js` dev dependency; the report lists those exclusions, and generated tests exercise the affected APIs without installing packages. Failures schedule a focused, separate Omega investigation of the affected files; the known harmonic-mean case also gets a singleton-overflow comparison and an ordinary-input control. Reproduced assertions are not automatically classified as new bugs or repair requests.

The corrected run uses `data/m8-numerical-v3/` and `runs/m8-numerical-v3.json`. Its original diagnostic predecessor (`m8-numerical-v2`) is preserved separately. No provider, install, package script, upload, or repair is part of this workload. Resuming uses the same persisted task IDs and skips settled work. The deadline is a bound, not a runtime target.

## Original six-module local batch

From the repository root, after `npm.cmd run build`:

```powershell
node dist/src/numeric-audit.js --local-only
```

This fixed-identity batch uses `data/m8-numerical-v1/` for the scheduler ledger and Omega artifacts, and writes a sanitized summary to `runs/m8-numerical-v1.json`. Its 15-minute dispatch ceiling is not a target runtime. It runs one boundary contract per module, then automatically schedules the preauthorized deterministic property contract when an initial test produced conclusive evidence. Reusing the command reopens the same campaign and does not rerun settled tasks. No provider configuration is read, no repair is attempted, and no source is uploaded.

## Recovery and submission

The scheduler keeps its original deadline and IDs on restart. Completed tasks stay completed. The worker persists the provider dispatch marker before a request and stops if it cannot prove the outcome; it must not resend an ambiguous request. A saved scanner receipt can continue polling the same analysis; an ambiguous upload must not be repeated. The automation is bounded and fail-closed rather than assuming quota, credentials, or permissions will be available. The focused kill-and-restart regression uses a real worker process and local deterministic service substitutes, not a live provider or injected product defect.

A future submission under `runs/` should contain only reviewed projections: scope and workload digests, timestamps and termination reason, stable task states and handoffs, measured active and idle time, unobserved time, completed checks, distinct findings and repair dispositions, and analysis IDs with digest bindings where applicable. Do not copy raw SQLite ledgers, prompts, source, logs, rejected text, credentials or local absolute paths into a public submission. Keep original evidence local and preserve it unchanged. The dashboard now shows recorded scheduler time separately from scheduled idle and unobserved time; unobserved time is not counted as work.

## Capacity gate

The authorized six-module batch exhausted after 68.465 seconds elapsed: 68.379 seconds recorded active, zero scheduled idle, and 0.086 seconds unobserved. All 12 contracts passed with six automatic handoffs and no findings. At that measured throughput, six hours would require roughly 3,800 distinct contracts, not thousands of repetitions of these checks. That is a scale estimate, not a validated workload plan. Do not budget for a repair or quality scan until a distinct verified finding exists and has a separately authorized repair scope. Before issuing an overnight launch command, authorize a substantially larger pinned inventory, measure a representative local sample, and project unique work conservatively without relying on rate-limit waits or estimating that all candidates require repair. No launch command is currently qualified for the mandatory run.

The expanded repository-wide batch ran 78 upstream files (358 passing tests) and 29 generated contracts (28 passing, one known failing). Its automatic investigation reran that assertion, added a singleton-overflow probe, and checked a normal-input control. It exhausted 10 batches in 89.215 seconds elapsed (89.151 seconds recorded active, zero scheduled idle); the reproduced finding was the already known harmonic-mean issue, not a new repair. Distinct lanes for separate authorization include [es-toolkit](https://github.com/toss/es-toolkit) for rounding and collection transformations and [Day.js](https://github.com/iamkun/dayjs) for calendar, parsing, and time-zone boundaries. Pin revisions and measure representative workload before scheduling them. Neither repository is included in the current authorization or six-hour capacity.
