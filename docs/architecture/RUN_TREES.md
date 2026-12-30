# Run trees

A run whose loop the platform hosts launches child runs with the `start_run` tool of
`@appstrate/platform` and cancels them with `cancel_run`. The user-facing contract is
`docs/site/features/child-runs.mdx`; this note is where each rule lives in the code.

## Membership

- The parent edge is `runs.origin_run_id` (+ `origin_tool_call_id`), the column an MCP-launched run
  already carries. Membership is `runs.root_run_id`, set **only** on a run `start_run` launched:
  the root's id, inherited down the tree (`root = parent.root_run_id ?? parent.id`). A tree's root
  carries none. A run with an origin and no root is not a member: one the MCP server launched, or
  one whose tree lost its root, since deleting a run nulls the `root_run_id` naming it and leaves
  the parent edges between the others. It is never counted, cancelled with its origin, nor
  reachable by `cancel_run`.
- A run's descendants are read by one recursive query over the parent edge, members only
  (`descendantIds`, `services/run-tree.ts`), served by the partial index
  `idx_runs_origin_run_started`.
- Admission happens in `createRun` (`services/state/runs.ts`, `admitRunTreeChild`), in the creating
  transaction, after the organization, package and file locks: the parent row `FOR SHARE` (its
  terminal update waits; a parent no longer `pending`/`running` is `409 run_tree_parent_ended`),
  then a count of the root's living members against `RUN_TREE_MAX_LIVING_DESCENDANTS`
  (`409 run_tree_cap_reached`). The organization's admission key (`orgRunConcurrencyLockKey`),
  which every `createRun` takes first and holds to commit, makes the count and the insert one step
  across instances; the partial index `idx_runs_root_run_status` serves the count.

## Reading a tree

- **Level.** A run with no `root_run_id` is a root (a plain run, a tree's root, an MCP-launched run),
  every other run a sub-run. `level=root|sub` and `root_run_id=<root>` filter `GET /api/runs` and
  `GET /api/orgs/{orgId}/runs` on that (`lib/run-list-filters.ts`, `listGlobalRuns`), over what the
  caller reaches. A tree has one actor but may span several spaces (see "A child in another space"):
  each row is read under the caller's grants in its own space, and a run whose root and parent the
  caller does not read is a root to them (`runReadCondition` over the aliased row above it,
  `readsAbove` in `services/state/runs.ts`).
- **`sub_runs`.** Every run row carries what the runs below it add up to, at every depth and without
  itself: `total`, `active`, `failed`, `cost`, `cost_pricing_status`, `tool_call_count`; `null` when
  none is below. Below a root are the members naming it, so a run whose parent was deleted
  (`origin_run_id` nulled) hangs from its root; below a member, those its parent edges lead to. One
  query per page (`readSubRuns`, `services/state/sub-runs.ts`) reads the trees of its rows through
  `idx_runs_root_run_status`, and none when `?fields=` leaves `sub_runs` out.
- **`origin_run`, `previous_run`.** Every run row names the run that launched it, a child's parent
  or an MCP-launched run's launcher, and the run it continues (see "Continuing a run"): `id`,
  `runNumber`, `spaceId`, `packageId`, `agent_name`, `package_ephemeral`. An MCP launcher may be in
  another space and a continued run another member's, so both are read under the caller's own reach
  (`runReadCondition` over the grants of the route) and are `null` outside it: a one-space route
  names no launcher of another space, the organization-wide twin does when the caller reads it
  there. One query per page for both, by primary key (`readRelatedRuns`,
  `services/state/related-runs.ts`), and none when `?fields=` leaves both out or no row has either.
- **`run_context`.** The tool answers a run of a tree with the chat conversation and the schedule of
  the root, at any depth: a child's own row records neither. An MCP-launched run is its own root, so
  both are null for it. What the tool returns: `docs/site/features/tools.mdx`, "Run context".
- **`tool_call_count`.** The run's own `tool_call` parts. `createRun` writes 0 and
  `persistEventAndAdvance` adds those of each assistant message in the write that claims its
  sequence, so a replay counts once and a rejected entry nothing. A chat message's are counted
  too. NULL is a run created before the column: it stays NULL, and makes the sum above it `null`.
- **The frame.** `run_update` carries `rootRunId`, so a list knows which root a sub-run's change
  concerns. Deleting a root nulls its members' `root_run_id`: they become roots, and each sends its
  frame.
- **A conversation's runs** are the ones it launched and their whole trees
  (`conversationRunIds`, `@appstrate/db/conversation-runs`): the files and integrations a
  conversation shows are read over them, and `context_chat_session_id` keeps them in the run lists.
  `chat_session_id` keeps the runs it launched only. Both answer the session's author alone
  (`ownConversation`, `lib/own-conversation.ts`): to anyone else, no run matches. The conversation's
  own messages are runs too, and none of these (`CHAT.md`, "A message is a run").
- **A run a message launched names both origins and is a root**: `origin_chat_session_id` and
  `origin_run_id`, no `root_run_id` (CHECK `runs_two_origins_is_root`). It belongs to the
  conversation, not to a tree under the message, so the message's end does not cancel it.
- **The sum of a filter.** `GET /api/orgs/{orgId}/runs/summary` answers the figures of `sub_runs`
  over the runs the organization's list keeps for the same caller and filters
  (`summarizeGlobalRuns`), so a client needs no page of them to show a total. A matching sub-run
  counts as a run of its own.

## Continuing a run

`previous_response_id` launches a run on the exchange of a finished one: a saved agent on one of its
own runs, an inline run on another inline run. It is another relation than the tree's: a turn may
continue a run of any tree, or of none.

- The edge is `runs.previous_run_id`, served as `previous_response_id`; `runs.exchange_id` is the id of
  the run that opened the exchange, set on every run that continues one and kept when the previous run
  is deleted: a run with an `exchange_id` and no `previous_run_id` has lost part of its context.
- One function judges it for every door, `resolveRunContinuation` (`services/run-continuation.ts`):
  the two launch routes, which the MCP `start_run` and the chat go through
  (`services/request-run-launch.ts`), the validation of an inline launch, and a child launch.
- **The launch always states what runs; the field adds the conversation.** A saved agent is resolved
  as for any launch, and must be the previous run's at the same version. An inline launch gives its
  `manifest` and `prompt` as ever and gets a package of its own: nothing is taken from the run it
  continues, whose definition it may change. The chat's `continue_run` is where a composition is given
  again for the model (`CHAT.md`).
- **The run it continues says what the launch is, never its caller** (`resolveRequest`,
  `services/request-resolution.ts`). When it waits for nothing, the launch is a new request,
  judged in full. When it asked a question, or handed calls over to the application that launches, the
  launch is its answer: a reply, the results, a message. An answer goes on with a request, so nothing the
  agent requires of a new one is asked, it takes no `input` (`400 answer_takes_no_parameters`), and the
  new run records no parameter. A launch that leaves the question open is refused (`400 answer_required`).
  The message and the parameters are judged by one call at every door (`messageRefusal`,
  `services/message-refusal.ts`).
- **Whoever reads all of a run may continue it**, since the new run is told the whole exchange.
  Both doors ask `continuesRun` (`lib/run-visibility.ts`): a right to read runs, over a run the
  caller reads (its own, or any with `runs:read-all`), and `agents:read`, which shows what a run was
  given, for a run that is not its own. An API key acts for its creator, so the runs of its creator are
  its own, whatever launched them. This is where continuing says more than reading: without
  `agents:read`, a caller is shown of the input of its own runs only what its person gave from the
  dashboard, and an input it did not write (a schedule
  that runs as it) can be told by the run that continues it. The exception is kept because a `runner`,
  and most end users, could hold no conversation otherwise. A child launch adds the runs its parent launched. Every run of the
  conversation is asked the same. The run a launch names answers as a missing one when refused.
  `rerun_from`, which gives the new run the message and the input of the old one, or those sent in
  their place, asks the same of the run it names. It refuses a run launched with an application's
  tools, or with its results of their calls (`409 run_has_client_tools`): a message and an input are
  all it replays, with the history an application reported (`runs.reported_history`), which comes again
  whichever message is used. One that answered a question gives that answer again, and takes neither a `message`
  nor an `input` (`409 run_already_answered`): it would be a second answer.
- It returns the turns of the chain, oldest first, read by primary key in one query. `createRun`
  counts them again under the organization's admission lock, which every deletion of runs takes: a
  run is never created on a turn deleted since.
- A remote run refuses it: its loop is not the platform's. A conversation of inline runs
  can be continued until the first of them is purged of its manifest, prompt, message and transcript
  (`INLINE_RUN_LIMITS.retention_days`, `services/inline-compaction.ts`).
- **The results of client tools open the new run.** When the run continued handed calls over to the
  application that launched it, that application's results are the opening entries of the new run: one
  `tool` message per call, in the order of the calls, written by `createRun` in its own transaction,
  before the `system` and `user` messages. Only the Responses API brings them, and owes them; another
  door continues such a run without (`RESPONSES_API.md`, "Client tools").

- **A run that ended on a question** (`input_required`) opens the run that continues it on the
  question's response, after the results above: `resolveRequest` writes it for every door, as answered by
  the message of the new run (`in_message`) unless the launch brings the reply. Results alone leave the
  question without an answer, and are refused (`400 answer_required`).
- **What a run opened on is read by one module** (`services/run-opening.ts`), off its transcript, the
  only place that holds it: the results, the answer, then the entry that follows. A replay,
  `question.answer` of the run that asked, another version of a chat message, a chat question answered
  already and the loop's history all go through it.

### An exchange in the run lists

The id of an exchange is that of the run that opened it: `coalesce(exchange_id, id)` in SQL,
`exchange_id` being `null` on the opener. The opener is the earliest run of its exchange, so a later one
always names it. This is about runs, never about a chat session (`chat_session_id`).

- **A row is a run.** No list groups the runs of an exchange, and `total` counts runs.
  `exchange_id=<id>` keeps the runs of one, on any branch, in every list and in the summary
  (`runsOfExchange`, `lib/run-exchange.ts`). It filters what the caller may read, as any other.
- **What an exchange adds up to** is the summary with `exchange_id`: how many runs, how many go or
  failed, and what they cost. The runs below them are left out, since they are of no exchange unless
  they continue a run themselves: `sub_runs` of each listed run has theirs.
- **Read state.** A run reads the ones it follows, its ancestors by `previous_run_id`, and none of
  another branch (`onBranchOf`, `services/state/run-reads.ts`): when it finishes, for its own
  recipients, and when its reader opens it. A run launched by a chat session does so though it records
  no read state of its own; a child run does not, as its parent alone is told its end. No failure notice
  is acknowledged that way. A branch stays unread until one of its own runs is opened or it goes on: the
  Runs badge, which counts unread runs, counts one for an exchange followed in order and one for each
  branch that has an unread answer. A deletion takes the
  edge with it: what comes before the deleted run is no longer read with what follows.

### Agent conversations

A person takes a run to their chat to go on with it there, or writes to an agent from the chat with no run
before: an agent conversation, a row of `chat_sessions` whose `exchange_id` is the id above. It follows
one branch, by its last message (`head_run_id`), as a conversation with the assistant follows its own. It
holds a name, a space (that of its runs) and nothing else (the CHECK `chat_sessions_agent_holds_nothing`):
the rest is read from the runs. An exchange holds as many as its people opened.
`apps/api/src/services/agent-conversations.ts` writes them.

- **It is opened by its first message alone**: a launch or an answer that carries `agent_conversation_id`,
  an id the page mints. That message continues a run, or none: its run then opens the exchange, whose id
  is its own.
- **A launch that names one is judged by the run it goes after** (`holdConversation`): the one it
  continues, the one it relaunches, or none. An id nobody has is opened, but for a relaunch (`404`). An
  agent conversation of the caller in the space moves when it ends on that run, else the launch is
  `409 chat_head_moved`, whatever its exchange. Any other id answers as an unknown one.
- **It moves to each run its person launches after its last message**, from the page of that run too:
  a reply, an answer, or a relaunch, which takes its place. What goes on from an earlier run is another
  branch, which no conversation follows.
- **Its exchange can change, by a relaunch**: a message that continued no run is relaunched as one that
  continues none, which opens another exchange, and the conversation takes that one (`moveConversation`).
  Its name stays, and the run relaunched stays in Runs.
- **It only goes to a run that takes a message** (`requestedConversation`,
  `services/request-run-launch.ts`): not to a personal
  assistant, nor to a version that declares no message. A launch that names the
  conversation is refused (`400 agent_takes_no_message`); one that does not, from the page of the run,
  launches its run and leaves the conversation where it is.
- **Only its person moves it, and only from the dashboard's own session** (`fromDashboard`, decided at
  the door). Naming one asks for the chat's permissions and for reading one's runs, as going on with it
  does (`assertSendsInChat`). What an API key, MCP, the CLI, a schedule, a run or a colleague launches in
  the exchange opens none and moves none.
- **It is written with the run**, in its transaction (`holdConversation`, `moveConversation`), so a
  refused launch leaves it as it was, and the same message sent twice launches one run. The end of its
  last message moves its last activity once committed (`recordLastMessageEnd`); reading and renaming never
  do.
- **Its messages are the runs of its branch since it was opened**: the run it started from is none, the
  one of a first message that continues nothing is one. The read of one run names it to its person
  (`agent_conversation_id`, `conversationOfRun`).
- **Its name is the person's own words**: the text of its first message, when the run records that they
  wrote it (`runs.message_authored`:
  [RBAC, §3.3](RBAC_PERMISSIONS_SPEC.md#33-space-roles)), or the text they answer with.
  With none, it has no name. No run carries the name, nor does the search of Runs match it.
- **It goes with its runs**, its space or its person ([ASSISTANT.md](ASSISTANT.md#when-its-owner-leaves)),
  and stays when its agent is deleted, as the runs do. Taking it out of the chat deletes the row and no
  run.

What the chat does with one: [CHAT.md](CHAT.md#the-list-holds-two-kinds).

### A conversation in the Journal

The web app draws a conversation from the reads above, in the Journal of each of its runs and in the
chat ([CHAT.md](CHAT.md#drawn-by-the-web-app-not-by-the-module))
(`apps/web/src/components/run-thread/`): the whole branch that run is on. What was drawn
stays while the reader moves along the conversation (`RunThread`), and a run is drawn the same whether
the page is its own or not: what the platform wrote to the agent and its routine steps are in the Trace
of each run, never here.

- **One list read gives the order, the statuses, the durations, the costs and what is unread**
  (`exchange_id=<id>`, `useExchange`). It is made again whenever a run of the exchange, or of the tree
  of one of its runs, moves (`handleSSEMessage`), so it never asks for an input or a result. What was
  asked and the transcript are read run by run, one screen ahead of the reader.
- **The page opens once, after that read**: where it opens depends on whether another run follows, so a
  finished run that others may follow waits for it as one that continues another does, and opens on its
  run when it fails. It is also what says that a run above the one shown is unread, which opening this
  one then reads, and what the thread cost (`spendOfTurns`): each of its runs with those below it,
  never another branch's.
- **A transcript is read once for as long as the reader moves along the conversation**
  (`createTranscriptHolder`, `packages/ui/src/transcript/use-transcript.ts`): the Overview, the
  Journal and the Trace share it, and going to the next run, to another branch or to any run by its link reads what
  is new alone. The page holds the run it shows until the other one is read (`RunRead`,
  `apps/web/src/pages/run-detail.tsx`).
- **A run drawn beside the page's own is read once it is settled, and never again** (`onceSettled` of
  `useRun`), except the last of the branch: the end of a run re-reads every run on screen, and what is
  drawn of the settled ones did not move. The last one is re-read as the page's own is, for its `can_message`,
  which moves with the agent (its settings, its activation in the space). A frame
  that says one ended says little of what it came to: it is read again before it is patched, or
  forgotten when nothing on screen reads it (`handleSSEMessage`).
- **A stream per message in progress, none for a finished one** (`CHAT.md`, "A run in a transcript").
- **The answer to a question is drawn by the run it opens**, as what the person gave it: off that run's
  own transcript, under the questions, which the run that asked holds and the thread reads once. The
  card of the question holds it too, for its form to stay filled: off the detail of the run that asked
  (`question.answer`), which only names to a reader the run they may read.
- **The message box follows the last run of the branch**, drawn or not, so that it neither moves nor goes
  when the reader opens an earlier run. When that run waits on a question of the reader's, the message is
  its answer, sent only while that run is drawn: the launch carries it as `previous_response_id` alone.
  A written message belongs to the run it was written for. When the thread comes to end on another, by
  neither the reader's choice nor a launch of this page (that run is deleted, takes none any more, or
  another tab went on from it), the message goes after the new last run by a click on the button, which
  names it, never by Enter (`moved`, `components/run-thread/thread-drafts.ts`).
  Whether there is a box is the API's answer, `can_message` of that run's own read (`canMessage`,
  `apps/api/src/services/run-message.ts`): who may go on by a message, given what the run waits for. It
  turns false once a question is answered, when nobody can make a new request. It never says when, which the box
  judges by the state of the run, nor what else the agent requires, which its input says
  (`missingRequiredFields`, `@appstrate/core/input-resolution`). Neither what a launch answers nor a row of
  a list carries it. The run just launched is given the answer of the one it continues, until it is read
  (`useOpenNextRun`); one that continues none was let through as a message, so it takes the next.
  Under a row, the box holds its place, out of use, when the row makes it likely.
- **The opener is never looked up**: it may be deleted, or not the reader's. Its id is only a filter.
- **What is missing is said off a list that was read.** When it cannot be read, the run is drawn alone
  under the failure, and nothing is said of the one it continues.
- **A message of the chat has its run alone there**, and a link to the chat, which is where its
  conversation is read.
- **One branch is shown** (`conversationThread`, `apps/web/src/lib/conversation-thread.ts`): the one
  the page's run is on, down to the run started last under it, as in the chat (`branchEnd`,
  `@appstrate/core/run-branch`), or under the end it had while something is written after it
  (`useHeldEnd`, `components/run-thread/thread-drafts.ts`). An agent conversation
  ends on its last message, whatever continues it: what a colleague adds is read on the page of a run. The parent of a message is the run it
  continues, when the reader may read it; else the message just before it in the order of the lists,
  with a gap between the two. Messages that continue the same unreadable run still compete for one
  place, since `previous_response_id` names it.
- **Known limit: a deletion takes the edge with it.** `previous_run_id` is nulled, so two messages that
  continued the same deleted run no longer say so: they follow each other, each under its own gap,
  instead of competing. A message may likewise land after one of another branch.

### What the loop starts from

`loadRunHistory` (`run-launcher/run-history.ts`) reads the transcripts of the turns, and `PiRunner`
opens its session on them with the projection the chat uses (`packages/runner-pi/src/transcript/`).
A provider reads its prompt cache by the exact start of a request, so the rule is: same version,
model, connections and door, no summary, and the first request of a turn starts with the last one of
the turn before, byte for byte. Four things are not given back as they were: the reasoning of a model
alias, the one a message ends on, one the store cut, and an image a tool returned, named in its place.
The images and PDFs given as input end the shared start too, where they stop being sent
([FILES.md](FILES.md#what-a-loop-sends-its-model)).
`run-continued-context.test.ts` holds the rule on the Anthropic, OpenAI (both), Mistral and Gemini wire
formats.

- **Read from the newest summary on**, in one query whatever the number of turns
  (`listConversationEntries`): from the first entry the newest usable summary kept
  (`kept_from_entry_id` of its `compaction` step), and nothing older is loaded; a step that names no
  entry is skipped, and without any the whole conversation is read. The system instructions each turn
  recorded are left out. A turn deleted or purged since the launch fails the run, which never starts
  from less than it says.
- **Then the opening entries of the run itself**, read in the same query
  (`run-launcher/run-history.ts`): the calls and their results follow each other, for this run and for every later one of the conversation.
- **At most 16 MiB of it** (`HISTORY_BYTE_LIMIT`), more than any model's window: a conversation gets
  there only when its summaries keep failing. Past that the run fails, and its error says to continue
  an earlier run or to start a new conversation.
- **Reasoning goes back to its author alone**: the same model (`runs.model_id`), in a run pinned to
  the same connection (`runs.model_credential_id`). Any other model reads the text, the calls and
  their results. A model alias hides what serves it, so it is given no reasoning back. A chat message
  follows the same rule (`writtenBy`, `run-launcher/run-history.ts`).
- **A turn that did not finish keeps what it finished.** A cancelled message keeps its text; its
  open reasoning and its calls, which never ran, are left out. A message the output limit cut is kept
  whole but for the reasoning it ends on, which a provider refuses with nothing after it, and with the
  errors Pi answered its calls with: the model read both and went on. A call whose result was never
  recorded is answered as having none.
- **The system prompt is built anew**, never replayed, and holds nothing that changes from one run to
  the next: the launch instant, the time budget, the folder of a child in a shared workspace and the
  files are stated in the task message.
- **The session id is the conversation's** (`piSessionId`), so two runs that continue the same turn at
  once share a cache key and nothing else.

### What its task says

`renderPlatformPrompt` with `continues` writes the new turn's task: the launch, this turn's input and
files, what the conversation does not already hold, then the message the run was launched with, which
closes it. The agent's prompt is not repeated (it is a text the run never fills in: input values are
always listed under `## User Input`), unless the draft's changed since. An inline run's prompt is what
this turn asks (`continues.promptIsRequest`): it is always given, even when it is word for word an
earlier one. A prompt that is given ends the task, after the message.

- **The message is quoted word for word** under `## Message`, between two tags its text does not hold
  (`packages/afps-runtime/src/bundle/message-part.ts`): whatever it imitates, it does not pass for
  what the platform says. A first turn quotes it at the same place, before the prompt. A message of
  files alone says so in one line.
- **The history an application reports** (`runs.reported_history`) is quoted the same way under
  `## Reported History`, just before the message, as context the platform did not record. It makes no
  transcript entry of its own: it is part of the task of the turn that brought it, where every later
  turn finds it.
- **The state (checkpoint, pinned slots, memories) is stated when it differs from what the model
  knows** (`readKnownContext`, `afps-runtime/src/bundle/carried-state.ts`): for each value, the newest
  of what a task message of the conversation stated and what a successful `pin` of it wrote. What
  someone else changed since is stated again, what was deleted is said to be. What a summary replaced
  is no longer known, so it is stated again.
- **What the run answers is announced**: the application's results to calls, or the person's reply to a
  question. When no input comes with it, the run has none to list.
- **A previous turn that was cancelled, failed or ran out of time is named as such**, with the advice
  to check what its last actions did.
- **The files of earlier turns are given back** (`FILES.md` "Between two turns"), in the same
  `## Files` list as this turn's, after them. Each line says how the file came: with the message, in
  which field, or from an earlier run; an inline run's `context_files`, which came in none of these
  ways, say nothing. Those left out are named below the list with the reason. A run without a sandbox
  reads them by URI, like its input files.
- **The rest of a workspace is lost, and a run that has one is told so**: drafts, downloads, saved tool
  results, installed packages, processes. A child in a shared workspace may still find what an
  earlier run left there: it is told to check. A large result set aside
  (`appstrate://tool-output/…`) lives as long as its run: reading one of an earlier turn answers to
  call its tool again.

### After a summary

A summary keeps no word of the agent's prompt, so every run, continued or not, is given it back right
after the summary (`createPromptReturn`, `transcript/given-back.ts`, whose bound and budget the chat's
skills share): in full when it fits, else its start, and never when the history kept still holds a task
that ends on it. Like the chat's skills it is in no session and on no transcript. The rest of a task
that a summary replaced, its message included, is in the summary alone.

## Launch

`services/run-tree-launch.ts` launches through the services the REST doors call, never through
HTTP. Every door, REST or `start_run`, judges its own rights, then takes two steps of
`services/run-launch.ts`: what the run executes, judged ready (`savedAgentDefinition` for a saved
agent, `inlineDefinition` for an inline run), then `launchRun`, which resolves the request
(`resolveRequest`, `services/request-resolution.ts`), creates the run and records it. A launch refused
as not ready, or on its parameters, has read no input file. A schedule's fire
(`services/scheduler.ts`) and a remote run (`services/run-creation.ts`) have launches of their own,
and judge their parameters by the same function (`resolveParameters`). A schedule's message is judged
with them, when it is written as at each fire (`resolveScheduledRequest`).

The actor, payer and API key are the parent's, and the space too unless the call names another; the
actor's permissions in the space are re-read (`actorPermissions`): they must hold
`agents:run`, for an inline child too, since a child holding only what its parent holds grants its
author nothing. The payer is the one the parent's launch door computed, handed down in memory with
the hosted scope: `runs.payer_user_id` does not serve, being null on a parent the organization's
model serves. An inline child runs on the parent's model, generation settings and run size, a named
one on its agent's; a model that is gone since falls back to the default for either. The call's `modelId` and `reasoning_level` go over either, as a request's own
`modelId` and `generation` do at the REST doors: an inherited setting the child's model refuses is
dropped, one the call sets is a 400. A run holds no tool that lists models, so the 404 of an unknown
`modelId` names those the actor may launch on, if it holds `models:read` (`assertChildModel`).

A parent launched with an API key (`runs.api_key_id`) holds what a request with that key would hold
now (`findLiveApiKey`, `effectivePermissions`): its creator's role in the space under the key's
scopes, for an end-user the key names (`Appstrate-User`) too, who must still belong to the space and
holds only what an end-user can hold (`apiKeyCeiling`). A
key revoked or expired since holds nothing. The scopes of an OAuth or MCP token are not stored on a
run, so a child of a run launched with one is judged on its actor's role alone.

`startChildRun` (`services/run-tree-tools.ts`) shapes the call with `shapeStartRun`
(`@appstrate/core/start-run-client`), the half of `launchStartRun` that sends nothing: argument
checks, the inline manifest's envelope and the result's shape are the MCP server's `start_run`'s.
What a model is told of the tool comes from one module for its three doors (an MCP client, the chat,
a run), `services/start-run-tool.ts`: one table of arguments, the differences being its options.
The launch's `warnings` are part of that shape (`withLaunchWarnings`): on the launched child, on the
end the call returns, and on the end the parent is told, for which the watch keeps them since the
child's row does not. Both tools describe them in the same words (`lib/launch-warnings-text.ts`).
A launch that failed after creating its child returned no warnings: that child's end has none.
With `childRun`, the materialized manifest gets no default `output` schema, so a child may answer in
text, and no `@appstrate/platform`: what the child holds is decided once, below.
`workspace` and `wait` are the native tool's own: its `wait` is a boolean, the MCP server's a number
of seconds. A refusal, of the arguments or of the launch, reaches the model as `{ code, error }`.

`launchChildRun` judges in this order: the parent is running and hosted here; the tree's launch rate
(`checkRunTreeRateLimit`, keyed by the root, at `INLINE_RUN_LIMITS.rate_per_min`, a refused launch
counted; `429 run_tree_rate_limited`, which says when to retry); `connection_overrides`, by the REST
doors' schema; then the services' own checks. It takes the tool call's signal and checks it right
before the run is created: a parent stopped mid-launch creates no child.

The files an `input` names, and the `context_files` of an inline child, are resolved for the
parent's actor by the run endpoints' own code (`resolveRequestFiles`, `request-files.ts`), under
those permissions; a file the parent run itself received or published, or one a run below it
published, needs no `files:read`, and a file of another space is accepted only when the parent
received it.

The parent's hosted scope (deadline, payer, skills, tools and `api_call` limit per integration, its
seat at the run gate, the watch of its children, `launchChildRun`, which `run-pipeline.ts` hands
down for `start_run` to call, and the sandbox it offers them) is held in memory by the process
hosting its loop (`holdRunTreeScope`, registered in `run-launcher/in-process.ts`); a run this
process does not host cannot launch (`409 run_tree_parent_not_hosted`).

## Scope of an inline child

An inline child whose manifest names no dependency holds what its parent holds (its integrations,
their tools, the skills it is told of), except `start_run`, `cancel_run` and the tools that act in
Appstrate, which no inline run holds; one that names any
holds those only, each integration with its parent's tools and configuration where its own sets none: the
integration's `default_tools` may hold one its parent lacks, which would refuse the launch.
`inheritDependencies` (`services/run-tree.ts`) writes that into the manifest in `launchInlineChild`,
from the parent's hosted scope: the tools its specs expose, so defaults, blocks and hidden tools are
already applied and an integration the parent started without is left out, at the versions the
parent resolved. A skill the parent does not load whole is `on_demand` in the child. One its prompt
leaves out (`disable-model-invocation: true`, reached only through another skill) is not declared:
it is in the child's bundle through that skill, as in its parent's.
The working copies the parent runs (`runs.dependency_overrides` at `draft`) are the
child's too, and so is the rest of its `integrations_configuration` (`scopes`), `required` aside.
Where `refuse_broader_connections` is on, a child asking for less than its parent's connection
grants is refused as any agent is, one inheriting from a parent with a blocked tool included. A child selects `start_run` in `integrations_configuration`, whose own
fields win.
The rules below judge an inherited scope like a written one.

`childScopeRefusal` (`services/run-tree.ts`) holds the truth table: every integration the child
declares is declared by the parent, resolved at the same version and source; every tool the child
holds, the parent holds (a parent holding every tool of an integration admits any list, a parent
holding a list refuses every-tool); every skill is the parent's, at its version; every connection
bound to the child is bound to the parent. It runs in `prepareAndExecuteRun` after the child's
context is built, before any row. Connections are imposed: the child's `connection_overrides` start
from the parent's resolved connections. So are `api_call` limits: `imposeApiAccess`
(`run-tree-launch.ts`) gives the child its parent's `methods` and `uris` where its manifest sets none,
and a value it sets that the parent's list lacks is refused (`run_tree_api_access_not_held`). A
named child runs with its own scope.

## A child in another space

A run that holds the Appstrate tools (below) may name a `space_id` in `start_run`; no other run is
told of the argument, and it is refused to them as an unknown one. Without it the child runs in its
parent's space. In another space (`otherSpace`, `services/run-tree-launch.ts`):

- **The person's rights there, read now** under the run's ceiling (`ceilingReach`,
  `lib/run-bearer.ts`). A space out of reach, one that does not exist and one whose role launches
  nothing answer the same `forbidden`.
- **A saved agent holds its own scope**, with the connections the ordinary cascade gives it there,
  `connection_overrides` included. It inherits the model and generation settings, the payer and the
  tree.
- **An inline child holds at most its parent's integrations** (next section). It takes the right to
  compose one there, and every package its manifest names must be placed there and readable by the
  person (`ownScope`).
- **Its workspace is its own**: `workspace: "shared"` is refused, `separate` is the default.
- **The space is recorded on the conversation** the run came from, if any, before the launch.
- **Following, waiting for and cancelling a child** read each member in its own space
  (`watchRunTree`, `cancelDescendantRun`). Admission, deadline, cascade and watchdog walk the parent
  edge, which knows no space.

## An inline run launched apart from its launcher

An inline run is launched apart from its launcher when a run launches it in another space, and when
a request of a loop launches it outside a tree: the `start_run` and `invoke_operation` of a chat
message, the `invoke_operation` of a run, a call a run makes to this instance through an integration.
`loopRunId` (`services/request-run-launch.ts`) knows the launcher by its bearer or by the origin of
an in-process dispatch. What a person, an API key or an application launches has no launcher, and
holds what it declares.

- **`childScopeRefusal` judges it too**, before any row, with `ParentScope.apart`: integrations,
  tools, `api_call` limits and connections are compared; skills and versions are not, since they
  belong to the space, nor are the integrations that are part of every run (`@appstrate/sandbox`,
  `@appstrate/platform`).
- **What its manifest leaves out is its launcher's** (`apartScope`, `services/run-tree-launch.ts`):
  tools, `api_call` limit and connections, written before the judgment. A manifest that names no
  integration holds none.
- **One that answers a question is held the same way**, by the loop that answers. It keeps what the
  run that asked was launched with (`optionsInForce`, `services/asked-run.ts`), a connection its
  launcher is not bound to now included: that one refuses the launch, which names the launcher's.
- **Two things a launcher goes without cannot be written, and refuse the launch where the run would
  have them**: a tool withheld from a launcher that holds every other, in a space that does not
  withhold it (`run_tree_tool_not_held`: the manifest lists the tools the run needs), and the
  account of an integration it uses without one, in a space where the person has one
  (`run_tree_connection_not_held`).
- **The launcher's facts are in the memory of the process that hosts its loop** (`holdRunTreeScope`,
  a chat message's too): its integrations with their versions, connections, tools and limits.
  Without them, a run that names an integration is refused (`run_tree_parent_not_hosted`).
- **A connection is never replaced by another**: a manifest that names another refuses the launch
  (`run_tree_connection_not_held`), and so does a space that binds its own to every run. One that
  cannot be used in the target space, or that the space does not allow, is refused as for any
  launch (`missing_integration_connection`).
- **A tool the launcher's space blocks stays out of reach** in a space that does not block it.
- **An inline run a loop asks for is executed by the platform**: `POST /api/runs/remote` refuses it,
  since nothing there would hold it to the launcher's tools.

## A run that acts in Appstrate

The tools of `APPSTRATE_TOOL_NAMES` (`@appstrate/core/integration`) are the MCP server's own, offered
in a run under `@appstrate/platform` when its agent selects them by name. `"*"` selects none.

**Who holds them** is decided once per launch, in `prepareAndExecuteRun`, which every launch reaches,
by `platformCeilingFor` (`services/platform-ceiling.ts`): a saved
agent whose home is the personal space of the person launching it, launched in that space, by them,
from the dashboard, from the chat, or from a run that holds them. An API key, a token, an MCP client,
a schedule, the Responses API and a role preview give none, and neither does a launch that does not
say what it comes from. The answer is stored as `runs.platform_ceiling`; `NULL` is no tools, and so is
a value that does not parse. A replay and a continued run are judged anew. A run whose agent selects
tools it is not given starts without them, with one `appstrate_tools_not_given` warning step (level
`info` for a run of a personal assistant, which selects them for its conversations).

**The ceiling** (`permissions`, `spaceIds`, `chatSessionId`, `viewAs`) only narrows. From the dashboard
it is empty; from the chat it is the turn's; a child takes its parent's as it is, never a wider one.

**The credential** is the platform's own bearer, which proves the person and is judged on their rights
at each request: [RBAC, §7.4](RBAC_PERMISSIONS_SPEC.md#74-the-platforms-own-bearer).

**The calls** (`run-loop/tool-sources/appstrate-source.ts`) go to `/api/mcp/o/{orgId}` in process,
through one client opened beside the run's other tool sources, one listing for all the tools. The calls
of one turn run in parallel, reads and acts alike, as in the chat. Before each call the run, a chat
message included, is checked to be still in flight (`callAppstrateTool`,
`run-loop/tool-sources/appstrate-client.ts`). The server knows the caller for a run (`issuingRun`): it offers no `start_run`,
since the run has its own whose children join its tree, never closes the list of spaces in a schema
the run reads once, and records a space on the conversation before the act. With the module absent, or
its listing failed, the run goes on without the tools, with one `appstrate_tools_unavailable` step.
The server's instructions become a section of the system prompt that holds nothing of the run, so it
stays the same bytes while the person's rights and spaces do.

**The results** go through the finisher the chat uses (`finishPlatformResult`,
`packages/runner-pi/src/platform-result.ts`; `CHAT.md`, "One engine"), with a run's options. No screen:
connect links are taken out and nobody is shown one, so the model is told to ask for the connection in
its answer. The run's own large-result step: a link read with `read_resource`, or a file of its
workspace, a text file it reads included. The images and PDFs it reads reach its model natively, a
pointer standing for them in the transcript.

A run launched by an operation called with these tools is no member of the tree: it names the run it
comes from (`origin_run_id`) and, when it qualifies, holds the same ceiling.

**A copy does not keep them.** A fork and an import, by any route, take the names out of an agent's
selection (`services/appstrate-tools-import.ts`): someone else's agent would otherwise act as the
person who took it in. An import says so in its `warnings`.

## Shared sandbox

`start_run` takes `workspace: "shared" | "separate"`, `shared` when absent. A sandbox belongs to the
run that started it (`SharedSandbox`, `services/run-loop/shared-sandbox.ts`, created by
`run-launcher/in-process.ts` and held in the run's hosted scope). A shared child uses the one its
parent offers: the parent's own, else the one the parent was itself offered. So an all-shared tree
has one sandbox, the root's, and under a `separate` child the shared ones use that child's.

- **Admission.** Judged by `sharedSandboxRefusal` in `prepareAndExecuteRun`, before any row. For
  each local integration the child starts with, the sandbox runs it, at the same version and source,
  bound to the same set of connections, by a runner started alike: server, workspace mount, network
  and egress rules, machine grant, how credentials are delivered, login. Credential values are not
  compared: a refresh changes them. Otherwise
  `409 run_tree_sandbox_mismatch`, naming the integration and the difference; with no sandbox
  running to share, `409 run_tree_no_sandbox_to_share`. A child with no local integration needs none
  and passes. No runner is ever added to a running sandbox.
- **Tools.** The sidecar serves every tool of its runners and knows no selection: each run's tools
  are exposed by the platform, from that run's own spec (`exposeReportedTools`,
  `tool-sources/exposure.ts`).
- **Session.** The child waits for a sandbox still starting, then uses `SandboxSession.attach`: an
  MCP client of its own, the owner's workspace port and loss. Its `stop()` ends its own calls only.
  A sandbox lost mid-run fails the child as it fails the owner.
- **Attribution.** Each `/mcp` request of an attached session carries the child's own signed run
  token (`x-appstrate-calling-run`), and the sidecar reports that call to
  `/internal/integration-calls` with it, so the ingestion route judges the child as it judges any
  run. At its end only its own records are waited for. See `SIDECAR.md`, **Calling run**.
- **Files.** What the platform places for a sharer (skills, input files, large results) goes under
  `.runs/<runId>/`, in the usual layout; its task states those paths, and names the folder only
  when its skills or input files are there. A sharer whose own
  integrations give it no workspace gets nothing placed. Who publishes `outputs/`:
  `FILES.md`, "`workspace/outputs/` sweep".
- **Size.** The child runs on the owner's machine: its plan takes the owner's resources and records
  the owner's `run_size`. A child with no local integration records its own.

## Order of the ends in a shared sandbox

`SharedSandbox.end()` runs in the owner's own terminal, before `outputs/` is swept, and at the start
of its teardown, before the sandbox stops; both await the same `end()`. From then on nothing joins:
a child whose loop starts later is cancelled instead. `end()` cancels every sharer through
`cancelRun`, children and deeper descendants alike, which aborts their loops at once, before the
sandbox can answer them with its own end, then waits for their terminals, at most 5 s: a sharer that
does not stop does not hold the sandbox. When the sandbox itself was lost, the sharers are first
left 2 s to fail with that loss. A child's own end only takes it off the list.

The owner's cancel route, whose finalize is written elsewhere, reaches the same `end()` through the
teardown; `cancelLivingChildren` (below) may cancel the same children, and whichever comes first
writes the terminal, both `cancelled` for the end of a run above.

## Deadline and end

A child's deadline is an instant, fixed at launch: its parent's, less 10 seconds the parent keeps to
conclude in (`childDeadline`). A launch that leaves the child under a second is refused before any
row (`409 run_tree_deadline_passed`). The child's loop (`run-launcher/in-process.ts`) turns it into
its timeout when it starts, `min(own, time left)` (`secondsLeft`), so the time spent in the run
queue and booting counts; a child still queued at its deadline ends as `timeout` without calling its
model. An inline child whose manifest states no `timeout` is given the time left at its launch
(`launchInlineChild`), under the platform's ceiling, rather than the 300 s default. Its own children's
deadlines follow from the one it got.

When a run is finalized, the CAS winner calls `cancelLivingChildren` (`run-event-ingestion.ts`):
each living member whose `origin_run_id` is that run is cancelled through `cancelRun`
(`services/run-cancel.ts`, the cancel route's path: abort, stop the workload, synthesise a
`cancelled` finalize), and its own finalize cascades to its children. Every terminal status does
it. A `success` normally has no living child, the loop having waited for its descendants (below);
a launch racing that end can leave one.

A member that outlives its parent anyway (the parent's process died before its cascade landed, a
cancel failed) is cancelled by the watchdog's tick (`runWatchdogTick`): it lists the living members
whose `origin_run_id` row is terminal under its sweep lock (`listOrphanedTreeRuns`), and cancels
them once the lock is released (`cancelOrphanedTreeRuns`, the pass `cancelLivingChildren` uses too).

## A run that ends on a question

`ask_user` lets a run ask the person it acts for (`services/run-question.ts`).

- **Who is given it.** Every run whose loop this platform hosts, whatever launched it, when its agent
  selects the tool by name (`holdsAskUser`, on what the run holds once the space's blocks are taken
  off): neither `"*"` nor the default selection holds it, and an inline child does not inherit it. A
  run outside the platform goes without.
- **The manual of the Appstrate tools follows it** (`modules/mcp/router.ts`). To a run or a message that
  holds `ask_user`, it says to ask with that tool, in the very sentence that has the user choose a space
  or an option: measured with a real model, a rule elsewhere does not outweigh a "reply and wait" there.
  A run without it is told to put the question in its result (`RUN_QUESTIONS`), and a client to ask its
  user. The bearer says which (`IssuingRun.asksQuestions`).
- **The loop serves it**, not the run MCP server: `PiRunner` takes it as `question`, offers it last
  under its bare name, and ends the run on the call as on a client tool's. The other calls of the
  step answer first. The run is `input_required` and owes no `output`. It is `failed` when its question
  could not be stored, for nobody could answer it.
- **Which call asks is recorded, never inferred.** The loop hands over the call it accepted, with the
  entry that holds it. `finalizeRun` checks that this entry is stored, and records a `question_asked`
  step (`entry_id`, `tool_call_id`) in the transaction that ends the run. Every reader takes the
  question from that step: the doors that answer, the chat, the Journal and the Traces (`questionAsked`,
  `@appstrate/core/transcript`), and `appstrate run`. A question call without it was never asked, whether or not its
  refusal was stored. The step names the entry too, since a provider may give calls of two messages one
  id.
- **What launched the run** with `start_run` reads the questions in its result, never an error, with
  the one sentence that says how to answer (`START_RUN_HOW_TO_ANSWER`,
  `@appstrate/core/start-run-client`). A child's end notice and its `run-result` say the same, and an
  MCP task completes with it. It answers with `start_run`'s `kind: "answer"`: over MCP and from the
  chat that is the route below; for a child, `launchAnswerChild` (`services/run-tree-launch.ts`)
  launches in process the saved agent or the inline definition the child was.
- **An answered child is judged as a new one**, by what the run that answers holds: it may be a later
  run of its parent's exchange, and hold less. An inline child keeps its model when it still loads,
  its new parent's otherwise, and takes the time its new parent has left.
- **The answer** is what the run that continues it brings ("Continuing a run"), or a reply sent to
  the run itself (`POST /api/runs/{id}/answer`, `launchAnswer`). `answered` is stored nowhere: a run
  continues it.
- **It goes on as it was launched**, by a reply or by a message, at every door, a child's included
  (`optionsInForce`, `services/asked-run.ts`): the model, the generation settings, the connections and
  the dependency overrides of the run that asked hold wherever the launch states none. Its connections
  are those it was bound to (`runs.resolved_connections`), whatever layer chose them, for a cascade
  read again could bind another account. One that is gone, or outside what an administrator imposes
  now, is never replaced by another: the launch is refused as any that names it
  (`override_connection_unavailable`, `override_outranked`), the question stays open, and the answer
  comes again with the connection to use. An integration bound to none goes through the cascade again,
  unless `[]` was picked for it. A model that is gone falls back to the agent's. A run that asked nothing is
  continued under what the new launch states alone. A message of the chat that answers the assistant itself,
  whether a message or a run of it asked, is outside this rule: it holds what the assistant's settings
  select by then ([CHAT.md](CHAT.md#replying-to-a-run)).
- **Who answers** is one rule, narrower than who may continue a run. It is written once, in SQL
  (`askingColumns.awaits`, `services/run-answer.ts`), and read by the doors (`mayAnswer`), the run
  itself (`question.awaiting`), its notice and `awaiting_answer=me`. In this order: a message of the
  chat waits for the next message of its conversation; a child, for the exchange of the run that
  launched it; a run a conversation launched, for a message of that conversation; any other run, for
  the person or the end-user it acts for, themselves or in a message of theirs, never through another
  run. A launcher that was deleted leaves the run to its own person. Every door that continues a run
  passes the rule in `resolveRunContinuation`. What a launch comes from is the origin the server set
  on the dispatch, never a field of the request.
- **Once**, whatever the version of the conversation. The run that asked is locked and judged again in
  the transaction that settles it (`settleAskingRun`): a launch, a message of the chat, or a cancel
  (`run-abandon.ts`), which ends it `cancelled` under `QUESTION_ABANDONED`. A replay of the run that
  answered continues it again, and so does an application that sends the same request again
  (`assertSameRequest`), when its answer started a run that did not succeed and that nothing continues
  (`AnswerDoor.resends`). Two requests are the same when they give the same results, the same answer,
  the same message and the same parameters, whatever the options. A file is compared by its name and its
  content (`files.sha256`), since one sent again is stored under another address. Any other is refused
  (`409 run_already_answered`): a failure takes nothing of the first one back.
- **Who is told** (`run_input_required`, written with the end of the run): the person or the end-user
  it waits for, alone. No read route reads the notice while the run waits; `settleAskingRun` does, for
  good: once the message that answered is taken back, or deleted with its conversation, the run waits
  again and `awaiting_answer=me` lists it, with no new notice.

## Waiting

A waiting `start_run` reads the child's terminal through `waitForRunTerminal`
(`services/run-wait.ts`: Postgres `NOTIFY run_update`, with a polling fallback), so a child hosted
by another instance is observed too. The wait is bounded by the parent's deadline and ends when the
parent's tool call is aborted. The result (`readChildRun`, `run-tree-tools.ts`) is the `start_run`
payload: status, the child's `output` when it called it, else its last assistant message
(`readFinalMessage`, which `GET /api/runs/{id}` serves as `final_message`), its error, and the files it published. A result past
`RUN_RESULT_INLINE_MAX_BYTES` is cut, an error too; a cut result names the URI to read it whole with
`read_resource`, `appstrate://run-result/<runId>` (`run-loop/bundle-resources.ts`): only the run
that launched the child reads it. A text file the child published, or a run launched below it, is
read the same way at the `appfile://` URI its result lists (`readChildFile`, `run-tree-tools.ts`).
Descent authorises it, with no `files:read` asked; any other file is "not found", an input of the
child included. A file that is not text, or over 16 MiB, is refused in words that say which run can
open it. With `wait: false` the call returns the launch (`id`, `packageId`,
`status`, `done: false`) and a `message` saying how to wait and that this URI says where the child
stands. Read while the child runs, it answers that (`done: false`, see [Progress](#progress)), never
an error (`readChildResultText`). The prompt tells a child with no `output`
tool that its last message is its result, as it tells a run a conversation launched (`launchedBy`),
and a run that launches runs how it waits (`renderEnding`,
`@appstrate/afps-runtime` `platform-prompt.ts`). Every text that tells a run to wait names what to
write, "end your turn with one short sentence and no tool call": told only to end its turn, a model
with nothing to write calls a tool instead.

A launched run receives nothing more: `start_run`'s description, the chat's prompt and its wake-up
message say to launch a run that needs another's result only after that result has come.

## Progress

`readRunProgress` (`services/run-progress.ts`) says where a run and the runs below it stand: a flat
list, the run first, then its descendants in launch order. Each carries its status, its times, its
last five `log` lines cut to 300 characters, when its transcript last grew, and the tool a living run
is calling (the first call of its last assistant message with no response). At most
`RUN_PROGRESS_MAX_RUNS` runs are listed, more than a tree may have alive: every living one, then the
last to have ended; `omitted_runs` counts the rest. Three queries, whatever the size of the tree: the
rows, the lines, the activity, the last two as one probe per run of the `(run_id, id)` index.

`last_heartbeat_at` is not in it: the pump beats for as long as the process hosts the loop, so it says
nothing of the agent. Nor is any message text, tool argument or tool response, so there is nothing for
`runTranscriptWithheld` to take out.

- **`GET /api/runs/{id}/progress`** (`getRunProgress`) follows the read rule of `GET /api/runs/{id}`,
  passed to the query and asked of every run listed: a descendant the caller may not read is neither
  listed nor counted. It has no `/api/orgs/{orgId}` twin, as the transcript has none: the chat names
  the run's space in its call.
- **The parent** reads it at the child's `appstrate://run-result/<run id>` address
  (`readChildProgress`), authorised by descent, with each run's `remaining_seconds`. That one comes
  from the scope the process holds (`HostedRunTreeScope.deadlineAt`): no row stores a run's deadline,
  so the route does not serve it.
- **The alert** below carries the same entries.

## Notices and the waiting parent

The runner gets the children through a port (`ChildRunPort`, `@appstrate/runner-pi`
`child-runs.ts`), implemented by `watchRunTree` (`services/run-tree-watch.ts`) and injected by
`run-launcher/in-process.ts`; the CLI's loop gets none.

- **One entry per child.** `startChildRun` opens it before the launch (`RunTreeWatch.launch`):
  launching, then followed (launched with `wait: false`, or its waiting call ended without its end),
  then ended (its payload read with `readChildRun`, the call's own shape), and gone once the model
  received the end, its call returned it, the run's own `cancel_run` caused it, or the launch
  failed. A child is open for as long as its entry exists, so neither a launch in flight nor an end
  not delivered yet lets the run end. A living direct child no entry names (its launch failed after
  creating the run) is adopted.
- **`cancel_run`.** Its return tells the end it caused (`RunTreeWatch.cancel`): a direct child it
  closed leaves the watch, with no notice, no step, and nothing holding the run open but the
  child's own descendants still being cancelled. The end is held back while the cancel runs, so it
  is never steered in first; a cancel refused with `not_cancellable` releases it, and it is told. A
  child anyone else cancels is told, and so is a deeper descendant's end to its own parent.
- **Failed reads.** A read of the tree or of an end is tried 6 times, over about 15 s. An end that
  still cannot be read is told as such (`status: null`, an `error` saying so); a tree that cannot be
  read fails the run.
- **Live loop.** An end ready while the loop streams is steered in (`session.steer`): Pi delivers it
  at the next turn boundary, with every other notice queued by then in one request
  (`steeringMode: "all"`). It is recorded as a `child_run_ended` step, and told, when Pi delivers
  it (`message_start` of the steered text). A steer queued after Pi's last turn boundary is taken
  back once the prompt settles and goes to the next wake-up turn. A failed turn takes back
  every notice queued, as Pi would otherwise send another request for them; when Pi recovers (its
  retry, a compaction), its next good answer steers them in again.
- **Settled loop.** After the task's prompt settles, `createChildRunNotices().settle` waits while a
  run is open: a child's entry, or a deeper descendant alive (the tree's rows, walked from the run).
  Each batch of ends ready starts a wake-up turn (`session.prompt`, every tool), recorded as a
  `child_run_ended` step; so does an alert, below. Then comes the missing-`output` re-prompt, then
  the finalize. A loop that delivered its `output` or failed waits no more.
- **The notice** presents the results as data, not instructions. While runs are still open it says
  how many, and to open and check the files these results name, those it can reach, before ending
  the turn: told only how to wait, a model left the report a result named unread. When none is open,
  it says to finish the task now. The ends of the notices queued before it count as told: Pi
  delivers them first, and what it does not deliver is taken back with this one. A result and an
  `error` are each bounded at `RUN_RESULT_INLINE_MAX_BYTES`.
- **Alerts.** A parent waiting between its turns (`ChildRunPort.next`) is alerted at most once about
  each followed child still running, for the first of two reasons. `silent`: it is
  `running`, holds its run-gate slot, has no run below it alive, and nothing was recorded in its
  transcript for `SILENCE_MS`, counted from when it took that slot, the first time or back after a
  wait. `deadline`: less than a tenth of its own time is left, and it ends before the deadline its
  parent gives any child (`childDeadlineAlertAt`): the parent knows its own.
- **Looking at the children.** They are looked at inside `next` only: at once for a child already
  due, then by one timer, armed for the next moment either reason can be true (a child whose loop
  has not started arms none, `onRunHosted`). A parent is never interrupted by an alert, and one that
  never waits is told of nothing but ends. A look that needs an alert ends the wait; the parent takes
  its slot back, then looks again, so what it is told is true as it is told. A look that cannot be
  read is logged and taken again after 15 s (`LOOK_RETRY_MS`): it is never an end, and never holds
  back one. An alert needs a slot to be told: when silent children hold every slot of the gate, the
  parent hears of them only once a slot is free.
- **Telling an alert.** It is told in a wake-up turn, with the ends ready by then, and recorded as a
  `child_run_alert` step (level `warn`: `message`, `reason`, `run`). It closes nothing: the child
  stays open and its end is told as any other. None is told of a child whose end is known or whose
  cancel is under way. A child a waiting `start_run` call will return is not alerted about: the
  parent is inside that call.
- **`output`** is refused while a run is open, naming them (`openRunsRefusal`), and so is a call to a
  client tool, which would end the run too. Such a refusal of `output` does
  not count toward the tool's refusal limit; as many of them in a row, with no other call succeeding
  and no end or alert told in between, fail the run.
- **Time.** The wait counts against the run's own timeout, which ends it at once as `timeout`. The
  heartbeat pump keeps beating, so the watchdog's stall predicate does not fire on a waiting parent.
  A deadline warning is steered into any streaming turn, a wake-up turn included; past the first
  one's mark, each wake-up notice states the time left.
- **Final answer.** Without `output`, a run's answer is the last text after the last
  `child_run_ended` or `child_run_alert` step (`readFinalMessage`): what it said before waiting is
  not one.

## Run gate seat

A waiting parent gives its run-gate slot back (`RunSeat.whileWaiting`,
`services/run-loop/run-gate.ts`): inside a waiting `start_run` call, and settled between turns until
an end or an alert is ready, or nothing is left to wait for. When the last of its concurrent waits ends it takes
a slot back through `RunGate.reacquire`, a priority acquire of the same gate
(the `priority` of `ConcurrencyGate.acquire`), queued ahead of every run not yet started, before its next
model request. The loops reading a model stream never exceed `RUN_LOOP_MAX_CONCURRENCY`, and a gate
full of waiting parents still starts their children. Each wait is given an abort signal: once it
aborts, the wait ends without a slot, however full the gate is.

A gate closed for the shutdown drain still serves a waiting parent, so one whose last child ended
during the drain finishes; it starts no queued run. Once the platform stop sealed the gate, it
serves nobody.

The other admission limits refuse rather than queue, so none can hold a parent on its own tree:
the organization's run cap and rate limits (`run-preflight-gates.ts`, `enforceOrgConcurrencyCap`)
and the billing `beforeUsage` hook refuse the child's launch, which reaches the model as the
`start_run` tool's error; so do the tree's own cap and launch rate.
