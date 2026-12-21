# Run trees

A run whose loop the platform hosts launches child runs with the `start_run` tool of
`@appstrate/platform` and cancels them with `cancel_run`. The user-facing contract is
`docs/site/features/tools.mdx` § "Child runs"; this note is where each rule lives in the code.

## Membership

- The parent edge is `runs.origin_run_id` (+ `origin_tool_call_id`), the column an MCP-launched run
  already carries. Membership is `runs.root_run_id`, set **only** on a run `start_run` launched:
  the root's id, inherited down the tree (`root = parent.root_run_id ?? parent.id`). A tree's root
  carries none, and a run the MCP server launched (an origin, no root) is not a member: it is never
  counted, cancelled with its origin, nor reachable by `cancel_run`.
- Admission happens in `createRun` (`services/state/runs.ts`, `admitRunTreeChild`), in the creating
  transaction, after the organization, package and file locks: the parent row `FOR SHARE` (its
  terminal update waits; a parent no longer `pending`/`running` is `409 run_tree_parent_ended`),
  then `pg_advisory_xact_lock('run_tree:<root>')`, then a count of the root's living members
  against `RUN_TREE_MAX_LIVING_DESCENDANTS` (`409 run_tree_cap_reached`). The advisory lock makes
  the count and the insert one step across instances; the partial index
  `idx_runs_root_run_status` serves the count.

## Launch

`services/run-tree-launch.ts` launches through the services the REST doors call, never through
HTTP: the named child through `resolveRunPreflight` + `prepareAndExecuteRun`, the inline child
through `runInlinePreflight` + `triggerInlineRun`. The actor, space and payer are the parent's;
the actor's role in the space is re-read (`agents:run`, plus `agents:write` for an inline child).
`services/run-tree-tools.ts` drives `launchStartRun` (`@appstrate/core/start-run-client`) with a
`fetch` that answers its launch request in-process, so argument validation, inline manifest
materialization and the result shape are the MCP `start_run`'s.

The parent's hosted scope (deadline, skills, tools per integration, its seat at the run gate and
the watch of its children) is held in memory by the process hosting its loop
(`holdRunTreeScope`, registered in `run-launcher/in-process.ts`); a run this process does not host
cannot launch (`409 run_tree_parent_not_hosted`).

## Scope of an inline child

`childScopeRefusal` (`services/run-tree.ts`) holds the truth table: every integration the child
declares is declared by the parent, resolved at the same version and source; every tool the child
holds, the parent holds (a parent holding every tool of an integration admits any list, a parent
holding a list refuses every-tool); every skill is the parent's, at its version; every connection
bound to the child is bound to the parent. It runs in `prepareAndExecuteRun` after the child's
context is built, before any row. Connections are imposed: the child's `connection_overrides` start
from the parent's resolved connections. A named child runs with its own scope.

## Deadline and end

`clampChildTimeout` fixes the child's timeout at launch to `min(own, parent remaining)`.
When a run is finalized, the CAS winner calls `cancelLivingChildren` (`run-event-ingestion.ts`):
each living member whose `origin_run_id` is that run is cancelled through `cancelRun`
(`services/run-cancel.ts`, the cancel route's path: abort, stop the workload, synthesise a
`cancelled` finalize), and its own finalize cascades to its children. Which terminal statuses
cancel is the one set `CANCELS_CHILDREN`: the forced ends (`failed`, `timeout`, `cancelled`, a
platform stop finalizing as `failed`). A `success` cancels nothing: the loop waited for its
descendants before ending (below).

A member that outlives its parent anyway (the parent's process died before its cascade landed, a
cancel failed) is cancelled by the watchdog's tick (`cancelOrphanedTreeRuns`, called from
`runWatchdogTick`): a living member whose `origin_run_id` row is terminal.

## Waiting

A waiting `start_run` reads the child's terminal through `waitForRunTerminal`
(`services/run-wait.ts`: Postgres `NOTIFY run_update`, with a polling fallback), so a child hosted
by another instance is observed too. The wait is bounded by the parent's deadline and ends when the
parent's tool call is aborted. The result (`readChildRun`, `run-tree-tools.ts`) is the
`start_run` payload: status, the child's `output` when it called it, else its last assistant
message (`readLastAssistantText`), its error, and the files it published.

## Notices and the waiting parent

The runner gets the children through a port (`ChildRunPort`, `@appstrate/runner-pi`
`child-runs.ts`), implemented by `watchRunTree` (`services/run-tree-watch.ts`) and injected by
`run-launcher/in-process.ts`; the CLI's loop gets none.

- **Which ends are told.** `startChildRun` follows a direct child whose end its call did not
  return: launched with `wait: false`, or still running when the call's wait ended. A child the
  call returned is never told again. The watch observes each followed child with
  `waitForRunTerminal`, then reads its payload with `readChildRun`, the call's own shape.
- **Live loop.** An end ready while the loop streams is steered in (`session.steer`): Pi delivers it
  at the next turn boundary. It is recorded as a `child_run_ended` step when Pi delivers it
  (`message_start` of the steered text). A steer queued after Pi's last turn boundary is taken back
  once the prompt settles and goes to the next wake-up turn.
- **Settled loop.** After the task's prompt settles, `createChildRunNotices().settle` waits: while a
  descendant lives (the tree's rows, walked from the run: grandchildren count), each batch of ends
  ready starts a wake-up turn (`session.prompt`, every tool), recorded as a `child_run_ended` step.
  Ends arriving while the batch is read are grouped; there is no debounce. Each notice says how
  many descendants still run, and when none does, that this turn's answer is the run's final answer.
  Then comes the missing-`output` re-prompt, then the finalize. A loop that delivered its `output`
  or failed waits no more.
- **`output`** is refused while a descendant lives, naming them (`outputRefusal`). Each refusal
  counts toward the tool's refusal limit.
- **Time.** The wait counts against the run's own timeout; its heartbeat pump keeps beating, so
  the watchdog's stall predicate does not fire on a waiting parent.

## Run gate seat

A waiting parent gives its run-gate slot back (`RunSeat.whileWaiting`, `services/run-loop/run-gate.ts`):
inside a waiting `start_run` call, and settled between turns while the watch waits. When the last
of its concurrent waits ends it takes a slot back through `RunGate.reacquire`, a priority acquire of
the same gate (`createConcurrencyGate`'s `priority`), queued ahead of every run not yet started,
before its next model request. The loops reading a model stream never exceed
`RUN_LOOP_MAX_CONCURRENCY`, and a gate full of waiting parents still starts their children.

The other admission limits refuse rather than queue, so none can hold a parent on its own tree:
the organization's run cap and rate limits (`run-preflight-gates.ts`, `enforceOrgConcurrencyCap`)
and the billing `beforeUsage` hook refuse the child's launch, which reaches the model as the
`start_run` tool's error; the tree's own cap refuses past `RUN_TREE_MAX_LIVING_DESCENDANTS`.
