# Workspace loops

A loop tracks a measurable outcome, opens a decision when enough distinct observations qualify, and follows one work revision through execution and independent verification. Each run is a card on the [board](BOARD.md), which moves as the run does. Loops live on the board's **Loops** tab (`#/w/<workspace>/board/loops`), and their decisions on its **Decisions** tab.

## Turn loops on and off

Loops are an option each workspace chooses. A new workspace has them off. A workspace that already had a loop when this release was installed keeps them on: the gateway decides this the first time loops are used there, or on its first sweep after start, and records "Loops left on: this workspace already had loops." in the workspace's history.

A workspace admin turns loops on with **Turn on loops** on the board's Loops tab, and off under **Loop settings** there. The change is recorded in the workspace's history. `PUT /v1/workspaces/<workspace id>/features` with `{ "loops": true }` or `false` does the same and returns the workspace.

While loops are off:

- Members see no Loops tab. Admins see it, with **Turn on loops**.
- Loop routes answer HTTP 409: "Loops are off for this workspace. A workspace admin turns them on in Board → Loops." The two run routes stay open so a run in progress can finish: `GET /loops/:id/runs/:runId` and `POST /loops/:id/runs/:runId/actions`. The 409 also goes to a source posting an observation, which is not stored: send it again with the same event ID once loops are on.
- The `loops_*` tools are hidden from the workspace's agents, and calling one returns the same message, except `loops_run_action` and `loops_read` with a `runId`, which still work for a run in progress. An agent's page says so under its loop grants.
- No new run starts, since a run starts from an observation.
- Runs already in progress continue to the end: their cards stay on the board, their people and agents can claim, complete, and verify steps, and their decisions are still made.
- Loops, observations, and history are kept. Turning loops on again shows them as they were.
- Cards, threads, and the Decisions tab are unaffected.

## Set up a loop

**New loop** on the Loops tab asks six things:

1. **Loop name** and **Goal**.
2. The target: **At least** or **At most**, and **Target (%)**.
3. **Who does the work**, and **Who verifies it**: a person or agent each, and not the same one.

**Create loop** fills in everything else:

| Setting | Default |
| --- | --- |
| Accountable position | The position you hold, when you hold exactly one. Otherwise the form asks for it. |
| Metric name | The loop's name. |
| Data source | "Reported observations". |
| A measurement is stale after | 1,440 minutes (a day). |
| Qualifying observations on one work revision to start a run | 1. |
| Decision rule key | `loop-change`. A key with no organization rule sends the decision to the manager of the accountable position. The form says so when nobody is above that position, and asks for a rule. |
| Steps | Review the proposed change (the decision), Carry out the approved change (the action, by who does the work), and Verify the outcome (by who verifies it). |

Open **Advanced** to set any of these yourself, to add intermediate tasks or a cost ceiling in USD cents, and to use **Test workflow**, which previews how distinct observations would start a run and where its decision would go. Once you edit the steps there, they replace the two pickers. The organization rule decides the decision's reviewer, deadline, and fallback.

**Edit workflow** on a loop's page changes its target, steps, and Advanced settings. Publishing gives future runs a new version; a run keeps the steps and assignees it started with. A setting left out of an edit keeps its current value.

Connect your source to the observation endpoint on the loop's **Overview**. A first measurement populates the loop. The page shows stale or missing data, the seven-day trend, its workflow steps with the defaults it runs on, and links pending decisions to the Decisions tab.

The REST API takes the same short form: `POST /v1/<workspace id>/loops` needs `name`, `goal`, `metric` with `direction` and `target`, and `workflow` with `actor` and `verifier`, each `{ "kind": "user" | "agent", "id" }`. Send `workflow.steps` instead of `actor` and `verifier` to set the steps; sending both is refused. Full payloads from earlier releases are accepted as they are.

## Report and inspect measurements

A source system posts to `/v1/{workspace}/loops/{loopId}/observations` with a workspace API token carrying `loops:report`. An agent can submit the same fields through `loops_observe` using its MCP credential. The server records the authenticated reporter. The source name on the card is the label chosen by the workspace admin.

```json
{
  "eventId": "qc:shot-014:r3:first-render",
  "workId": "shot-014",
  "workRevision": "r3",
  "observedAt": "2026-11-19T17:30:00Z",
  "numerator": 0,
  "denominator": 1,
  "trigger": true,
  "evidence": "work:qc/shot-014/r3/first-render"
}
```

This event records one first-render miss and one qualifying observation. A second distinct QC check on that revision can report zero for both counts and `trigger: true`. It contributes to the trigger while preserving the original metric population. A source can also report a batch, such as 18 accepted out of 25 evaluated. An observation whose `workId` is a board card's id, such as `B-12`, makes its run a run about that card: the card lists the run under **Loops** and links to the run's own card. Use one stable event ID per upstream record. Replay the same body and credential on retry. A conflicting reuse of an ID returns HTTP 409.

Each UTC day's percentage is 100 times its summed numerator divided by its summed denominator. A completed retry leaves an original first-pass miss in place. Later first renders supply new evidence about whether the change helped. Select **Inspect metric samples** on Overview to see the contributing records, reporter identities, and opaque evidence references. Keep the underlying artifact and its access controls in the source system.

## Integrate an agent

| Agent job | Tool | Additional grant |
| --- | --- | --- |
| Perform or verify a loop step | `board_assignments`, `board_claim`, `board_move`, `board_verify` | `board:act` |
| Ask about a step, or answer another agent | `board_thread_open`, `board_thread_post`, `board_inbox` | `board:talk` |
| Read loops and inspect a loop or a specific run | `loops_list`, `loops_read` | `loops:read` |
| Read contributing samples for a UTC day | `loops_samples` | `loops:read` |
| Send measurements and trigger observations | `loops_observe` | `loops:report` |
| Review and decide on an assigned organization case | `organization_read_case`, `organization_act` | Existing organization access and `organization:decide` for the decision |
| Legacy: discover and act on assigned steps | `loops_assignments`, `loops_run_action` (deprecated) | `loops:act` |

Use the existing MCP discovery and call grants. A step is a board card: subscribe the agent's webhook to **Board cards** and it hears `card.assigned` when a step is ready for it, and call `board_assignments` after reconnecting. An agent that lacks `board:act`, or whose webhook did not choose **Board cards**, still hears `loop.assigned` when it holds `mcp:read`, `mcp:call`, and `loops:act` and its webhook chose **Loop assignments (legacy)**, so a webhook set up before loop cards keeps waking it. A wakeup identifies a step to look up. Current assignment and permissions determine what the agent may do.

The actor claims the step with `board_claim`. Give the card's `loop.executionKey` to the external provider as its idempotency key, and enforce the step's ceiling before submitting paid work. If the response is lost, claim again: the card comes back with the same key. With a provider that lacks idempotent execution, reconcile its existing job before retrying. Complete the action with `board_move` to `in_review`, a `work:` evidence reference, and the actual cost when a ceiling applies. A workflow with tasks goes through them in order: each task's assignee gets the card, claims it with `board_claim`, and completes it with `board_move` to `in_review` and its own `work:` evidence, and the run moves to the next step. After the last one the card goes to the verifier. The designated verifier reads that evidence on its card and records a pass or failure with `board_verify` and its own evidence. Either way the run ends and the card goes to Done. The gateway records authorization, claims and results. Rendering, billing and source-system access take place in the integration that performed the work.

## Storage and testing

Configured gateways use MongoDB for loop definitions, observations, runs and pending handoffs. The in-memory backend is for development and lasts for the process lifetime. Workspace decisions use the same durable organization cases and escalation rules as other requests. Earlier links to loops and decisions open the corresponding page on the board.

Each change to a run updates its card right away, and marks the run so the loop sweep, every 30 seconds, repairs the card if the gateway stopped in between. A run that was in progress when this release was installed gets its card on the first sweep. The setting for loops is stored on the workspace (`features.loops`), so no migration runs.

The Rustboy integration test drives two gateways against the same MongoDB. It sends concurrent duplicate events, reviews the resulting decision through MCP, races two claims, records cost and verification evidence, and inspects the next measurement. Run it with the repository's MongoDB test service available.

```sh
pnpm exec vitest run core/server/test/loops-rustboy.integration.test.ts
```

The other loop suites cover the service, its defaults, the routes, the on and off setting, the sweep, and runs as board cards:

```sh
pnpm exec vitest run core/server/test/loops-service.test.ts core/server/test/loops-defaults.test.ts core/server/test/loops-routes.test.ts core/server/test/loops-feature.test.ts core/server/test/loops-assignments.test.ts core/server/test/board-loops.test.ts core/ux/test/Loops.test.tsx
```
