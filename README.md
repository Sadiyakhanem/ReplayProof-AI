# ReplayProof AI
LINK -   https://replayproof-gamma.vercel.app/
### Your autonomous overnight software reliability engineer.

**Built for the WeMakeDevs Night Shift Hackathon | Powered by Omega, Tirion & SonarQube**

[![GitHub](https://img.shields.io/badge/GitHub-ReplayProof_AI-181717?logo=github)](https://github.com/Sadiyakhanem/ReplayProof-AI)
[![SonarQube](https://img.shields.io/badge/SonarQube-Quality_Analysis-4E9BCD?logo=sonarqube)](https://sonarcloud.io/project/overview?id=Sadiyakhanem_ReplayProof-AI)
![Execution](https://img.shields.io/badge/Autonomous_Run-6h_04m-success)
![Functional Checks](https://img.shields.io/badge/Verified_Checks-405%2C304-blue)
![License](https://img.shields.io/badge/License-MIT-green)

> You go to sleep. ReplayProof investigates, tests, verifies and prepares the engineering report you need the next morning.

## 1. The Problem

Software reliability testing is time-consuming, repetitive and often limited to the scenarios developers have already considered.

Existing automated test suites are valuable, but they cannot guarantee that every boundary condition, unexpected input or numerical edge case has been explored.

Developers still spend considerable time:

- Identifying untested behavior and edge cases.
- Reproducing unexpected failures.
- Investigating whether a failure is a genuine defect.
- Implementing and independently verifying fixes.
- Reviewing code quality before accepting changes.
- Restarting interrupted engineering workflows.

What if this work could continue autonomously while the engineering team was offline?

## 2. The Solution

ReplayProof AI is an autonomous software reliability system that investigates approved repositories, generates functional test scenarios, independently evaluates results and coordinates verified repairs.

Instead of simply asking an AI model to generate code, ReplayProof establishes an evidence-driven engineering workflow where every accepted repair must satisfy functional verification and an actual SonarQube quality gate.

The system maintains durable execution checkpoints, allowing interrupted workflows to resume without repeating completed work.

By morning, developers receive a structured report explaining what was investigated, what passed, what failed, which repairs were accepted and what requires further attention.

### Key Capabilities

| Capability | Description |
|---|---|
| Autonomous investigation | Explores approved repository behavior without repeated user prompts |
| Adaptive functional testing | Generates distinct boundary conditions and functional scenarios |
| Independent verification | Evaluates actual results against independently calculated expectations |
| AI-assisted repair | Delegates approved, reproducible defects to Tirion |
| Quality enforcement | Requires an exact passing SonarQube analysis before accepting repairs |
| Durable recovery | Resumes interrupted workflows using persisted checkpoints |
| Live dashboard | Presents campaign progress, agent handoffs and historical evidence |
| Morning reports | Summarizes engineering findings in human-readable, downloadable reports |
| GitHub artifacts | Prepares review-only issue and pull request drafts |

## 3. System Architecture

```mermaid
flowchart TD
    A[Developer Dashboard] --> B[Approved Repository and Scope]
    B --> C[Omega Workflow Orchestrator]

    C --> D[Repository Investigation]
    D --> E[Adaptive Test Generation]
    E --> F[Functional Test Execution]
    F --> G[Independent Result Verification]

    G --> H{Confirmed Defect?}

    H -->|No| I[Adaptive Follow-up Testing]
    I --> E

    H -->|Yes| J[Tirion Repair Agent]
    J --> K[Isolated Repair Proposal]
    K --> L[Independent Regression Verification]
    L --> M{Functional Tests Pass?}

    M -->|Yes| N[SonarQube Analysis]
    N --> O{Quality Gate OK?}

    O -->|Yes| P[Accepted Repair]
    O -->|No| Q[Rejected or Pending Repair]
    M -->|No| Q

    P --> R[Morning Report]
    Q --> R
    G --> R

    C <--> S[(SQLite Checkpoints)]
    S --> T[Execution Evidence]
    T --> R

    R --> U[Dashboard and Review Artifacts]
```

### Technology Stack

| Layer | Technology |
|---|---|
| Frontend | React, Vite |
| Backend | Node.js, TypeScript, Express |
| Agent orchestration | Future AGI Omega |
| AI-assisted repair | Tirion |
| Code quality | SonarQube Cloud |
| Durable persistence | SQLite |
| Isolated execution | Docker and restricted functional test runners |
| Repository management | Git, GitHub |
| Public showcase | Static React application |

## 4. How Omega, Tirion and SonarQube Work Together

### Omega — The Orchestrator

Omega coordinates the engineering workflow through native workflow graphs and checkpointed execution.

It manages investigation, test execution, result analysis, adaptive follow-up testing, repair delegation and final reporting.

Completed work is recorded in SQLite, allowing the application to recover interrupted campaigns without recommitting completed batches.

### Tirion — The Repair Agent

When an independently reproduced defect falls within an approved repair scope, ReplayProof delegates the correction to Tirion.

Tirion receives the relevant source and failure evidence and returns a repair proposal.

The proposal is validated against the permitted scope before being applied to a separate working copy.

A generated patch is never considered correct simply because an AI model produced it.

### SonarQube — The Quality Authority

After functional verification succeeds, ReplayProof submits the approved repair candidate for SonarQube analysis.

The repair is accepted only when:

- Independent regression tests pass.
- The proposal remains within the authorized scope.
- The exact patched SonarQube analysis returns an `OK` quality gate.

Failed or unavailable quality gates prevent acceptance.

ReplayProof does not automatically merge or publish repairs to upstream repositories.

## 5. How ReplayProof Works

1. **Select a repository:** Choose a supported repository and approved testing scope through the dashboard or CLI.
2. **Investigate:** Omega identifies the relevant functional contracts and available evidence.
3. **Generate scenarios:** The adaptive testing engine creates distinct functional and boundary-condition checks.
4. **Execute and verify:** Actual results are compared with independent expectations.
5. **Investigate failures:** Reproducible failures are distinguished from incorrect test expectations and inconclusive executions.
6. **Delegate repairs:** Eligible confirmed defects are handed to Tirion.
7. **Enforce quality:** Independent regression tests and SonarQube determine whether a repair can be accepted.
8. **Continue autonomously:** Omega schedules additional eligible work and persists progress.
9. **Deliver the morning report:** Results, timelines, findings and recommendations are consolidated for developer review.

## 6. Getting Started

### Prerequisites

- Node.js 22.18 or later
- npm
- Git
- Docker Desktop or a compatible Linux Docker Engine for container-based workflows
- Configured Tirion authentication for live AI-assisted repairs
- SonarQube credentials for live quality analysis

Historical evidence and supported local functional testing can be accessed without paid inference.

### Clone and Build

```bash
git clone https://github.com/Sadiyakhanem/ReplayProof-AI.git
cd ReplayProof-AI

npm ci
npm run build
```

### Launch the Dashboard

On Windows PowerShell, open two terminals.

**Terminal 1 — Backend**

```powershell
$env:REPLAYPROOF_DASHBOARD_LOCAL_TESTING = "1"
npm.cmd run dashboard:api
```

**Terminal 2 — Frontend**

```powershell
npm.cmd run dashboard:dev
```

Open:

http://127.0.0.1:5173

The operator dashboard runs locally and provides repository selection, campaign history, execution evidence and morning reports.

Live provider-assisted workflows require their corresponding authorization and configuration.

### Run Local Tests

```powershell
$env:REPLAYPROOF_LIVE_REPAIR = "0"
$env:REPLAYPROOF_SONAR_UPLOAD = ""
npm.cmd test
```

Docker-dependent tests require a running Linux container engine and the documented local images.

### Public Showcase

The public showcase provides a read-only presentation of recorded campaign results without exposing local execution services or credentials.

```bash
npm run showcase:build
npm run showcase:preview
```

Open http://127.0.0.1:4174.

See [Showcase Deployment](showcase/DEPLOYMENT.md) for hosting instructions.

## 7. Six-Hour Autonomous Execution

For the Night Shift Hackathon, ReplayProof AI completed an unattended execution window exceeding six hours against the approved functional contracts of the open-source [es-toolkit](https://github.com/toss/es-toolkit) repository.

The campaign performed distinct functional checks rather than repeatedly executing an identical test suite.

### Execution Results

| Metric | Recorded Result |
|---|---:|
| Total elapsed execution | 6h 04m 59s |
| Recorded active work | 5h 52m 16s |
| Recorded active time | 96.52% |
| Scheduled idle time | 0 |
| Independently verified passing checks | 405,304 |
| Assertion failures | 0 |
| Inconclusive checks | 64 |
| Approved functional contracts verified | 8/8 |
| Recorded execution events | 88,699 |
| Workflow handoff events | 25,341 |
| Omega checkpoint events | 31,680 |
| Model strategy dispatches | 3 |
| Confirmed defects | 0 |

The campaign continued local functional verification without requiring an AI inference request for every generated scenario.

### Execution Timeline

| Event | IST | UTC |
|---|---|---|
| Campaign started | Dec 22, 16:50:48 | Dec 22, 11:20:48 |
| First model strategy request | 16:50:50 | 11:20:50 |
| Second model strategy request | 16:51:16 | 11:21:16 |
| Third model strategy request | 16:52:42 | 11:22:42 |
| Final execution recorded | 22:55:47 | 17:25:47 |

**Campaign ID:** `omega-m8-20261222T112043878Z`

**Pinned repository revision:** `1913a7627a2995b095249d6b0b6453b900cdd4bc`

### Functional Testing Breakdown

| Functional Contract | Passing Checks |
|---|---:|
| Chunk | 55,552 |
| Clamp — interval | 55,616 |
| Clamp — upper bound | 16,120 |
| Difference | 55,616 |
| Intersection | 55,616 |
| Partition | 55,616 |
| Range | 55,616 |
| RangeRight | 55,552 |
| **Total** | **405,304** |

### Original Execution Evidence

- [Complete timestamped execution log — JSONL](runs/omega-m8-20261222T112043878Z/execution.jsonl)
- [Morning report — Markdown](runs/omega-m8-20261222T112043878Z/morning-report.md)
- [Machine-readable morning report — JSON](runs/omega-m8-20261222T112043878Z/morning-report.json)

The campaign recorded no confirmed defects within its approved functional scope. Consequently, it did not manufacture a repair task or invoke SonarQube unnecessarily.

The final batch contained 64 inconclusive checks, and the recorded termination status was `native-execution-inconclusive`. Approximately 12 minutes and 42 seconds of elapsed time were not attributed to measured active work. These outcomes are retained in the original evidence.

## 8. Real-World Repair Demonstration

To demonstrate the complete Omega, Tirion and SonarQube integration, ReplayProof also conducted a separate live repair campaign against a documented defect in the open-source Simple Statistics library.

### The Defect

- Repository: [Simple Statistics](https://github.com/simple-statistics/simple-statistics)
- Upstream issue: [#920](https://github.com/simple-statistics/simple-statistics/issues/920)
- Affected function: `harmonicMean`
- Pinned revision: `a9ec6767820e3fc7c29ab5f179778308c75a2f47`

For extremely small positive numbers, intermediate numerical overflow can produce an incorrect harmonic mean.

For example:

```javascript
harmonicMean([1e-308, 1e-308])
```

Expected result:

```text
1e-308
```

Observed result before repair:

```text
0
```

### Autonomous Repair Workflow

Omega coordinated baseline execution, delegated the scoped repair to Tirion, independently verified the resulting patch, generated coverage and obtained the SonarQube quality gate.

| Verification | Before Repair | After Repair |
|---|---:|---:|
| Total regression tests | 6 | 6 |
| Passing tests | 4 | 6 |
| Failing tests | 2 | 0 |
| Repair decision | Not accepted | Accepted |

### SonarQube Results

| Quality Metric | Result |
|---|---|
| Quality gate | PASSED |
| New code coverage | 100% |
| New code duplication | 0% |
| New reliability rating | A |
| New security rating | A |
| New maintainability rating | A |

**Campaign ID:** `m5-simple-statistics-v2-20261222T180629052Z`

**SonarQube analysis ID:** `e5b849ad-acba-4f30-807f-31bd038ad952`

**Execution duration:** Approximately 90 seconds.

[View the SonarQube repair analysis](https://sonarcloud.io/project/overview?id=sadiyakhanem_replayproof-scratch)

The repair was accepted in an isolated working copy. No upstream source was modified, merged or published.

This demonstration is separate from the six-hour unattended campaign.

## 9. Pull-the-Plug Recovery Test

Long-running autonomous agents must survive interruptions.

ReplayProof demonstrates this by forcibly terminating an active campaign worker and restarting it with the same campaign identity.

### Recovery Results

| Metric | Result |
|---|---:|
| Committed batches before interruption | 4 |
| Remaining batches after restart | 20 |
| Total completed batches | 24/24 |
| Previously committed batches repeated | 0 |
| Independently verified checks | 1,536 |
| Assertion failures | 0 |
| Inconclusive checks | 0 |
| Recovery verification | PASS |

### Recovery Timeline

| Event | UTC |
|---|---|
| Campaign started | 18:34:47 |
| Worker termination initiated | 18:35:13 |
| Termination confirmed | 18:35:14 |
| Replacement worker started | 18:35:14 |
| Persisted checkpoint resumed | 18:35:19 |
| Final recovery verification passed | 18:37:00 |

**Recovery campaign ID:** `m8-throughput-20261222T183447465Z`

### Recovery Evidence

- [Interruption record](runs/m8-throughput-20261222T183447465Z/interruption.json)
- [Recovery verification](runs/m8-throughput-20261222T183447465Z/recovery-verification.json)
- [Timestamped execution log](runs/m8-throughput-20261222T183447465Z/execution.jsonl)
- [Recovery morning report](runs/m8-throughput-20261222T183447465Z/morning-report.md)

An earlier recovery demonstration and its subsequent revalidation are also preserved in the repository.

## 10. Dashboard and Morning Reports

ReplayProof provides a local operator dashboard and a separate public evidence showcase.

The dashboard brings together:

- Repository selection and campaign initiation.
- Functional testing progress.
- Omega workflow activity.
- Historical campaign results.
- Before-and-after repair verification.
- SonarQube quality results.
- Recovery evidence.
- Downloadable morning reports.

### The Morning Report

The morning report is the primary engineering deliverable of ReplayProof AI.

Rather than requiring developers to inspect thousands of execution events, it consolidates the results into an understandable engineering summary.

Each report presents the available execution metrics, functional findings, timelines, repair decisions, quality evidence and limitations.

### Recorded Reports

| Report | Evidence |
|---|---|
| Six-hour autonomous campaign | [Read report](runs/omega-m8-20261222T112043878Z/morning-report.md) |
| Pull-the-plug recovery | [Read report](runs/m8-throughput-20261222T183447465Z/morning-report.md) |
| Earlier recovery demonstration | [Read report](runs/m8-throughput-20261222T182314703Z/morning-report.md) |
| Recovery revalidation | [Read report](runs/m8-throughput-20261222T182314703Z/revalidation-20261222T183123398Z.md) |
| Consolidated showcase evidence | [View evidence](showcase/evidence.json) |

## 11. Hackathon Evidence

| Requirement | Implementation and Evidence |
|---|---|
| Six-hour unattended execution | Original timestamped campaign logs and morning report |
| Omega integration | Native workflow execution, checkpoints and recorded handoffs |
| Tirion integration | Live scoped repair against a documented open-source defect |
| SonarQube integration | Exact analysis-bound quality gate enforcement |
| Recovery demonstration | Forced worker termination and successful checkpoint recovery |
| Public repository | ReplayProof AI on GitHub |
| Morning report | Recorded reports and dashboard presentation |
| Submission repository quality | [Current SonarQube project status](https://sonarcloud.io/project/overview?id=Sadiyakhanem_ReplayProof-AI) |

## 12. Responsible Execution and Limitations

ReplayProof prioritizes verified engineering outcomes over unrestricted autonomous modification.

- The current implementation supports reviewed, pinned repository cases and functional contracts rather than arbitrary repository repair.
- The 405,304 checks are distinct generated functional checks, not 405,304 separately authored unit tests.
- Passing checks do not establish complete repository coverage or prove the absence of defects.
- The six-hour campaign did not discover a confirmed defect. The live Tirion repair and SonarQube verification were demonstrated separately.
- The final overnight execution included inconclusive checks, which remain visible in the evidence.
- AI-generated repairs require independent verification and an exact passing quality gate.
- Interrupted execution resumes from application-owned SQLite checkpoints.
- GitHub issues and pull requests are prepared for review, not automatically published.
- Live repair and quality analysis depend on configured credentials, provider availability and authorized source scope.

These boundaries are intentional. An autonomous reliability system should be able to explain not only what it verified, but also what it could not establish.

## 13. Technical Documentation

Additional implementation details are available in the `docs/` directory.

- [Adaptive autonomous execution](docs/m8-adaptive.md)
- [Requirements-driven functional testing](docs/m8-functional.md)
- [Omega live workflows](docs/omega-live.md)
- [Repair proposal validation](docs/m5-proposal-validation.md)
- [Morning report design](docs/omega-morning-report.md)
- [Public showcase deployment](showcase/DEPLOYMENT.md)

## 14. Future Scope

- Support additional languages and repository structures.
- Expand functional contract discovery and independent test generation.
- Integrate verified repair proposals with CI/CD pipelines.
- Improve long-running campaign observability and operator controls.
- Extend reporting across multiple repositories and engineering teams.

## 15. Author

**Sadiya Khanem**

- [GitHub](https://github.com/Sadiyakhanem)
- [Portfolio](https://beyond-resume-bot-frontend.vercel.app/)

Built for the **WeMakeDevs Night Shift Hackathon** using Omega, Tirion and SonarQube.

## License

Released under the MIT License. See [LICENSE](LICENSE).

---

**ReplayProof AI — Engineering work that continues while you sleep, with evidence you can trust when you wake up.**
