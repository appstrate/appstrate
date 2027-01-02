# What is said to an agent, and what it is given

> **The message is how one communicates with an agent. Its inputs are its business contract.** A door
> never puts a person's words in a parameter it chose, and never reads a parameter as a person's words.

A door is any way to launch a run: the web app, the API, the CLI, the chat, a schedule, `start_run`, the
[Responses API](./RESPONSES_API.md).

|                | Message                                                                 | Parameters                                                                            |
| -------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| It is          | What someone says for this run: a text, files, or both                  | The values the agent's work needs, under the names its author gave them               |
| Declared in    | `_meta["dev.appstrate/interaction"].message`: `required`, `attachments` | `input.schema`                                                                        |
| A launch sends | `message: { text, files }`                                              | `input`                                                                               |
| Judged by      | `judgeMessage` (`@appstrate/core/agent-message`)                        | The schema, after the defaults, the stored values and the locks (`resolveParameters`) |
| Without one    | Refused for a new request when `required`; there is no default          | The default or the stored value, else refused when the schema requires it             |
| Recorded in    | `runs.message`, whole, as it was sent                                   | `runs.input`, as resolved                                                             |

- **No name is special.** An author may call a parameter `message` or `history`: it is a parameter like
  any other. No default, stored value or lock applies to a message.
- **A message is not blank**: files alone are one, spaces alone are none. Its text and the history
  reported with it hold at most 256 KiB together (`AGENT_MESSAGE_MAX_BYTES`). Each message of that
  history counts 64 bytes beside its text (`REPORTED_MESSAGE_WEIGHT`), for the tags that quote it in the
  task.
- **An attachment is not a file field.** Both go through the same uploads, rights and limits
  ([FILES.md](./FILES.md)), and neither stands for the other. The files an inline run is given for
  context (`context_files` of its launch) go through them too, and are neither. A file named in
  several places is copied to each, and counts at each in those limits.
- **What an agent declares decides, never what a text looks like** nor how many fields the agent has. An
  agent that takes no message is launched by its parameters, and refuses a message
  (`400 agent_takes_no_message`).
- **A member of the extension that this version does not read** is refused to the write that brings it
  or changes it. Where it already is, it is kept, without effect: an import warns about it, and
  publication, restoration, a fork and a launch say nothing (`findUnknownInteractionMembers`).

## Seven things apart

What reaches a model is one text or several, built by the platform from seven sources. The request, the
record and the code keep them apart, under these names and no protocol's:

| It is                       | On a run                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------- |
| The person's message        | `message`, `message_authored`                                                                                   |
| The parameters              | `input`, `authored_fields`                                                                                      |
| The files given for context | `context_files`, on an inline run alone                                                                         |
| The history of the exchange | `previous_response_id`; `reported_history` for what an application says came before, which it alone vouches for |
| The results of tool calls   | The opening entries of the transcript (`services/run-opening.ts`)                                               |
| The system instructions     | The agent's prompt and what the platform adds to it                                                             |
| The options of execution    | Model, generation, connections, dependency versions                                                             |

How they are written for the model is in [RUN_TREES.md](./RUN_TREES.md#what-its-task-says).

## What a launch must bring

The run it continues says what the launch is, never its caller (`resolveRequest`,
`services/request-resolution.ts`):

| The launch                                                                        | Message                                | Parameters                    |
| --------------------------------------------------------------------------------- | -------------------------------------- | ----------------------------- |
| A new request: it continues no run, or one that waits for nothing                 | Required when the agent says so        | Resolved in full, and judged  |
| An answer: a reply to a question, a message to a run that asked, results of calls | Optional: a text, files, or both       | None: an `input` is refused   |
| A re-run (`rerun_from`) of a new request                                          | The replayed run's, or the one sent    | The same, under today's locks |
| A re-run of an answer                                                             | The replayed run's: another is refused | None: an `input` is refused   |

**A required file field needs a file like any parameter needs its value**: one at least, a list
included, and never an attachment of the message. A launch that continues a run is the exception, a new
request or an answer: the agent is given back the files of the runs before it. `missingRequiredFields`
(`@appstrate/core/input-resolution`) is that judgement for the API, the tools of the chat and the web
app, and for the CLI by `missingFileFields`; each caller says whether the launch continues a run.
Refused with `validation_failed` on `input.<field>`, or with `agent_requires_parameters` when a message
is sent and nobody can give the file.

**The API judges a request by one function, in one order at every door**: the message, then the
parameters, every error of theirs told (`judgeRequest`, `services/request-resolution.ts`). A launch asks
it once its agent is ready. The dry run of an inline run launches nothing, and tells all it finds.

A schedule is judged as the new request of its next run (`resolveScheduledRequest`,
`services/scheduler.ts`): when its message, its input or its version is written, when it is turned back
on, then at each run.

One function judges a message, `judgeMessage`. `messageRefusal` (`services/message-refusal.ts`) words its
verdict for every launch the API judges: a door only tells it when it can send no parameter. The CLI
words it itself for a run it executes (`commands/run/input.ts`). Three doors refuse ahead of it, in words
of their own: `continue_run`, to the model (`chat-messages/run-tools.ts`), a launch that names an agent
conversation (`services/request-run-launch.ts`), and a message to the assistant, judged on its size alone
(`chat-messages/send.ts`).

## Who reads what

| The reader                                                                | Message                | Parameters           |
| ------------------------------------------------------------------------- | ---------------------- | -------------------- |
| May read the agent, or reads an inline run                                | Yes                    | All                  |
| May not, and gave it from the dashboard                                   | Yes                    | The fields they gave |
| May not, and a schedule, an application, another agent or person wrote it | Told that there is one | `input: null`        |

- **Launching is not writing.** `message_authored` is a fact of the message, set by the server: written
  from the dashboard by the person the run acts for, or not. A re-run that sends no message keeps it, for
  the same person only.
- **`context_files` is read with the whole of the parameters**: an inline run's reader reads both.
- **The rule covers all that is drawn from a message**: its text, its files, a title made from it.
- **The history an application reported is read with the agent alone**: who runs again with a message of
  their own reads that message, and is told that something else is withheld.
- **`message_withheld` says that part of what was said to the agent is withheld**, the message or the
  history.
- `readRunMessage` (`services/state/run-messages.ts`) is the one reader of a run's message, and
  `readableInput` (`services/state/runs.ts`) that of its parameters. The rights behind both are in
  [RBAC_PERMISSIONS_SPEC.md, §3.3](./RBAC_PERMISSIONS_SPEC.md#33-space-roles).

A message of the assistant's chat has its original in its transcript's `user` entry, which also holds
what no other door sends. Its run records none, nor files given for context, and the database refuses
both (`runs_chat_message_not_copied`). In the transcript of any other run, the message is quoted inside
the task the platform wrote: that copy is never read to know what was said.

## Three questions, three answers

| Question                                | What answers it                                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Does this agent take messages?          | The manifest of the version (`readAgentMessage`)                                                                        |
| May this person write to this run now?  | The server alone, by `can_message` ([RUN_TREES.md](./RUN_TREES.md#a-conversation-in-the-journal))                       |
| Does this run belong to a conversation? | The chat ([CHAT.md](./CHAT.md#the-list-holds-two-kinds)): never the fact that the run has a message, or continues a run |

A required message changes what an agent needs to run, which an extension cannot tell another platform:
one that ignores it starts the agent without its request. Publishing or downloading such an agent says so.
