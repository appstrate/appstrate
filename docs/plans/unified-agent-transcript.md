<!-- SPDX-License-Identifier: Apache-2.0 -->

# One transcript for the chat and agent runs — plan

**Status (2026-12-17).** Design settled, nothing implemented. The twenty
decisions are listed in §7; the sections before it state the result. Written on
top of `feat/agent-loop-outside-sandbox` (#2659), which moves every run's agent
loop into the API process: since then a chat turn and a run are the same thing
— one Pi session in one process — yet each still has its own driver, its own
event mapping, its own storage and its own renderer. The work starts once #2659
is merged.

**Goal.** One event model, one stored shape, one live stream, one renderer, from
the Pi session to the screen. A chat turn and a run stay two objects (a
conversation, a launch with inputs and an output schema), but a message, a
thought, a tool call or a system step is produced, stored, streamed and shown
the same way on both. The run Journal and the chat thread become two
compositions of the same components.

Every code reference below cites the tree at `975eb81c2`.

---

## 1. What is shared today, and what is not

### 1.1 Engine — shared core, two drivers

Both create the session with `createPiSession` (`packages/runner-pi/src/pi-session.ts:115`):
runs at `packages/runner-pi/src/pi-runner.ts:734`, chat at
`packages/module-chat/src/pi-chat/engine.ts:609`. Thinking-level preparation
(`prepareRequestedThinkingLevel`, `pi-runner.ts:683` / `engine.ts:492`), request
routing (`routeModelRequests`, `pi-runner.ts:763` / `engine.ts:648`), compaction
settings (`derivePiCompactionSettings`, `pi-runner.ts:707` / `engine.ts:480`), the
tool wrapper (`toolSourceFactories`, `run-loop/tool-sources/index.ts:284` /
`pi-chat/mcp-tools.ts:705`), the large-result primitives (`large-result/`) and the
usage arithmetic (`addRequestUsage`, `pi-model.ts:161`) are one implementation each.

Written twice, with diverging rules:

| Concern                   | Runs                                                                              | Chat                                                                                               | Divergence                                                                                                                                                                                                              |
| ------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Last-turn verdict         | `isTerminalErrorStop` `pi-runner.ts:1483`, `getTerminalError` `:1952`             | `captureMessageEnd`/`captureFailure` `ui-stream-mapper.ts:381-416`, `mapStopReason` `:92`          | runs fail on `error` **and** `aborted` (unless requested); chat fails on `error` only and maps `aborted` to `other`. Chat also latches failures on `turn_end`/`agent_end`; the run bridge has no `turn_end` case at all |
| Abort race + bounded stop | `pi-runner.ts:493-512`, `:822-840`, `:913-918`, `settledWithin` `:1205`           | `engine.ts:323-358`, `:741-747`, `settledWithin` `:223`                                            | two `settledWithin`, two abort races                                                                                                                                                                                    |
| Deadline                  | watchdog `pi-runner.ts:500-505`, terminal `:524-592`, nudges `deadline-nudges.ts` | `ChatTurnDeadlineError` `engine.ts:330`, `pi-turn-closure.ts:45-82`                                | nudges on runs only                                                                                                                                                                                                     |
| Usage capture             | bridge `message_end`/`compaction_end`, `accumulateUsage` `pi-runner.ts:1608`      | wraps `modelRuntime.streamSimple` `engine.ts:653-657` → `inlineUsageRecord` `model-binding.ts:109` | captured at two different points                                                                                                                                                                                        |
| `compaction_end`          | usage + breadcrumb `pi-runner.ts:1824`                                            | summary + anchor `ui-stream-mapper.ts:235`                                                         | each keeps half of the event                                                                                                                                                                                            |
| OAuth vs proxy binding    | `run-launcher/in-process.ts:282-335`                                              | `model-binding.ts:243-257`                                                                         | same two constructors, chosen twice; only runs pass stream bounds                                                                                                                                                       |
| Large-result store        | `in-process.ts:95`, `:455`                                                        | `pi-chat/large-results.ts:42-129`                                                                  | two setups, own limits                                                                                                                                                                                                  |
| Step cap                  | none                                                                              | `createStepCapController` `turn-control.ts:62`                                                     | chat only — kept that way (§2.2)                                                                                                                                                                                        |

The system prompt (`run-launcher/prompt-builder.ts:56` vs `chat-stream.ts:679`) is
legitimately different: the two products ask different things of the model. It
stays out of scope.

### 1.2 Events — the same Pi events, mapped twice

- **Runs.** `installSessionBridge` (`pi-runner.ts:1577`, subscribe `:1673`) turns
  `message_end`, `tool_execution_start/end`, `compaction_end`, `agent_end` into
  `RunEvent`s built by `packages/afps-runtime/src/runner/event-builders.ts:34-210`:
  `appstrate.progress` with the kind in `data.event` (`assistant_message`, `turn`,
  tool start, tool result, `compaction`, `output_reprompt`, nudges, runtime-ready),
  `appstrate.error`, `appstrate.metric`, plus `output.emitted` and `file.published`
  from the harness tools (`harness-tools.ts:127,164`). It forwards **no**
  `message_update` (`pi-runner.ts:1357-1362`).
- **Chat.** `PiChatUiStreamMapper.map` (`ui-stream-mapper.ts:188`, subscribe
  `engine.ts:683`) turns `message_update` (text, thinking, tool-call deltas),
  `message_end`, `tool_execution_end`, `turn_end`, `agent_end`, `compaction_end`
  into AI SDK `UIMessageChunk`s (`reasoning-start/delta/end` at `:275-290`).

**Reasoning is lost on runs.** At `message_end` the bridge keeps only
`c.type === "text"` blocks (`pi-runner.ts:1806`); nothing in run ingestion stores
thinking. The chat stores its text but never its `thinkingSignature`, so a later
turn never hands the model its earlier reasoning
(`pi-chat/structured-session.ts:257-262`).

The `RunEvent` envelope is the open `@afps-spec/types` type (re-exported
`afps-runtime/src/types/index.ts:9`); the `appstrate.*` payloads exist only as
builder functions, with no schema and no version (`dataschema` was withdrawn,
`afps-runtime/src/events/cloudevents.ts:13-37`). Producers: the in-process loop
(`run-loop/in-process-sink.ts`, no HTTP) and the CLI, which runs `PiRunner`
locally behind an `HttpSink` (`apps/cli/src/commands/run/report.ts:229`) after
`POST /api/runs/remote`, which checks no client version
(`apps/api/src/routes/runs-remote.ts`).

### 1.3 Storage — two shapes

- **`run_logs`** (`packages/db/src/schema/runs.ts:476-500`): one row per event,
  `type`/`level`/`event`/`message`/`data` jsonb, written by `persistRunEvent`
  (`run-launcher/appstrate-event-sink.ts:42-160`). Assistant text lands in
  `message` with `data.event = "assistant_message"`; tool args in `data.args`
  untruncated (`pi-runner.ts:1867-1876`); tool results cut to
  `TOOL_RESULT_BYTE_LIMIT` (default 2048, `afps-runtime/src/runner/tool-result.ts`).
  A `data` over 32 KB is **dropped whole**, not truncated
  (`lib/jsonb-schemas.ts:79-81`, `state/runs.ts:135-145`). The run's result lives
  in `runs.result`; the `output` rows are read back only to recover the output of
  a run that stopped before finishing (`readLastEmittedOutput`,
  `state/runs.ts:2097`, called by `applyRecoveredOutput`,
  `run-event-ingestion.ts:845`).
- **`chat_messages`** (`packages/db/src/schema/chat.ts:185-205`): one row per
  message, `content` = an AI SDK `UIMessage` minus its id (`{role, parts,
metadata}`), rebuilt from the stream (`finalize-stream.ts:187-199`,
  `stream-parse.ts:92-138`) and upserted (`persistence.ts:408-418,484-492`). The
  history is linear, ordered by `seq`, with one server writer (`chat.ts:150-176`).
  Tool outputs keep `presentation`, `actedSpaceIds`, `durationMs` under
  `providerMetadata.appstrate` (`ui-stream-mapper.ts:346-371,507-529`). These rows
  are the model's only memory: every turn rebuilds a fresh Pi session from them
  (`structured-session.ts`).

No type is shared between the two transcripts. `@appstrate/core/mcp-presentation`
(the stamped « subject · verb » of a tool call) is used by the chat and the MCP
module only; run logs carry `data.integration {id, tool, title}` instead.

### 1.4 Rendering — two views, and a third reader

- **Journal**: `apps/web/src/components/log-viewer.tsx` (975 lines) +
  `log-utils.ts` (633), parsed by `buildLogEntries` (`log-utils.ts:260-412`) into
  `log` / `agent` / `tool` / `runtime` entries, with virtualisation
  (`log-viewer.tsx:626-633`), filters (`:588-623`), search, copy, a detail sheet
  (`:845`), live tail through `useRunLogs` + `useRunRealtime`. It re-declares the
  `"assistant_message"` literal (`log-utils.ts:204`) instead of importing
  `ASSISTANT_MESSAGE_PROGRESS_EVENT` (`event-builders.ts:31`).
- **Chat thread**: `packages/module-chat/src/ui/` on `@assistant-ui/react`
  (`thread.tsx` 1093 lines, `activity-group.tsx`, `reasoning.tsx`, `tool-uis.tsx`,
  `use-call-presentation.ts` read its state). Already pure, plain-props
  components: `activity-line.tsx`, `call-step.tsx`, `run-line.tsx`,
  `json-view.tsx`, `tool-call-detail.tsx`, `ThinkingStatus`; pure logic:
  `tool-presentation.ts`, `tool-result.ts`.
- **A third run reader**: a run launched from the chat is shown by
  `use-run-log-stream.ts` (420 lines) + `run-events.ts` (756), its own pager and
  SSE tail over the same `GET /api/runs/{id}/logs`, keeping only the last eight
  `event === "log"` rows (`run-events.ts:372-401`).

Duplicated presentation: tool naming (`log-utils.ts:575-592` vs
`tool-presentation.ts:161-221`), `api_call` labelling (`log-utils.ts:176-182` vs
`tool-presentation.ts:188-204`), integration icons (`useJournalIntegrations`
fetching `/api/integrations` vs the stamped `PresentationSubject`), tool status
(`ToolExecutionStatus` `log-utils.ts:26` vs `ToolPhase` `tool-result.ts:51`).

### 1.5 Defects found on the way — fixed on `main` by #2714

Four items came out of this study; #2714 fixed all four on today's shapes,
independently of the unification (issues #2710 to #2713):

1. A `run_logs.data` over 32 KB was dropped whole (§1.3). Tool arguments are now
   bounded at the producer by the tool-result rule (`truncateToolResult`), and
   the store cuts an oversized row with a visible marker and a warning instead of
   nulling it (#2710).
2. `POST /api/runs/remote` checked no client version. The runner now sends
   `RUNNER_PROTOCOL_VERSION` in the `Appstrate-Runner-Protocol` header
   (`@appstrate/afps-runtime/events`) on the launch and on every sink call; the
   platform refuses a missing or different value before creating the run, with
   `runner_protocol_mismatch` naming `appstrate self-update` (#2711). §2.6 builds
   on it.
3. The chat's comment that a failure outside the stream « never emits a
   `message_end` » described an older Pi. On Pi 1.10 `Agent.handleRunFailure`
   emits `message_end` before `turn_end`, which is what the run bridge relies on;
   a test running Pi's real `Agent` now pins it (#2712).
4. `buildCloudEventEnvelope` stripped a top-level `toolCallId`. Only `type`,
   `runId` and `timestamp` leave `data` now, and the inverse
   (`runEventFromEnvelope`) sits next to the builder (#2713).

### 1.6 External readers of today's shape

- The **CLI** produces run events (§1.2) and is the only external producer.
- The **GitHub Action** (`appstrate/github-action`) does not use the CLI: it
  launches through `POST /api/agents/{scope}/{name}/run` and reads
  `GET /api/realtime/runs/{id}`, rendering the `message` of each `run_log` frame
  into the CI log (`src/stream.ts:82-88`). It is an external consumer of the
  realtime contract this plan changes (§5, §6.1). The Action is pinned as
  `@main` in its README and has no release tag.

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

```ts
TRANSCRIPT_VERSION = 1

TranscriptEntry =
  | { kind: "message"; id; role: "user" | "assistant" | "tool";
      parts: Array<
        | { type: "text"; content }
        | { type: "reasoning"; content; redacted?: true;
            signature?: Opaque }              // server-only, never on the API
        | { type: "tool_call"; id; name; arguments;
            presentation?: ToolPresentation }
        | { type: "tool_call_response"; id; response: BoundedContent;
            is_error; duration_ms?; acted_space_ids?; run_id? }
        | { type: "file" | "uri" | "blob"; mime_type; modality; … }
      >;
      finish_reason?: "stop" | "length" | "content_filter" | "tool_call"
        | "compaction" | "error" | "cancelled";   // last one is ours
      model?; usage? }
  | { kind: "step"; type: "compaction" | "warning" | "error" | "retry"
      | "deadline" | "output" | "file_published" | "log" | "runtime_ready"
      | …;                                        // extensible enum
      level; data }
```

- **Bounded at the producer, never dropped at the store.** Each text and
  reasoning part, tool argument and tool response has a byte budget with an
  explicit `{ truncated: true, bytes }` marker, the structure kept (the existing
  `tool-result.ts` rule, generalised). The store keeps the backstop #2714 put on
  `run_logs`: an entry still over the row budget is cut with the same marker and
  a warning, never dropped (§1.5-1).
- **Reasoning is kept.** Shown collapsed, as the chat shows it today, to anyone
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
- A run's launch prompt is its first `user` message, so the Journal starts with
  the task, as a conversation starts with the question.
- A tool response that names a run carries its `run_id`, which the renderer uses
  to nest that run (§2.7).

### 2.2 One driver — `packages/runner-pi/src/transcript/`

One subscriber to the Pi session, used by `PiRunner` and `runPiChat`, owning
everything §1.1 lists as written twice:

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
- **Realtime**: one `pg_notify` per row, as `run_logs` does today, feeding the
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
  runs did this conversation launch » and « what launched this run ».

`run_logs` and `chat_messages` are retired (§3).

### 2.4 One live stream — `GET /api/realtime/transcript`

The mechanism the chat has (`packages/module-chat/src/resumable.ts`) leaves the
module for the platform and serves both owners. It stores no bytes:

1. The client subscribes for an owner (a run, or a conversation) with
   `Last-Event-ID` = the last entry id it holds.
2. The server sends the stored entries after that id, then the partial entry in
   progress (a snapshot of the current message: text, reasoning and tool-call
   arguments so far), then live deltas and new entries as they come.
3. Entries carry their id; a delta carries the id the entry will take once
   settled, so a client deduplicates across a reconnect.

The partial snapshot is held per active turn by the process that runs the loop
and published on the existing pub/sub (`apps/api/src/infra/pubsub`), so a
subscriber on another replica receives it; tier 0 uses the in-process adapter.
It is dropped when the entry settles. The resumable byte store of the chat (Redis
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

Built by #2714 (§1.5-2): the runner sends `RUNNER_PROTOCOL_VERSION` in
`Appstrate-Runner-Protocol` on the launch and on every sink call, and the
platform refuses any other value before any run row or cost, naming
`appstrate self-update` (`NO_TRANSITIONAL_CODE.md` §1: refuse the old form,
never accept both). PR 2 raises that constant in the same commit that changes
what a runner posts; no second header or version is added. `TRANSCRIPT_VERSION`
stays the version of the stored entry shape, which the API also serves.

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
- **Nested runs, at any depth.** A tool call whose response names a run (the
  chat's `run_and_wait`, `runAgent`, `runInline`; a run reaching the Appstrate
  MCP server through an integration) renders as that run: collapsed, a header
  and a summary (« en cours · 12 étapes »); expanded, the run's whole transcript,
  live, through the same `TranscriptView`, and again for any run inside it. It
  loads on expansion only, keeps virtualisation, and a guard refuses to open a
  run already open higher up. One hook, `useRunTranscript` (page + stream), serves
  the run page and every nested run; `use-run-log-stream.ts` and the log half of
  `run-events.ts` are deleted.

---

## 3. Existing data and the switch

`NO_TRANSITIONAL_CODE.md` §1–§2: one shape is read, the data is moved by a
`scripts/migration/` script, and a `PENDING_DATA_SCRIPTS` entry refuses boot
until it has run.

- **Runs are not converted.** Their history rows are deleted; status and result
  stay in `runs`. An old run's page shows its status and result and the Journal's
  empty state (« Aucun journal pour ce run »). The script deletes `run_logs` in
  batches and resumes where it stopped. Output recovery for a run stopped across
  the upgrade is lost; the shutdown pass has already finalised in-process runs,
  and a CLI run in flight is refused by §2.6 at its next event.
- **Conversations are converted**, because their rows are the model's memory and
  people reopen them to continue: `text` → `text`, `reasoning` → `reasoning`
  (without signature: none was ever stored, so those turns replay as they do
  today), tool parts → `tool_call` + `tool_call_response` (with
  `providerMetadata.appstrate` lifted into `presentation` / `duration_ms` /
  `acted_space_ids`), `file` → `file`. Each message's entries take the message id
  as `turn_id`. The `chat_sessions` pointers (`lastAssistantSeq`, `lastReadSeq`)
  are rewritten to entry ids.
- **One release, one operator step.** Runs and the chat switch in the same
  release, with one script and one boot-guard entry. The production volume was
  measured (read-only, aggregates); the batching is sized from it.
- **The following release** drops `run_logs` and `chat_messages` and deletes the
  guard entry (`NO_TRANSITIONAL_CODE.md` §4).

---

## 4. Pull requests, in order

| #   | Content                                                                                                                                                                                                                                                    | Deletes                                                                                                                                                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | _After #2659 is merged._ `@appstrate/core/transcript`: schemas, `TRANSCRIPT_VERSION`, bounding helpers; the `runs.origin_*` columns filled by the in-process dispatch                                                                                      | —                                                                                                                                                                                                                                                             |
| 2   | `transcript_entries` + the driver of §2.2 adopted by `PiRunner`; runs write entries; tool sources stamp `ToolPresentation`; the stream of §2.4 for runs; `RUNNER_PROTOCOL_VERSION` raised; `run_log` frames leave the realtime routes (`run_update` stays) | `assistant_message` / tool start / tool result builders and bridge cases; the `appstrate.error` row path; `run_logs` writes                                                                                                                                   |
| 3   | `runPiChat` on the same driver; the chat writes entries and replays signatures; the stream of §2.4 for conversations; §2.5                                                                                                                                 | `ui-stream-mapper.ts`, `stream-parse.ts`, the stream half of `finalize-stream.ts`, `resumable.ts`; the chat's verdict, abort race, `settledWithin`, `streamSimple` usage capture, its large-result setup; `ai`, `@ai-sdk/react`, `@assistant-ui/react-ai-sdk` |
| 4   | `packages/ui/src/transcript/`; the Journal and the chat thread render through it; nested runs; `useRunTranscript`                                                                                                                                          | `log-viewer.tsx`, `log-utils.ts`, `useJournalIntegrations`, `use-run-log-stream.ts`, the log half of `run-events.ts`, the assistant-ui-coupled rendering of `activity-group.tsx`, `reasoning.tsx`, `tool-uis.tsx`                                             |
| 5   | The data script and its boot-guard entry (§3)                                                                                                                                                                                                              | —                                                                                                                                                                                                                                                             |
| 6   | _Next release._ Drop `run_logs`, `chat_messages`; delete the guard entry                                                                                                                                                                                   | the tables                                                                                                                                                                                                                                                    |

PRs 2 to 5 change the stored shape and ship in one release: merged back to back
inside one release window, never with a release cut between them. The GitHub
Action's `v2` (§6.1) is published with that release.

---

## 5. Risks

- **Row size.** Reasoning can be long. Budgeted at the producer (§2.1); measure
  the p95 message size on real runs before choosing the budget.
- **Ordering.** Today a running tool shows from `tool_execution_start`. Pi emits
  the assistant `message_end` (which carries the `tool_call` parts) before running
  them, so « call without response » is the running state; verify it with a
  parallel-tool turn.
- **Partial snapshot across replicas.** The snapshot of §2.4 must reach a
  subscriber on another replica mid-message; test it on the Redis pub/sub with
  two API processes, and the reconnect path with a dropped connection mid-entry.
- **External consumers.** An outdated CLI is refused by PR 1 before PR 2 changes
  the shape; the release notes give the upgrade command. The GitHub Action reads
  the realtime contract directly (§1.6); an Action older than `v2` loses its
  live lines against the new platform but still reports the run's outcome (§6.1).
- **assistant-ui external store.** Its documented handlers cover send, cancel,
  running state, resume and attachments; cover the switch with round-trip tests
  (entries → assistant-ui parts → rendered thread) on the existing chat fixtures.
- **OpenTelemetry names** are at "Development" status; `TRANSCRIPT_VERSION`
  absorbs a later rename on our side.

---

## 6. Points settled after the grilling

### 6.1 The GitHub Action follows the new stream in a `v2`, the platform keeps no `run_log` frame

The platform keeps no `run_log`-shaped frame for the Action. In PR 2 the
`run_log` frames leave `GET /api/realtime/runs` and `GET /api/realtime/runs/{id}`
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
6. Their `run_logs` rows are deleted by a batched, resumable script.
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
16. The unification starts after #2659 is merged. The four defects found on
    the way were fixed on `main` first, by #2714 (§1.5).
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
