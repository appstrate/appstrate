# The personal assistant

A person's assistant is an ordinary agent package of their personal space, named by
`spaces.assistant_package_id`. What sets it apart is who may change it, who may launch it, and whose
memory it keeps. The code is `apps/api/src/services/assistant/`.

## When it exists

- `openAssistant` (`assistant.ts`) creates it on the person's first message (`ensureAssistant`), or
  when they first open **My assistant** (`POST /api/orgs/{orgId}/assistant`, which finds it the next
  times). The platform creates it: the person needs the right to write in the chat, not the one to
  write agents.
- A read creates nothing: `GET` on the same path is a 404 while the person has none, so opening the
  chat after a deletion brings none back.
- Two creations at once make one assistant: each holds the person's `spaces` row. Someone who left
  the organization, also between the two reads, gets none.
- Its id is random (`@<org>/assistant-<8 hex>`), since others read it in a run's record.
- It is the assistant until it is deleted, which clears the pointer (`ON DELETE SET NULL`). The next
  message, or **My assistant**, creates a new one, empty. Once its owner left, it goes with its space:
  [When its owner leaves](#when-its-owner-leaves).
- A new one selects every tool of `@appstrate/platform` and no other integration.
- **It has one list of integrations**, the draft's, for its messages, its launches and its schedules,
  with the same accounts. A message opens it as [CHAT.md](CHAT.md#the-tools-a-message-holds) says. A
  schedule is given none of the tools that act in Appstrate
  ([RUN_TREES.md](RUN_TREES.md#a-run-that-acts-in-appstrate)): `notify` is how it reaches its owner.
- It has no published version: every run takes its draft, for its owner, whatever the door and
  whatever their right to write agents. Naming a version is `409 assistant_has_no_version`.
- `runs.of_assistant` is stamped when the run is created and never recomputed: the assistant can be
  deleted, its runs stay private.

## Who may change it

The assistant reads what other people and other agents wrote. If one of its messages, a run it
launched or a credential acting for the person could rewrite its instructions, tools, skills,
schedules or memory, a page it read could settle there for good. So one rule, `assertAssistantWrite`
(`lock.ts`), stands before every write naming it:

| Writer                                                                                          | Answer                         |
| ----------------------------------------------------------------------------------------------- | ------------------------------ |
| Its owner, at the dashboard, outside a role preview                                             | the ordinary rules             |
| Its owner through anything else: the chat, a run, the CLI, an MCP client, `invoke_operation`, … | `403 assistant_dashboard_only` |
| Anyone else, an owner of the organization included                                              | `404`, as for no such package  |

A shared service takes the writer as an argument (`AgentWriter`): `agentWriter(c)` for a request,
`PLATFORM_WRITER` for the platform's own upkeep. The rule is never put in a tool or in a route alone
when a service is shared.

What would put the assistant in other hands is `409 assistant_not_shareable` even for its owner, who
is told to duplicate it: another owner, a share, an offer, a second space, a published version, an
import over it. The copy is an ordinary agent, without the memory.

`GET /api/library` and `GET /api/agents` list it to its owner with `is_assistant`. The web app leaves it
out of the catalogue and its counts (`catalogueRows`, `apps/web/src/hooks/use-library.ts`), of the
Studio's agents and of the dashboard (`listedAgents`, `apps/web/src/hooks/use-packages.ts`). It stays in
what names an agent or picks one for work: runs, filters, a schedule's agent. **My assistant**, its page,
is in [DESIGN_SYSTEM.md](../../apps/web/DESIGN_SYSTEM.md).

`POST …/fork` accepts the caller's own assistant, the only package of the organization it does
(`services/package-fork.ts`). It reads the draft under the draft lock, then follows the ordinary fork:
the write right in the destination, the name, a first version, no Appstrate tool selected, the
provenance. `name` is required, the assistant's own slug being random, and becomes the copy's
`display_name`. Memory, conversations, schedules and model settings stay behind.

### Every write, and where it is judged

A new write that names an agent goes in this table and in the table of
`apps/api/test/integration/routes/assistant-lock.test.ts`. That test reads the catalog of operations
and fails on one that names an agent and is in neither its table nor its list of reasoned exceptions;
it then sends each write with each kind of credential.

| Write                                                                        | Judged in                                                                             |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Definition: draft and its files, restore, deletion of a version or of it all | `assertPackageMutationAccess` → `assertHomeAuthority` (`lib/package-access.ts`)       |
| Publishing a version                                                         | the same, then `assertNotAssistant` (`routes/packages.ts`)                            |
| Import of an archive, from GitHub, of a bundle, through the MCP tool         | the same, then `assertNotAssistant` (`handleImport`; `authorizeBundlePackages`)       |
| Home move                                                                    | the lock, then `assertNotAssistant` (`routes/packages.ts`)                            |
| Access, share, offer                                                         | the lock, then `assertNotAssistant` (`lib/package-access.ts`)                         |
| Activation, deactivation, removal, placement settings                        | `gateSpacePackageWrite` (`routes/spaces.ts`)                                          |
| Model, generation, run size, memory switch, input defaults in the space      | `updateSpacePackage` (`services/space-packages.ts`)                                   |
| Settings of the organization's level, and their reset                        | `services/org-package-settings.ts`                                                    |
| Pins of a member, of a space                                                 | `services/integration-pins-service.ts`                                                |
| Pins of the organization, and their reset                                    | `services/org-integration-pins-service.ts`                                            |
| Schedules: creation, change, deletion                                        | `insertSchedule`, `writeSchedulePatch`, `deleteScheduleRow` (`services/scheduler.ts`) |
| Memory: deletion of a note, a slot, a scope                                  | `services/state/package-persistence.ts`                                               |
| Memory: correction, clearing                                                 | `services/assistant/memories.ts`                                                      |
| Deletion of its runs                                                         | `routes/runs.ts`                                                                      |
| Text of a skill it declares: draft, version, restore, deletion, home, import | `assertAssistantSkillWrite`, from `assertHomeAuthority`                               |

`routes/schedules.ts` asks the lock of a creation and a change too, before it reads the body: whoever may
not schedule the assistant is told so, whatever they sent.

A skill is locked for the assistant's owner only, and its text only: rewriting it rewrites the
instructions. From the moment the assistant declares it, their API keys, CLI and MCP clients no longer
write it (`403 assistant_dashboard_only`), for every agent that uses it; sharing it stays open to them.
A colleague's write follows the space the skill lives in, as for any agent that uses it, and **My
assistant** names that space.

Outside the rule, on purpose:

- **Its own memory tools** (`note`, `edit_note`, `pin`): each call is in the conversation, and the
  person reads, corrects and deletes what they wrote.
- **Launching it**, below, and **reading or duplicating it**, which only its owner can: a fork
  writes a new agent and reads this one, so an MCP client of its owner may ask for it, and so may a
  message, which reaches one space at a time and leaves the copy in the personal one.
- **What it shares with every agent of the space**: the definition of an integration, the space's
  default connections, the organization's default model. They follow their own rights.
- **A webhook** naming it: a filter on the runs it reports.
- **Conversion of a personal space**, possible only once its owner left; it erases the assistant.

## Who may launch it

`assertAssistantLaunch` (`launch.ts`): its owner alone, and neither a run nor a conversation
(`409 assistant_not_launchable_here`): what a page or another agent wrote would then question the
person's memory and bring the answer back. `search` and `start_run` do not offer it to them. A schedule
acts for the owner or is refused. All of it is judged before what is asked: a refused caller is told the
same thing whatever their message, parameters or files (`assistant-launch-rules.test.ts`).

- **A run or a conversation is known** by its own bearer, or by the origin
  its request carries (`dispatchOrigin`) when it comes back through an integration that points at
  this instance's MCP endpoint, holding its person's own token (`requestLaunchedFrom`).
- **Switched off in its space**, it still answers in the chat: a message does not ask for the
  placement's switch. Launches and schedules are refused, as for any agent.
- **No remote runner executes it** (`assertNoRemoteAssistant`), its owner's `appstrate run` included,
  with the same 409: it would write the person's memory with nothing on their screen.
- **It declares a message, required, with attachments, and no parameter** (`createAssistant`). Nothing
  is written for it outside the chat: a launch, a schedule or a client of the Responses API
  (`RESPONSES_API.md`) gives it a `message` as to any agent that takes one, each file read under its
  owner's own rights, and it answers with the instructions, the memory and the integrations of its own
  list. It is talked to in the chat: a run with `of_assistant` takes no message on its page
  (`can_message`). Such a run can ask with `ask_user` too, and ends on its question.

## Memory

- It is the owner's alone: rows of the actor scope. Its tools offer neither `shared` nor the
  `checkpoint` slot, and refuse them.
- `space_packages.memory_enabled = false` holds for any agent, though only **My assistant** sets it:
  the run is built without the memory tools and with nothing in view, a tool called by a run already
  going is refused, and the rows stay (`services/agent-memory.ts`).
- A full memory refuses a note and says how to make room. Nothing is evicted. The list of memories says
  it too (`full`).

## Proposals

`propose_settings`, served only to an assistant's hosted run, stores a change that the person applies
by a click. Any other agent that selects it (a copy of an assistant) goes without it, its run not
degraded (`runGoesWithout`, `services/run-tools-mcp.ts`). An assistant's run that answers no message
(`RunToolsRun.messageSessionId` unset) stores nothing and is told that the person does it on
**My assistant**.

- The kinds are a closed list (`change-requests.ts`): instructions, skill, model, memory switch,
  integration, schedule. The strict schema refuses a field the card cannot show.
- **A card asks for the rights of what it changes** (`requiredPermissions`), beside the one to write in
  the chat: `agents:run` for an integration, with `integrations:connect` when the card names its
  account, and `schedules:write` or `schedules:delete` for a schedule. The assistant's own page writes
  the agent's draft, so it asks for `agents:write`.
- **An integration need not be on yet.** The card may name any integration the person could switch on
  in their personal space (`services/addable-integrations.ts`). It pins the published version, says it
  will switch the integration on (`switches_on`), and never makes it `required`. One whose tools are
  known is proposed even with no account to serve it: the person connects one before or after. One no
  tool of which is known is refused with the reason (`whyNoTool`): an account to connect or to
  reconnect, tools waiting for approval or not declared. A remote server never listed is listed for
  the proposal, through the account it would use. `@appstrate/platform` itself is changed on the page
  alone.
- **A choice of account is settled by the proposal.** It is refused, with the accounts to name one of
  in `connection_id`, when several could serve the integration and none is chosen, or when the one
  chosen gives none of the tools named. An account that no longer signs in counts, as it does at
  launch: it is listed with `needs_reconnection`, and reconnected by its id rather than replaced. One
  that nothing identifies (an API key, as a rule) cannot be: another is connected, and the card names
  it. Where an admin pin or an enforced default closes the space's set, naming another account is
  refused.
- `planChanges` (`changes.ts`) turns the request into what the ordinary services would write **and**
  into the card, from the same stored facts. The model's own words appear once, as its `reason`.
- A schedule's card also describes the run it makes: its model, which the organization must serve, its
  integrations with their accounts and tools, and which tools can write. An integration added is read
  only unless the change says `access: "write"`. One already on the list keeps its `api_access` when
  the change says nothing of it. A writing tool it did not hold yet is refused without `"write"`.
- **Accept** (`acceptProposal`) plans the stored request again as the person stands at the click, asking
  each right again, and compares the card with the one stored. The same card is written by the ordinary
  services in one transaction, behind a lock on the proposal's row, what it switches on included; any
  difference makes the whole card `out_of_date` and writes nothing, except an integration switched on
  meanwhile. When something moves between the plan and its write, another card applied at the same
  moment for one, it is planned and compared again, three times at most. A missing right answers 403
  and leaves the card open.
- **Any answer opens the conversation's next message**, a refusal and an `out_of_date` card included
  ([CHAT.md](CHAT.md#a-message-the-platform-opens)).
- A proposal names the message that made it and nothing else: whose it is, its conversation and its
  assistant are that run's. Once the assistant is deleted, it is out of date. Accepting it while the
  conversation is on another path is refused (`chat_head_moved`), and it is open again on return
  ([Paths](CHAT.md#paths)).
- A decided proposal gives its first answer to any later click, whichever it is.
- `describeProposalAnswers` gives the next message what was decided on its path since the last one:
  ids, kinds and outcome, never the text of a card.

## When its owner leaves

Four events: the **departure** (leaving or being removed, `exitOrg`), the **return** within 30 days
(`ensurePersonalSpace`), the **conversion** of the space to a team space
(`convertPersonalSpaceToTeam`), and its **emptying**, by an administrator (`sweep-now`) or by the hourly
sweep once the 30 days are over (`emptyAndDeletePersonalSpace`). `eraseAssistant` (`erase.ts`) does the
last two. It finds a person's data by facts on the rows, never by the id of the current assistant: they
may have had several.

"Kept" after a departure means readable by nobody: a conversation, a message and a run of an assistant
are their author's alone, and the author is no longer a member.

| What                                                                                                     | Found by                                                                                 | Departure                                                         | Return                               | Conversion                                                  | Emptying                                                    |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------- | ----------------------------------------------------------- |
| Conversations, with agents too, in whatever space, with their transcript and touched spaces              | `chat_sessions`: `org_id`, `user_id`                                                     | kept, none resumes                                                | found again                          | erased                                                      | erased                                                      |
| Messages, with their transcript and proposals                                                            | `runs.message_session_id` names one of those conversations                               | the one in progress is cancelled                                  | found again                          | erased                                                      | erased                                                      |
| Runs of their assistant that are no message (scheduled, launched by hand), an earlier assistant's too    | `runs.of_assistant`, `user_id`                                                           | those in progress are cancelled                                   | found again                          | erased                                                      | erased                                                      |
| Every inline run of the personal space, whatever launched it, with its transcript and its shadow package | `@inline/` agent, `space_id`                                                             | those in progress are cancelled                                   | found again                          | erased: it may quote a conversation, even one deleted since | erased                                                      |
| Runs of other agents launched from the above                                                             | `origin_chat_session_id` or `origin_run_id`, any other agent or space                    | those a conversation launched and still in progress are cancelled | found again                          | kept, without the link                                      | kept, without the link; those of the space go with it       |
| Files of an erased conversation or run, and those of one deleted before that only erased runs still read | `files.chat_session_id`, `files.run_id`; `file_links.consumer_run_id` when both are null | kept                                                              | found again                          | erased, stored bytes included                               | erased, stored bytes included                               |
| The same, read as input by a run that is kept in the file's own space                                    | `file_links.consumer_run_id`                                                             | kept                                                              | found again                          | kept with that run                                          | kept with that run                                          |
| Workspace of an erased run                                                                               | the run's id                                                                             | kept                                                              | kept                                 | erased                                                      | erased                                                      |
| The assistant: draft, versions and their archives, placement, settings, pins                             | `spaces.assistant_package_id`                                                            | kept                                                              | found again                          | erased                                                      | erased, even placed elsewhere                               |
| Its memory                                                                                               | `package_persistence.package_id`                                                         | kept                                                              | found again                          | erased                                                      | erased                                                      |
| Its schedules                                                                                            | `schedules.package_id`                                                                   | switched off                                                      | found again, switched off            | erased                                                      | erased                                                      |
| The rest of the personal space                                                                           | `home_space_id`, `space_id`                                                              | kept                                                              | found again                          | kept, the team's                                            | moved to the default space when used elsewhere, else erased |
| Personal model connections                                                                               | `model_provider_credentials.owner_user_id`                                               | erased                                                            | gone: the next model in order serves | —                                                           | —                                                           |
| Spend, billing records, journal of integration calls, audit                                              | `llm_usage`, `ee_*`, `connection_calls`, `audit_events`                                  | kept                                                              | kept                                 | kept                                                        | kept; what an erased row was named by is null               |

Stored bytes go through the outbox (`storage_deletion_jobs`), written in the transaction that deletes
the rows.

**Interrupted half way.** Conversion and emptying are one transaction: they happen or not, and the
sweep tries again every hour. The departure commits first, then cancels; what a crash leaves running,
the hourly job cancels (`cancelRunsOfDeparted`).

**Two at once.** Conversion and emptying take every lock of the order below before they erase anything:

- **With an agent being launched**, the admission decides: launched before, it is seen in progress and
  the act answers `409 space_has_active_runs`; after, it finds its space changed or its conversation gone.
- **With a message starting**, the assistant's package decides, which the message key-shares first:
  before, the same 409; after, there is no conversation left.
- **With a return**, or one with the other, the space's row decides: the space is found again whole, or
  the act went first and the person starts from an empty one. The sweep asks again under that lock
  whether the 30 days are over.

## Lock order

One order for every transaction that writes the messages of a conversation, or deletes what they
reference. A writer skips the steps it does not need and takes none out of order.

1. The organization's admission of runs (`lockRunAdmission`).
2. `packages` rows.
3. The organization's row, "no key update" (`lockOrganizationRow`). Its deletion alone locks it "for
   update", since that mode also stops the foreign key of every row being inserted for the
   organization, and with it a transaction that already holds a message.
4. `runs` rows of the messages, in id order.
5. `chat_sessions` rows, in id order; the agent conversations deleted together, in any order: whoever
   else locks several holds 1. One that a launch opens is inserted after its run, with files already
   held: no other writer can hold it yet.
6. `runs` rows that are no message, in id order: those a conversation launched, or the one that asked
   and that a run answers.
7. The rest: the transcript's advisory lock, files, proposals, the space's row, and the notice of the
   run that asked, which whoever settles or ends a run takes last.

| Writer                                                              | Takes                                                                                                                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claiming a message (`claimMessage`)                                 | 3 then 2, both "for key share", as its insert does; 4 (the last message, and the one another version goes on from), 5, 6 "no key update" (the run that asked, when the message goes on from one), its notice |
| Showing another version (`showVersion`)                             | 4 "for key share" (the last message and the one shown), 5, 6 (the runs it tells of), the advisory lock                                                                                                       |
| Storing an entry, ending a message                                  | 4, 5, 6 (the runs whose end the entry tells), the advisory lock                                                                                                                                              |
| Telling the end of runs with no message (`postOwedNotices`)         | 5, 6, the advisory lock                                                                                                                                                                                      |
| Taking a message back (`releaseMessage`), deleting its conversation | 3, 4, 5, 6, files                                                                                                                                                                                            |
| Converting or emptying a personal space                             | 1, 2, the organization's governance key (conversion), 3, 4 and 5 (`lockConversationsOf`), then the rest                                                                                                      |
| Launching a run (`createRun`)                                       | 1, 2 "for key share", 4 (the message that launches it), 5 (the agent conversation it moves; its launcher's, "for key share"), 6 "no key update" (the run that asked), its notice, files                      |
| Abandoning a question (`abandonRun`)                                | 6 "no key update", its notice                                                                                                                                                                                |
| Deleting an agent's runs (`deletePackageRuns`)                      | 1, 2, 3, 5 (the agent conversations of those runs), 6, files; never a message                                                                                                                                |
| Deleting a space (`deleteSpace`)                                    | 1, 3, the space's placements and row, 5 (its agent conversations, then those with the assistant, detached), files                                                                                            |
| An agent conversation's last message ends, or it is renamed         | 5, alone: the end of the run is committed before (`recordLastMessageEnd`)                                                                                                                                    |
| Storing or deleting a file                                          | 3, files                                                                                                                                                                                                     |
| Storing a proposal (`createProposal`)                               | 3 and 4 (the message that proposes), both "for key share", by its insert                                                                                                                                     |
| Accepting a proposal                                                | 2 "for key share" (the assistant and the integrations it switches on, in id order), the proposal, then what the ordinary services take, the activations last                                                 |

- **Locks may be sent together** (`sendTogether`), to wait for the network once: the transaction's
  connection takes them in the order they are sent, and a read sent after a lock sees what it waited
  for. A write that depends on what was read is sent once that is known.
- **A key share of the organization's row waits for its deletion alone**, which goes on to the
  packages: this is why a claim takes 3 before 2.
- **A claim holds the assistant's package before it writes**: a deletion that came first leaves no row to
  hold, so a message never runs on an assistant that is gone.
- **What changed between 4 and 5 is read again** once 5 is held. A message found then came first: the
  deletion of a conversation starts again, an erasure answers `409 space_has_active_runs`. A claim
  that finds another last message starts again too, since it does not hold that one.
- **A run that asked is held before it is judged** (`settleAskingRun`), by whoever answers or abandons
  it: whoever comes second waits, then finds what the first one did. The mode lets through the key share
  of the run that continues it, which a claim takes at 4 before it knows that the run asked.
- **The runs a conversation launched are locked by a read that sorts them**, before the write: an
  `UPDATE` or a `DELETE` takes its rows in the order of its plan.
- **A run is written once in a transaction that deletes a message**: Postgres checks every foreign key
  of a row its own transaction already wrote, so the runs it launched forget it and its conversation in
  one write (`forgetLaunchers`), not in one cascade each.

The rest of a space's writers (packages, clients, governance, connections) follow the header of
`apps/api/src/services/oauth-clients.ts`, whose order this one fits into.
