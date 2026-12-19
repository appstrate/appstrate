<!-- SPDX-License-Identifier: Apache-2.0 -->

# One transcript for the chat and agent runs — plan

**Status (2026-12-17).** Implemented (#2715). The decisions are listed in §7; the sections
before it state the result.

**Goal.** One event model, one stored shape, one live stream, one renderer, from
the Pi session to the screen. A chat turn and a run stay two objects (a
conversation, a launch with inputs and an output schema), but a message, a
thought, a tool call or a system step is produced, stored, streamed and shown
the same way on both. The run Journal and the chat thread become two
compositions of the same components.

---

## 1. Why

Since #2659 every run's agent loop runs in the API process, so a chat turn and a run are the same
thing: one Pi session in one process. Each still had its own driver (a run's session bridge, the
chat's AI SDK stream mapper) with diverging verdict, abort and usage rules, its own storage
(`run_logs`, one row per event; `chat_messages`, one AI SDK `UIMessage` per message), its own live
stream and its own renderer (the Journal's log viewer, the chat thread, and a third reader for a
run shown in the chat). A run kept no reasoning, and no type was shared between the two.

The external readers of the run stream are the CLI (`appstrate run`, the only external producer of
run events) and the GitHub Action (`appstrate/github-action`), which reads
`GET /api/realtime/runs/{id}` directly (§6.1).

---

## 2. Design

### 2.1 One transcript model — `@appstrate/core/transcript`

A Zod-defined, versioned union: the wire format runners send, the stored row
body, and what the renderer reads. Names follow the OpenTelemetry GenAI semantic
conventions wherever they cover the concept (roles, part types, finish reasons),
so an export to `module-observability` is a copy; what OpenTelemetry does not
cover keeps our names as step entries. The schema is ours and carries its own
version: the conventions are still at "Development" status, and a change there
moves nothing here.

The schema is `packages/core/src/transcript.ts`: a `message` entry of role `system`
(`text` parts), `user`, `assistant` (`text`, `reasoning`, `tool_call` parts, `finish_reason`, `model`, `usage`) or `tool`
(`tool_call_response` parts), or a `step` entry of a `type`, a `level` and `data`.

- **Bounded at the producer, never dropped at the store.** Each text and
  reasoning part, tool argument and tool response has a byte budget
  (`TRANSCRIPT_PART_BYTE_LIMIT`), cut with the explicit marker of
  `@appstrate/core/bounded-content`, the structure kept. The store bounds an
  entry still over `TRANSCRIPT_ENTRY_BYTE_LIMIT` again, with a warning, and
  never drops it.
- **Reasoning is kept.** Shown collapsed, to anyone
  who may read the run or the conversation, no new permission. Its `signature`
  (Pi's `thinkingSignature`, or the encrypted payload of a fully redacted block)
  is stored opaque: the API schema excludes it, the renderer never sees it, and
  the chat hands it back to the model when it rebuilds the session, so reasoning
  carries across turns. A signature only binds the provider and model that made
  it; Pi already drops it on a model change. A redacted block renders as
  « Réflexion masquée ».
- **Presentation is stamped on every tool call**, runs included: the run's tool
  sources already know the integration (`data.integration`), so they stamp the
  same `ToolPresentation` the chat's MCP tools stamp. The Journal stops deriving
  labels and fetching icons.
- A run's model input is split as OpenTelemetry splits it
  (`gen_ai.system_instructions` vs the input messages): `renderPlatformPrompt`
  returns `{ systemPrompt, task }`. The system prompt holds the platform's
  instructions and the run's environment (workspace, skills, integrations,
  deliverables, output format) and is identical across runs of the same agent;
  the task holds the run's data (User Input, Files, Checkpoint, Pinned Slots,
  Memory), then the agent's prompt, last. The system prompt is recorded once,
  first, as a `system` message (shown folded, « Instructions système »); the
  task is the first `user` message, so the Journal starts with the task, as a
  conversation starts with the question. A conversation records no `system`
  message: the store refuses one on a conversation's transcript.
- A run a tool call launched is recorded in the launcher's transcript when the
  platform creates it: a `run_launched` step (`tool_call_id`, `runId`, `spaceId`,
  `packageId`), written in the run row's transaction, in the conversation's turn
  or the launching run's transcript. The renderer nests that run under the call
  before the call returns (§2.7); it draws no line of its own.

### 2.2 One driver — `packages/runner-pi/src/transcript/`

One subscriber to the Pi session, used by `PiRunner` and `runPiChat`, owning
everything each surface used to write on its own:

- emits **settled entries** (at `message_end`, `tool_execution_end`,
  `compaction_end`, and system events) and **live deltas** (`message_update`:
  text, reasoning, tool-call arguments), the latter never stored;
- computes **one** last-turn verdict: one rule for `aborted` vs `error`, latching
  on `message_end`, `turn_end` and `agent_end`;
- accumulates usage once, per model request and per compaction;
- keeps the whole `compaction_end`: summary, anchor and usage;
- shares one `settledWithin`, one abort race, one deadline primitive.

What stays per surface is an option or a hook of that driver, never a second
subscriber: runs add the output re-prompt and the deadline nudges; the chat adds
the step cap (`turn-control.ts`, a driver option the chat alone turns on — runs
stay bounded by their deadline, cost and output re-prompt count) and the turn
closure notice.

### 2.3 Storage — one table, `transcript_entries`

| Column            | Meaning                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `id`              | `bigserial`; the position: ordering, pagination and stream resume all use it             |
| `org_id`          | tenant filter, as everywhere                                                             |
| `run_id`          | owner when the entry belongs to a run                                                    |
| `chat_session_id` | owner when it belongs to a conversation; a CHECK holds exactly one of the two owners     |
| `turn_id`         | groups the entries of one turn: the chat's assistant message id, or the run id for a run |
| `kind`            | `message` / `step`, for filtering without reading the body                               |
| `entry`           | the `TranscriptEntry`, validated at ingestion                                            |
| `created_at`      | display only; never used for ordering                                                    |

- **One row per entry, appended, never rewritten.** A run of hundreds of tool
  calls appends rows as it goes; an interrupted chat turn keeps every entry it
  settled. An assistant message is one row carrying its reasoning and its tool
  calls; each tool response is a row of its own.
- **Realtime**: one `pg_notify` per row, feeding the
  stream of §2.4 for both owners.
- **Access** follows the owner: run visibility for a run's entries, the
  conversation's access for a conversation's. Organization deletion and the
  inline-run purge (`inline-compaction.ts`) delete by owner.
- **Output recovery** (`readLastEmittedOutput`) reads the last `output` step of the
  run from this table.
- **Origin of a run.** `runs` gains `origin_run_id` and `origin_chat_session_id`
  (at most one set, CHECK) and `origin_tool_call_id`. They are filled when the
  launch goes through the platform — a chat tool, or a run calling the
  Appstrate MCP server — from the server-side execution context of the in-process
  dispatch, never from a header a client can write. A launch from the REST API,
  the CLI or an external MCP client leaves them empty. They sit beside the
  existing trigger columns (`apiKeyId`, `userId`, `scheduleId`) and answer « which
  runs did this conversation launch » and « what launched this run ». A launch
  by a tool call (`origin_tool_call_id` set) also appends the `run_launched` step
  of §2.1 to the launcher's transcript, in the same transaction as the run row.

`run_logs` and `chat_messages` are retired (§3).

### 2.4 One live stream — `GET /api/realtime/transcript`

The mechanism the chat has (`packages/module-chat/src/resumable.ts`) leaves the
module for the platform and serves both owners. It stores no bytes:

1. The client subscribes for an owner (a run, or a conversation) with
   `Last-Event-ID` = the last entry id it holds.
2. The server sends the stored entries after that id, then the partial entry in
   progress (a snapshot of the current message: text, reasoning and tool-call
   arguments so far), then live deltas and new entries as they come.
3. Entries carry their id and their turn (`turn_id`). A message in progress is
   keyed by `message` (on its `partial` and `delta` frames), and the assistant
   entry stored for it carries the same `message`: the entry retires the
   message in progress, so a client deduplicates across a reconnect without
   depending on any frame. `settled` says the message is over, stored or
   abandoned, and matters for a message that gets no entry.

The partial snapshot is held per active turn by the process that runs the loop
and published on the existing pub/sub (`apps/api/src/infra/pubsub`), so a
subscriber on another replica receives it; tier 0 uses the in-process adapter.
It is dropped when the entry is handed to the store. The resumable byte store of the chat (Redis
or memory) is deleted.

The CLI sends settled entries only, so a run it executes is followed message by
message, not token by token.

### 2.5 The chat client — assistant-ui without the AI SDK

The chat keeps assistant-ui for the composer (Lexical editor, `/` and `@`
menus, attachments, drop zone) and the viewport, and connects it through
`useExternalStoreRuntime`: `messages` from the stream of §2.4, `convertMessage`
from entries to assistant-ui parts (`text`, `reasoning`, `tool-call`, `file`,
`data-*` for steps), `isRunning`, `onNew` (the chat route), `onCancel`,
`onResume` / `canResume` (the partial snapshot of §2.4), the attachments adapter.
The chat is linear and offers no edit or regenerate, so `setMessages`, `onEdit`
and `onReload` stay unset.

`ai`, `@ai-sdk/react` and `@assistant-ui/react-ai-sdk` are removed: they serve
only the stream and the `UIMessage` type in `module-chat`, no text generation
(session titles included). `ui-stream-mapper.ts`, `stream-parse.ts` and the
stream half of `finalize-stream.ts` go with them.

### 2.6 Wire version for external runners

The runner sends `RUNNER_PROTOCOL_VERSION` (`2`: the transcript) in
`Appstrate-Runner-Protocol` on the launch and on every sink call, and the
platform refuses any other value before any run row or cost, naming
`appstrate self-update` (`NO_TRANSITIONAL_CODE.md` §1: refuse the old form,
never accept both). It is raised in the same commit that changes what a runner
posts; there is no second header or version. The entry shape carries none: a
reader skips an entry it cannot read.

### 2.7 One renderer — `packages/ui/src/transcript/`

Plain-props components over entries plus the live partial:
`MessageBlock`, `ReasoningBlock`, `ToolCallLine` (from `call-step.tsx` /
`activity-line.tsx`), `ToolResponseDetail` (from `tool-call-detail.tsx`),
`ActivityGroup` (the grouping of `activity-group.tsx`, freed from `useAuiState`),
`StepRow` and grouped steps (from `journalRows`, `log-utils.ts:509-532`), and
`TranscriptView`.

- **One rule for steps**, chat and Journal alike: compaction (« Contexte
  résumé »), warnings, errors, retries, deadline notices, `log` lines, outputs and
  published files appear in the thread; consecutive steps fold into one group
  (« 3 étapes système »). Per-turn token counts stay out of the thread (the runs'
  turn table, the chat's context gauge).
- **The Journal** is `TranscriptView` with its tools on: virtualisation, filters,
  search, copy, the detail sheet, follow-tail, a link to each entry
  (`?entry=<id>`), JSON export of the transcript, and a raw view of an entry.
  `log-viewer.tsx` and the parsing half of `log-utils.ts` are deleted.
- **The chat thread** renders the same components inside assistant-ui's message
  slots.
- **The model's text is markdown** wherever it is drawn, in one prose
  (`transcript-markdown.ts`): the app provides its renderer once, at its root, so
  the Journal and the runs nested anywhere render it; the chat's own streamed
  answer keeps assistant-ui's primitive in the same prose.
- **Nested runs, at any depth.** A tool call that launched a run (the chat's
  `run_and_wait`, `runAgent`, `runInline`, known from its name and arguments; any
  call a `run_launched` step names, a run reaching the Appstrate MCP server
  through an integration included) renders as that run, named by the step until
  its response names it; a call that only reads a run is an ordinary call. It renders: collapsed, a header
  and a summary (« en cours · 12 étapes »); expanded, what the run did, live, on
  the rail an activity lays its steps on, drawn flat by the renderer of the
  transcript holding it (no list, no scroll of its own), and again for any run
  inside it: what the chat draws of its own turn (reasoning, activities, system
  steps, the answer), never the run's user-role messages, which are its page's.
  It loads on expansion only, a folded activity is unmounted, and a guard refuses
  to open a run already open higher up. One hook, `useRunTranscript` (page + stream), serves
  the run page and every nested run; `use-run-log-stream.ts` and the log half of
  `run-events.ts` are deleted.

---

## 3. Existing data and the switch

`NO_TRANSITIONAL_CODE.md` §1–§2: one shape is read, the data is moved by a
`scripts/migration/` script, and a `PENDING_DATA_SCRIPTS` entry refuses boot
until it has run.

- **Runs are not converted.** Their history rows are kept in `run_logs`, which
  nothing reads any more; status and result stay in `runs`. An old run's page
  shows its status and result and the Journal's empty state (« Aucun journal pour
  ce run »). The release after this one drops `run_logs`. Output recovery for a run stopped across
  the upgrade is lost; the shutdown pass has already finalised in-process runs,
  and a CLI run in flight is refused by §2.6 at its next event.
- **Conversations are converted**, because their rows are the model's memory and
  people reopen them to continue: `text` → `text`, `reasoning` → `reasoning`
  (without signature: none was ever stored, so those turns replay as they do
  today), tool parts → `tool_call` + `tool_call_response` (with
  `providerMetadata.appstrate` lifted into `presentation` / `duration_ms` /
  `acted_space_ids`), `file` → `file`. Each turn's entries share a `turn_id` minted from the
  conversation and the user message, and each entry keeps its message's date. The
  `chat_sessions` pointers (`lastAssistantSeq`, `lastReadSeq`) are rewritten to
  entry ids. A part the live chat would not write is dropped, and a part over
  64 KiB (256 KiB for a person's message text) or an entry over 512 KiB is bounded
  as the store bounds it, all counted per conversation in the script's report.
- **One release, one operator step.** Runs and the chat switch in the same
  release, with one script and one boot-guard entry. The script works in bounded
  batches (one transaction each); the run is rehearsed on a restored production
  dump before the release.
- **The following release** drops `run_logs` and `chat_messages`, deletes the
  scripts `0074` imports and the guard entry (`NO_TRANSITIONAL_CODE.md` §4).

---

## 6. Points settled after the grilling

### 6.1 The GitHub Action follows the new stream in a `v2`, the platform keeps no `run_log` frame

The platform keeps no `run_log`-shaped frame for the Action. The `run_log`
frames are gone from `GET /api/realtime/runs` and `GET /api/realtime/runs/{id}`
(a breaking change of the OpenAPI contract, recorded by `detect:breaking`);
`run_update` frames stay, since a run's status still lives in `runs`.

The Action (`appstrate/github-action`) is updated in its own repository:

- it renders a run from the stream of §2.4: assistant `text` parts, `log` steps
  and errors, as lines of the CI log; the run's outcome still comes from
  `GET /api/runs/{id}`, which it already calls whatever the stream did;
- its current `main` is tagged `v1` before the change, for instances not yet on
  the release; the change ships as `v2` with a moving major tag, published with
  the platform release; the README pins `@v2` instead of `@main`.

Why:

- `NO_TRANSITIONAL_CODE.md` §1 forbids a second shape kept for one reader; an
  old-shape frame on the platform would be exactly that, with no date to
  remove it.
- GitHub's guidance for published actions is a new major version tag for a
  change that breaks existing workflows, a moving major tag, and no pinning
  to a branch ([managing custom actions](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/manage-custom-actions),
  [actions/toolkit action-versioning](https://github.com/actions/toolkit/blob/main/docs/action-versioning.md)).
  The Action today breaks that last rule: every workflow on `@main` would take
  the change the moment it merges, whatever instance it targets.
- An Action that is not updated degrades without failing:
  - its stream parser acts only on the `run_update` and `run_log` frames it
    knows and skips any other (`src/stream.ts`); a missing route falls back to
    polling;
  - it confirms the outcome with `GET /api/runs/{id}` in every case.
    A workflow left on `v1` against the new platform therefore loses its live
    lines, never its verdict. No compatibility code is needed on either side.

### 6.2 One turn per run; injected prompts belong to the turn they serve

A turn is one input from outside — a person's message, a launch by a person,
a schedule or an API caller — and everything the agent does until it settles.
A run has one turn, so `turn_id` is the run id.

The prompts the platform injects into a loop do not open a turn. Each is recorded
as a `step` entry of the turn it serves, never as a `user` message:

- runs: the output re-prompt (`pi-runner.ts`, `outputRepromptInstruction`) and
  the deadline nudges (`session.steer`, `deadline-nudges.ts`);
- the chat: the final-step prompt once the step cap is reached
  (`turn-control.ts`, `CHAT_FINAL_STEP_SYSTEM_PROMPT`). The chat already keeps
  that work in the same assistant message, so one rule now covers both drivers
  (the same spirit as decision 13: one rule, no special case).

The Journal shows such a step where it happened, so a re-prompt stays visible
without splitting the run into turns.

Why: the references use one unit for this:

- the OpenAI Agents SDK counts one run as one application-level turn and treats
  a resumed approval as a paused run, not a new turn
  ([running agents](https://openai.github.io/openai-agents-python/running_agents/));
- AG-UI opens one `RUN_STARTED`/`RUN_FINISHED` pair per run, holding any number
  of messages;
- OpenTelemetry GenAI puts one `invoke_agent` span over all the inference spans
  of an invocation.

Folding re-prompts into turns of their own would also break the chat's rule that
a turn is what answers one message.

---

## 7. Decisions (grilling of 2026-12-17, §6 settled the same day)

1. A run and a chat turn stay two objects, with the same format, driver, stream
   and renderer.
2. The format is ours and versioned, shaped on Pi messages
   (`@appstrate/core/transcript`); the AI SDK is not its source.
3. Runs stream text and reasoning live through the chat's live mechanism, moved
   into the platform and never stored; CLI runs stay message by message.
4. Reasoning is visible as in the chat, to anyone who may read the run; no new
   permission.
5. Old runs are not converted: status and result only.
6. Their `run_logs` rows are kept, unread; the next release drops the table.
7. Conversations are converted and continue normally.
8. One table for both owners.
9. One row per entry, grouped by turn, appended, bounded.
10. The chat keeps assistant-ui (composer, viewport) and drops the AI SDK entirely,
    through the external-store runtime.
11. The step cap stays chat-only, as an option of the shared driver.
12. External runners send a mandatory format version; an other one is refused
    with an error naming `appstrate self-update`.
13. One rule for system steps in the thread, chat and Journal alike; consecutive
    steps fold; per-turn tokens stay out of the thread.
14. A run named by a tool response unfolds into its full transcript, at any
    depth, loaded on expansion, with a loop guard.
15. Runs and the chat switch in the same release, with one operator step.
16. The unification builds on #2659 (the loop in the platform) and #2714 (the
    runner protocol header, producer-side bounding).
17. Live resume by stored entries after the last id, then the partial snapshot,
    then deltas; the resumable byte store is deleted.
18. The reasoning signature is stored opaque, never shown or exposed, and handed
    back to the model.
19. A run records its origin (conversation or run, and the tool call id), filled
    from the server-side context only.
20. OpenTelemetry GenAI names for roles, part types and finish reasons; our own
    names for steps.
21. The GitHub Action follows the new stream in a `v2` with a moving major tag;
    the platform keeps no `run_log` frame for it (§6.1).
22. One turn per run; prompts the platform injects (output re-prompt, deadline
    nudges, the chat's final step) are steps of the turn they serve (§6.2).

References consulted for §2: the OpenTelemetry GenAI semantic conventions
(`open-telemetry/semantic-conventions-genai`), the AG-UI protocol events, the
Claude Managed Agents session events, the OpenAI Conversations items, LangGraph
threads and runs, ElectricSQL Durable Streams, and the assistant-ui external
store and assistant-transport runtimes; for §6, GitHub's guidance on
versioning published actions and the OpenAI Agents SDK's definition of a turn.
