# Omega live correctness pilot

```powershell
npm.cmd run build
node dist/src/omega-live.js --pilot omega-live-YYYYMMDDTHHMMSSmmmZ
```

Use a fresh timestamp for a new pilot; reuse it to inspect or resume the same ledger. The scheduler has a ten-minute ceiling, not a minimum duration. Use an already-authorized `chatgpt` Tirion OAuth profile visible in the process running Node. There is no API-key fallback, sign-in prompt, quota top-up, or retry on missing credentials or a rate limit. This uses existing subscription quota when present, not a claim that the account is on a free plan.

Omega reads only the pinned public `sum`, `clamp`, and `chunk` modules and only shares those files and the pilot's bounded functional evidence with Tirion. The model selects the function, property, input, expected behavior, and whether to follow up. The existing SQLite scheduler hands decisions to the standalone restricted Omega test runner and returns its observations to the next model decision. The model cannot send code to the runner, select a path, use tools, install software, edit a checkout, or request network access. The host renders probes from a bounded literal format. A passed or inconclusive subject is closed; a failed property gets at most one distinct follow-up input. The known harmonic-mean and rounding findings are excluded. Campaigns currently allow at most four probes and five model decisions.

Two distinct assertion failures followed by a model disposition produce `repair-handoff.json`, not a claimed defect. The model can have the wrong oracle. The pilot cannot authorize source edits or an upload. A trusted caller can pass the exact handoff digest and a separately reviewed `LocalCase` to `continueOmegaRepair`; it binds the original source, reports, independent baseline tests, and edit policy to the handoff. The existing repair campaign requests the scoped Tirion proposal, runs the unchanged independent tests, and produces native LCOV before submitting to the explicitly enabled SonarQube scratch project. This continuation is separate from the ten-minute pilot so it cannot overrun the pilot or inherit publication permission.

Local evidence lives under `data/<run>/`. `summary.json` distinguishes CLI launches, recorded model steps, and physical request attempts; token totals report the observed subtotal and the count of missing receipts. The scheduler records automated handoffs and wall/active/idle timing. A provider dispatch without a settled receipt is not retried. No source, raw evidence, or finding is published automatically.

## Measured pilot attempt

`omega-live-20261221T130001000Z` stopped after **15.117 s** (15.096 s active, 0 idle) during unattended provider preflight. The separate `tirion auth status chatgpt --json` invocation could see the configured OAuth subscription, but a credential-only check in the pilot's Node subprocess confirmed there was no usable sign-in there. No model call was sent. The run recorded zero model launches, token consumption, investigations, findings, handoffs, or SonarQube submissions. Rate-limit capacity was not measured. Controlled test-provider runs verify integration; they are not pilot evidence.

## Authorized live run

`omega-live-20261221T150100000Z` ran unattended after the user approved the one launch outside the shell sandbox. The live scheduler finished its dispatched work in **76.390 s** (76.328 s active, 0 idle), after the model requested repair scope rather than scheduling another probe.

| Measurement | Observed |
| --- | ---: |
| Model calls / physical provider sends | 4 / 4 |
| Input / output tokens | 29,942 / 962 |
| Rate-limit events | 0 |
| Conclusive probes / probes per active minute | 3 / 2.36 |
| Automatic scheduler handoffs | 6 |
| Reproduced candidates / repair-scope requests | 1 / 1 |
| Repair dispatches / SonarQube submissions | 0 / 0 |

The fractional-size rejection probe for `chunk` passed. Two distinct `sum` inputs with exactly canceling large and middle terms returned zero instead of the representable fractional residual `2^-108`. The arithmetic oracle is exact for those inputs. This is a useful numerical-accuracy candidate, not a confirmed promise of correctly rounded sums: the source describes improved accuracy, not exact rounding for every input. The model queued review for a separately authorized repair and the pilot stopped without a proposal or upload.

**Six-hour verdict: not ready.** At this sample's wall-clock pace, six hours would imply roughly 850 probes, 1,130 model calls, and 8.5 million input tokens. This is a scale estimate, not a quota forecast. Four requests without a rate limit do not establish sustained provider headroom, and the current three-module scope, four-probe cap, and stop-on-repair-handoff behavior cannot sustain a six-hour campaign. A longer run needs a substantially larger authorized inventory, a way to park repair candidates without reopening settled work, and a representative sustained quota measurement.
