# M5 proposal validation: future authorized cases

The historical Simple Statistics run remains rejected, with its exact-source rule and artifacts unchanged. The separately authorized `simple-statistics-v2` case uses `harmonic-mean-overflow-expression-v2` in a fresh run directory. A rule revision must be separately authorized and assigned a new case/policy version and run directory, not replayed against a terminal campaign.

## Authorize the edit, not an answer

An operator-reviewed manifest should pin the repository revision, original source and test digests, allowed source file and AST edit region, allowed language features and symbols, expected baseline failures, test commands, and upload destination. Pin the policy version in the campaign identity and evidence. The provider receives only authorized context and returns a candidate for that scope. Never derive authorization from what the provider returns.

Start with a small language subset. The expression validator allows multiple arithmetic expressions within one reviewed span and checks that everything outside is byte-identical. In v2 the trusted overflow-only scaffold performs the fixed loops; on the authorized primitive numerical inputs it supplies the minimum value, count, and scaled reciprocal sum. The provider can edit only the arithmetic that combines those operands. The validator does not allow calls, property access, mutations, imports, comments or edits to tests. It is not a general JS sandbox or semantic proof. A richer task needs its own reviewed syntax and resource limits rather than arbitrary function bodies.

## Promotion gates

1. Reject candidates that exceed the pinned file, span or syntax policy before running them. Write only to the isolated working copy. Check the original and all non-target file digests before and after execution; reject added files and symlinks. Do not treat Node test process separation as a sandbox. Before expanding the allowed language, require an execution environment with resource limits, no credentials or network, and no access to the original checkout for writes.
2. Run the unchanged tests independently using authorized inputs. Include adjacent and edge cases pinned before the provider sees the task. An in-scope expression can still be wrong. Missing, skipped, or inconclusive required tests are not a pass.
3. Measure real LCOV and bind the verified patch, tests, coverage and scanner receipt by digest. Require `OK` for the exact authorized SonarQube analysis ID. Do not accept if either verification or quality evidence is missing or fails.

## Rejected replies

New rejections may retain bounded proposal source as inert text inside a separate JSON evidence record, alongside the original reply digest and retention disposition. The runner does not load that JSON as a proposal or execution input. Sensitive-looking, unsafe or oversized text is withheld entirely, including matches for the scratch token. Detection is conservative and not a proof that arbitrary text contains no sensitive data: do not opt private inputs into this workflow, keep evidence local, and review it before sharing. This does not recover text omitted by old runs.
