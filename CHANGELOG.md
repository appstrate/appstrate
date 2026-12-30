# Changelog

All notable changes to Appstrate will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Agents and runs

- **Everyone has a personal assistant** (#2863): the agent of their personal space that answers them in the chat, created with their first message or on **My assistant**, a page of the Studio's settings that the chat's composer links to. They write its instructions, choose its model, skills and integrations, schedule it, and read, correct or delete what it remembers. It remembers from one conversation to the next, and the memory can be turned off. It changes none of its own settings: it proposes a change on a card, which its owner applies or refuses. A card can add an integration and activate it in their personal space at once, and the assistant then goes on by itself with what it was asked (#2884). When it cannot, a notice in the conversation says so. Only its owner reads or changes it, from the dashboard: neither the assistant itself, nor a run, nor an API key, nor an administrator. It is in neither the catalog, the Studio's list of agents nor the dashboard, and cannot be shared, published or given to another owner. `GET /api/agents` says which one it is (`is_assistant`). A run it makes on a schedule can notify them.
- **BREAKING**: the assistant uses the integrations of its own list and no others (#2884): the same in the chat, in its schedules and when its owner launches it, with the same accounts, tools and `api_call` limits. The chat could call any connected integration. **My assistant** shows the list, with the status of each one's account. An integration that cannot be used is left out of the message, and the assistant says how to get it back; one marked as required stops the message. A conversation limited to a space keeps the list, except an integration this Appstrate instance itself serves. An account shared with a team is used through an agent of that team.
- An agent of a personal space can act in Appstrate as its owner (#2863): the tools of `@appstrate/platform` that search, read and call an operation, for the runs its owner launches from the dashboard, never for a scheduled one. Each call is judged on the rights they have at that moment. It calls a service only with an integration it declares: `search` lists the others its owner could add (#2884).
- A chat message is a run of the person's assistant (#2863), with its own page, cost, transcript and stop. The runs lists, counts, notifications, webhooks and concurrency limits leave messages out; `include_messages` adds one's own to a list.
- A conversation can reply to a finished run of one's assistant, a scheduled one for example (#2863): it opens on what the run did, and goes on from there.
- The assistant can ask the person a question in the chat, with the new tool `ask_user` (#2863): one card of up to four questions, answered by a choice, in one's own words or by a plain message, or skipped. An answer can be changed. When the space they named cannot serve the request, the options are the choices of that card, no longer a list in its message.
- Any agent the platform hosts can ask a question with `ask_user` once it selects the tool by name (#2865), in a run launched by hand, by a schedule, through the API or by another run, where only the assistant could, in the chat. The run ends `input_required`, and the next run that continues it with `previous_response_id` is told that its message answers the question. An agent that also holds Appstrate's tools asks with it what they leave to the user, instead of in its result. A client tool of `POST /api/responses` can no longer be named `ask_user`. `@appstrate/platform` becomes 1.6.0.
- A run that asked a question is answered with `POST /api/runs/{id}/answer` (#2865): `answers`, or `skipped` to have the agent go on without one. It launches the run that continues the first one, under the same version, model, connections and settings, with no input. A `message` may come beside the reply, and the agent reads both (#2964). `POST /api/runs/{id}/cancel` ends the wait instead: the run becomes `cancelled`. A run read by its id carries `question` (what was asked, whom it waits for, whether the caller may answer or abandon it), and every run carries `answered` and `answered_by_run_id`, the run that answered when the caller may read it; the `last_run` of an agent carries `answered` too. `rerun_from` on a run that answered gives the same answer again. See [Answer a run that asked](docs/site/features/continuing-runs.mdx).
- A run that asked a question is answered once, by the one it waits for (#2865): the person or the end-user it was launched for, the run that launched it, or the chat that did. Every launch with `previous_response_id` on such a run follows it, `start_run` and `POST /api/responses` included: `403 run_answer_not_yours` for anyone else, `409 run_already_answered` for whoever comes second, `409 run_not_awaiting_answer` for an answer to a run that waits for none.
- What launches a run with `start_run` answers its question with the same tool (#2865): `kind: "answer"`, the run in `previous_response_id`, and `answer`, the reply or a plain text when there is one question. It works from the chat, an MCP client and an agent for a child run, inline or not, from a later run of the same conversation too. The result of a run that asks carries `question.how_to_answer`. See [A child that asks a question](docs/site/features/child-runs.mdx).
- `POST /api/responses` hands a question of the agent over as a `function_call` named `ask_user` (#2865), answered by its `function_call_output` or by a message. See [Questions of the agent](docs/site/api/responses-api.mdx).
- In the chat, the question of an agent the assistant launched to answer the person is a card under the agent's line (#2865). The reply given on it reaches the agent as the person gave it, and can be changed until the agent goes on with it. A question put to the assistant comes back to it instead: it answers with the `answer` of `continue_run`, or asks the person first. See [When an agent asks you](docs/site/using-appstrate/chat-agents.mdx#when-an-agent-asks-you).
- `appstrate run` prints the address of the run's page when the run ends on a question (#2865).
- Whoever a run waits for is notified (#2865), a member or an end-user: a notification of the new type `run_input_required`, with the first question, which stays unread until the run is answered, skipped, continued or abandoned. `PUT /api/notifications/{id}/read` and `PUT /api/notifications/read-all` leave it unread while the run waits. Every run list and its summary take `awaiting_answer=me`: the runs that wait for the caller.
- A chat message can be edited or tried again (#2863). Each version is kept with what followed it, and the arrows under the message show another one. What was done since stays done, and the chat says so.
- One's assistant can be forked (#2863): **Fork** on its page, or `POST /api/packages/{scope}/{name}/fork` with a `name`, gives an ordinary agent of the space one chooses, to share or to publish. The copy takes what the assistant holds now, and neither its memory, its conversations, its schedules nor its model.
- The images and PDFs given as input to a run the platform hosts go to its model as such, as in the chat (#2863): an agent reads a scan without a tool and without a sandbox. They stay in its list of files.
- An agent corrects or deletes its own notes and pinned slots with the new tool `edit_note` of `@appstrate/platform` (#2863). A `note` past the limit of 100 is a tool error that says how to make room.
- The descriptions of `note` and `pin` say whose memory a scheduled run has: the one of the person it runs for, as when they launch the agent themselves (#2863).
- New built-in integration, [SQL](https://docs.appstrate.com/integrations/catalog/sql) (`@appstrate/sql`): an agent reads a PostgreSQL database. It does not write. The connection is always encrypted and the server's certificate verified, and administration accounts are refused.
- A connection is refused when it is created if one of its fields gives an `authorized_uris` entry a private, loopback or link-local host, which no call could reach: a WordPress or WooCommerce URL, a webhook, an SSH host. Only `@appstrate/ssh` checked it. The error names the field (`credentials.host`) and has the code `egress_blocked`.
- `@appstrate/ssh` 1.1.3: when the run's proxy closes the connection without an answer, a command fails with an error that says so.
- A run the platform hosts launches child runs with the new `start_run` tool of `@appstrate/platform` 1.1.0, and cancels them with `cancel_run` (#2742). Both are selected per agent like any tool of the integration, outside its default selection, and blockable per space; they are never served over a remote run's MCP endpoint. A child runs as its parent's actor (with the rights of the API key its parent was launched with, if any), in its parent's space, paid by its parent's payer, and ends at least 10 seconds before its parent's deadline. An inline child holds only what its parent holds (integrations at the same versions, tools, skills, connections, model and run size) and needs `agents:run` alone: one whose manifest names no dependency holds all of it but `start_run` and `cancel_run`, one that names any holds those only, and neither is given an `output` schema it does not declare. A tree holds at most 10 living descendants of its root, and its launches are limited per minute at the inline-run rate (`run_tree_rate_limited`). A run records its tree's root as `root_run_id` beside its parent, `origin_run_id`; a run launched through the MCP server keeps an origin and no root.
- A run is told of each child run it launched with `wait: false` when that child ends (#2742), in a message carrying what `start_run` returns for an ended run: its status, its result or error, and the files it published. While the parent works the message is delivered at its next turn boundary; once it has settled, the child's end wakes it with a new turn, ends close together arriving in one message. Each message says how many of the run's descendants are still running, and is recorded in the run's transcript as a `child_run_ended` step. A run is not told of a child it cancelled itself: `cancel_run` returned that end.
- A run can continue a finished run of the same agent (#2808): `POST /api/agents/{scope}/{name}/run` takes `previous_response_id`, the id of that run, beside `input`. The new run starts from the whole conversation, the tool calls and what they returned included, where a run knew nothing of the runs before it. It has its own status, timeout, usage and cost; a run that failed, timed out or was cancelled can be continued, and one run several times. The field cannot go with `rerun_from`, whose replay of a continued run continues the same run again. A run that cannot be continued is refused before anything is created: `409 previous_run_agent_mismatch`, `previous_run_not_finished`, `previous_run_version_mismatch` (the message names the `version` to ask for) or `previous_run_context_unavailable`, and `404` for one the caller may not read. An inline run continues an inline run the same way: `POST /api/runs/inline` and `/validate` take the field beside the `manifest` and `prompt` of the new run, whose prompt is what is asked this time. A remote run neither continues a run nor is continued.
- A run that continues another is given back the files of every earlier turn, those a turn was given as input and those its run published, without passing them again (#2808). Each is checked against whoever launches the new run. One they may not read, that was deleted, or that would exceed the limits of a run is left out: the launch succeeds, and the new message names the files given back and those left out. A file sent inline (`data:`) is not kept, so it does not come back: upload it. What a child run published is not given back.
- `start_run` takes `previous_response_id` too, for both kinds of run, on the MCP server, in the chat and in `@appstrate/platform` (#2808): asked to correct what an agent just did, the assistant or the parent run continues that agent's run instead of launching one that starts from nothing.
- A hosted run launched directly or by a schedule, whose agent declares no `output`, answers with its last message, as one launched by a run, a conversation or an application does. Its prompt said that plain text never reached the user, so an agent asked only to answer published its answer as a file and ended on "it is in the file". A file the task asks for is still published. The run's **Results** tab shows that message under **Answer**; it said that the run had produced nothing.
- `start_run` refuses `prompt` and `manifest` for `kind: "agent"`, with `invalid_argument` and the field to use instead. They were dropped without a word, and the agent ran without the message it was meant to receive.
- The descriptions of `createAgent` and `updateAgent` say how an agent holds a conversation: it takes a message, declares no `output`, one run per message with `previous_response_id`. The chat, asked for a conversational agent, often declared an `output` that carried the reply and a progress state.
- An agent can ask whom its run serves and where it comes from, with the new `run_context` tool of `@appstrate/platform` 1.2.0 (#2860): the run and its address, what launched it, the person it acts for (name, email, a member's language and organization role, an end-user's `externalId`), the organization, the space, the chat conversation and its address, the exchange its run belongs to (`exchange_id`) and the schedule. It is selected per agent and is never a default tool, so no agent receives personal data without its author choosing it. A child run gets the person, the chat conversation and the schedule of its tree. It names nobody when an API key launched the run without an end-user, when another run launched it through the organization's Appstrate MCP server, or when the account or end-user, or the run or conversation that launched it, was deleted since. An end-user's `metadata` is never returned. See [Run context](docs/site/features/tools.mdx#run-context).
- A run carries `previous_response_id`, `exchange_id` (the run that opened the conversation, `null` on that run) and `previous_run` (that run's agent and number, `null` for a caller who may not read it), and the run lists filter on `previous_response_id` (#2808, #2960). A run's page and its execution tree lead to the conversation a run is a message of, and the chat's **Agents** tab names the run a run continues.
- A run read by its id, or returned by its cancellation, says `can_message` (#2892): whether the caller may go on with its exchange by a message, at the version that ran, the parameters the agent requires being given with it. It does not say when, and turns false once a question is answered if the agent can be sent no new request. The message box of the **Journal** follows it, and is no longer shown where the launch could only be refused: the agent takes no message, is switched off in the space or no longer placed there, its version was deleted, the run used a draft the reader may not run, the space locks a required field with no value, or the conversation can no longer be read whole (the run failed before it started, or an earlier run was deleted).
- A saved agent answers an official OpenAI client (#2808): `POST /api/responses`, `GET /api/responses/{id}` and `POST /api/responses/{id}/cancel` speak the OpenAI Responses API, streamed or not, with an API key as the client's key and `@scope/name` as its model. A response is a run. An agent that takes a message is given the user's words as they are, and the earlier messages a client sends as the history the application reports. One that takes none is sent its parameters, as a JSON object. A request parameter the API does not support is refused by name (`400 unsupported_parameter`). Closing the connection cancels the run, unless the request says `background: true`. An answer that follows a run ends once its caller may no longer read that run, and counts with the realtime streams toward the 64 one user or API key may hold (`429 too_many_streams`). See [Responses API](docs/site/api/responses-api.mdx).
- An application that calls an agent through the Responses API can give it tools of its own (#2839): `tools` of type `function` on `POST /api/responses`, at most 128 and 512 KiB, beside the tools the agent has. The application executes them: a call whose arguments match the tool's schema ends the run and comes back as a `function_call` item, and the next request sends its result as a `function_call_output`, with `previous_response_id` and a message if there is one; without that id, it is refused (`400 invalid_request`). Every call must be answered in that request, and each answer is a new run. See [Your own tools](docs/site/api/responses-api.mdx).
- A run carries `client_tools`, the tools of the application that launched it (#2839). `rerun_from` refuses a run that has them, or that was launched on their results, with `409 run_has_client_tools`, and the web app disables its **Re-run** button. A run's page shows them as external tools: the call with its arguments and whether its result came back, the result among what the next run was given, each linked to the other's run.
- An agent can take a message (#2850, #2865, #2964): what someone says to it for one run, a text, files, or both, apart from its parameters (`input`). Its manifest declares it, `_meta["dev.appstrate/interaction"].message`: `{}` for an optional text, `required` to refuse a request that brings none, `attachments` to take files. An agent that declares none is launched as before. Every read of an agent says it as `message`, `null` when it takes none; `GET /api/me/context` (MCP `get_me`) reads it, and `takes_input`, from the version a launch without `version` runs. A value it cannot have is refused wherever the manifest is written. A member the platform does not know is refused to the write that brings it; an import keeps it, without effect, and warns. See [Message](docs/site/features/agents.mdx#message).
- `POST /api/agents/{scope}/{name}/run`, an inline run, its dry run, a remote run and `start_run` take `message`, `{ text, files }`, beside `input` (#2964). No default, stored value or lock applies to it, and an input field called `message` is a parameter like any other. The model reads it word for word, in a section of its own. Its files follow the rules of the file fields, and never fill one. It is refused with `400` and the code `agent_takes_no_message`, `agent_takes_no_attachment`, `message_required`, `message_too_large` (256 KiB of text, the history reported with it included) or `agent_requires_parameters`, when a parameter the agent requires can only be given elsewhere: the space locks it without a value, or the message goes alone, through `POST /api/responses` or the chat.
- A run carries what it was told: `message` (its text, and the address, name, type and size of each file), and `reported_history`, the earlier messages an application sent with it (#2964). They are erased with the manifest and the prompt of an inline run.
- The run a launch continues says what the launch is (#2964). After a run that waits for nothing, it is a new request, judged in full. After one that asked a question, or handed calls over to the application, it is the answer: nothing the agent requires of a request is asked again. `400 answer_required` refuses one that leaves the question open, `400 answer_takes_no_parameters` one that sends an `input`.
- A schedule holds a `message`, `{ text }`, sent word for word to the agent at each run, beside its `input` (#2964). An agent that takes attachments can be scheduled with a text.
- `appstrate run` takes what you say to an agent with `--message`, beside `--input`, and files with `--attach <path>`, once for each, on a platform run (#2964). A run the CLI executes itself refuses `--attach`, and judges the message before it registers anything. A refused launch prints the platform's own reason. `appstrate packages publish` and `push --create` warn when the agent requires a message: another platform could run it without one.
- A run returns `of_assistant`, whether its agent was a personal assistant (#2850).
- The web app writes and shows the message (#2850, #2865, #2964): **Takes a message** in the agent editor, required or not, with attachments or without; a **Conversation** badge on the card, the row and the page of an agent that takes one, and an **Agent type** filter on the **Agents** page. The launch forms, a schedule's included, open on it, above the parameters. Publishing or exporting an agent that requires one warns that another platform could run it without.
- An agent launched from the chat's `/` menu or by an MCP launch prompt runs what **Run** does (#2850): the draft for a caller who can write the agent, else the latest published version, where it was always the published one. An agent with no published version, a beta included, is offered in its home space to who can write it. The chat, and any credential confined to the space it acts in, keeps the published version outside the agent's home.
- Every run list and `GET /api/orgs/{orgId}/runs/summary` take `exchange_id` (#2850, #2960), which keeps the runs of one conversation held with `previous_response_id`: the run that opened it and every run that continues it, among those the caller may read. A list has one row per run, each with its own `cost` and what the runs below it add up to in `sub_runs`; the summary adds up the runs of the conversation, without the runs below them.
- A person takes a run to their chat and goes on with its agent there (#2945): **Discuss in the chat**, on the page of a run they may go on with, a scheduled one included. The conversation is stored with its first message, which names it, and one run can start several. Launching an agent, replying on the page of a run or relaunching it opens none, and what goes on from the last message of a conversation from there moves it. The launch of an agent and the answer to a question take `agent_conversation_id` for it, from the dashboard's own session alone (`403 dashboard_session_required`): an id the page mints opens a conversation, one of the caller's moves when it ends on the run continued, else nothing is launched (`409 chat_head_moved`), and any other answers `404`. A run read by its id says the caller's conversation it is a message of (`agent_conversation_id`).
- `rerun_from` takes a `message`, an `input` or both beside it (#2945, #2964), each used whole in place of the replayed run's own: the new run still continues what that run continued, and is given the history an application reported again. An `input` beside it answered `400`. On a run that answered a question they are refused with `409 run_already_answered`. **Re-run** sends what was changed in its form.
- Someone without `agents:read` reads, of a run they launched from the dashboard, the message they wrote (#2964) and the input fields they gave themselves (#2945), where they read none of it. A field left at its default, or as it was in someone else's run they replayed, is not theirs. Of a message someone else wrote, a schedule or an application included, they are told that there is one (`message_withheld`), and given neither its text, its files nor a name drawn from it.
- The chat's list holds the conversations one has with agents beside those with the assistant (#2945), sorted, paged, searched and filtered by space as one. `GET /api/orgs/{orgId}/chat/sessions` and `GET /api/orgs/{orgId}/chat/sessions/{id}` serve them as `object: "agent_conversation"`, with their agent, their last run (`runId`, `runNumber`), and whether it is in progress (`generating`) or unread (`unread`): a client that reads these routes must tell the two kinds apart by `object`. `PATCH` with `title` and `DELETE` take both kinds; deleting one with an agent leaves its runs. It goes with the runs of the agent, with the space or with the person, and is shown to that person alone, while they may read the runs of its space.
- Renaming a conversation of the chat no longer moves it up the list (#2945): its `updatedAt` follows its activity alone. One with the assistant and one with an agent are renamed in the same dialog.
- A conversation with an agent is read and continued in the chat (#2945), with the thread and the message box of a run's page: it opens at its end, without the number of each run, at an address that a message leaves as it is, and **Trace** opens a run beside it. Its row has the agent's icon, and its **…** menu renames it, opens it in **Runs** or removes it from the chat. **Open in the chat**, on a run's page, and **Open in Runs**, in the chat, lead from one to the other. In a shared space, both say by the box which space's members may read it. The badge of **Chat** still counts the conversations with the assistant alone.
- A person writes to an agent straight from the chat, with no run before and without their assistant in between (#2958): the message box of a new conversation starts with a **To:** line, their assistant by default, that lists the agents they may write to. The first message launches the agent, opens the conversation and names it; nothing is stored before, and a refused message stays in the box. Until then another recipient can be picked, the text and the files kept. The box asks for what the agent requires, a file included. Under **All spaces**, the space is asked for an agent offered in several, and the **To:** line names it. **Discuss in the chat**, in the **Actions** menu of an agent's page, opens such a conversation.
- `POST /api/agents/{scope}/{name}/run` takes `agent_conversation_id` alone, for a first message, and beside `rerun_from` (#2958), where it went with `previous_response_id` only. An id no conversation has opens one, except on a replay (`404`). A conversation of the caller with an agent, in the space, that does not end on the run continued or replayed answers `409 chat_head_moved`. `400 agent_takes_no_message` when the agent takes no message in the space at the version launched. Nothing is launched on a refusal, so the same first message sent twice launches one run.
- Relaunching the last message of a conversation with an agent moves the conversation to the new run, its first message included (#2958): the relaunch of a message that continues no run starts another exchange, and left the conversation behind. From the page of the run, a relaunch or a reply at a version of the agent that takes no message launches the run and leaves the conversation where it is. In the chat, **Re-run** is under the last message when its run ended before the agent started working, where there is no box: it sends the same message again.
- The agents' index (`GET /api/agents`, `GET /api/orgs/{orgId}/agents`) and an agent's detail (`GET /api/packages/agents/{scope}/{name}`) carry `message_space_ids`, for a dashboard session only (#2958): of the spaces in `space_ids`, those where the caller may write the agent a first message. A space is left out when the launch would be refused there for a reason the caller cannot cure; a missing account, model or credit leaves it in.
- Every run has its own line in the web app, a reply included (#2960), on the **Runs** page, the dashboard, an agent's runs tab and a schedule's history: its own status, duration and unread dot, its cost with its sub-runs, and its own page. A run that continues another carries a mark, « Continues run #12 », which opens that run. The side panel of a run gives the **Conversation cost** from two runs on: every run of the thread shown with its sub-runs. The **Journal** of a run is the thread of its conversation (#2859, #2865): it shows the whole exchange and opens at its end, or on that run when others follow it, with what the person said, what the agent did, asked and answered, live, the row under each reply ending with the run's duration, status and number, and « 1 / 2 » stands where several runs continue the same one. A question is answered there, and a box sends the next message to an agent that takes a message. The unread badge of **Runs** counts unread runs: a conversation whose runs follow each other adds one at most, since a reply reads the runs before it.
- A run's page is its **Journal** (#2901, #2903). A panel beside it holds the **Overview**, the **Results** and the **Trace**, in place of the four tabs: it is resized, enlarged over the page or closed, and stays as it was left. On a phone it opens over the page. A tool call or a file opened from the Journal shows there. `#results` and `#trace` still open their tab, and `#journal` names nothing any more. The chat's side panel is docked and enlarged the same way.
- The **Journal** shows more of what a run does (#2901, #2903): a band at its foot counts the sub-runs in progress and lists the first ones, a sub-run's line carries its agent's icon and the files it published, and a package the agent created, a skill it read and a memory it wrote each keep a line in view. There and in the chat, the link of a sub-run or of a created package opens its page without reloading the application.
- The **Trace** of a run is one list at every width (#2922): every line, a reasoning or a text as well as a tool call, opens as a page wherever it is clicked, or beside the list where the panel is wide enough for both, with arrows to the previous and the next one, and the system instructions and the message received read there as the exact text sent to the model. A line of a run the agent launched also unfolds its work, by its arrow alone. A tool call clicked in the Journal opens there, its line marked. The Journal keeps a structured output to one line, which opens the **Results**.
- The chat's side panel has the **Trace** of the whole conversation (#2922), which **Trace** under a reply opens on that reply, and an agent opened there has the tabs of its run's page: **Overview**, **Results** and **Trace**. The **Conversation** tab becomes **Info**.
- The form that launches an agent opens with the focus on the first field it asks for, whatever its type (#2903). **Cmd+Enter** or **Ctrl+Enter** submits it from any field, as in most dialogs that hold a form: Enter alone is a new line in a message.
- In a conversation held with runs, a run that finishes marks the ones it follows read for its recipients, and `PUT /api/runs/{id}/read` reads them with the run (#2850). Their failure notices stay unread, and so does a run of another branch. A child run that finishes changes nothing.
- An agent whose input schema declares no field reads the values its run was given, whatever launched it (#2850). Its prompt listed none.
- What an agent or the chat's assistant wrote is served whole, up to the 512 KiB a message is stored at (#2808): the transcript, its live stream and `final_message` cut it at 64 KiB, so a long answer was shorter once stored than while it was written.
- A run records each tool call's arguments and result as the model wrote and read them, up to 512 KiB for a message, where it cut them at 2 KiB (#2808). `GET /api/runs/{id}/transcript?tool_call_id=` serves one call whole to a caller given the run's prompt and task (`agents:read` in the run's space, or an inline run); the run's transcript and its live stream keep the 2 KiB cut, and so does that call for any other caller. The cut now shortens a result's longest texts, each ending in `…(truncated, N bytes)`, where it replaced the whole result by `{ __truncated: true, … }` (#2839). A run executed by `appstrate run` still sends 2 KiB.
- The messages a run is given while it works (its deadline approaching, a child run's end) stand in its transcript where the model read them, and one the model never received is no longer recorded (#2808).
- `GET /api/runs/{id}/progress` says where a run and the runs launched below it stand (#2775): status, elapsed time, last `log` lines, last activity and the tool being called, for the runs the caller may read. A run reads the same of a child still running at the address of its result, which used to answer with an error, with the time the child has left.
- A run that waits for the children it launched with `wait: false` is alerted, once per child, when one recorded nothing for five minutes or has less than a tenth of its own time left (#2775). A run still working is not interrupted. The message says where the child stands; the run goes on waiting, cancels it, or goes on without it.
- The texts a run and the chat's model read make long work easier to follow (#2775). A run is asked for a `log` line at each step of its work. A run told that a child ended, while others are still running, is asked to open and check the files that result names, those it can reach, before it waits again. The chat asks a lead run to have each child write every finding to a file as soon as it is checked, and name that file in its last message.
- The terminal has `npm` and `npx` beside `node` (#2775): `npm install` adds a package to the workspace, `npx --yes <package>` runs a command-line tool once. On the Firecracker backend it also has `/dev/fd`, `/dev/stdin`, `/dev/stdout` and `/dev/stderr`, without which bash's process substitution (`<(…)`) failed. A script of the workspace can no longer import the Pi SDK's own dependencies, which used to be at `/node_modules`: install what it needs.
- A run does not end while one of its descendants is running (#2742): its loop settles, the run stays `running`, and it ends once none is, after the turn the last end woke. The wait counts against its own timeout, and gives the run's slot back to the queue meanwhile. `output` is refused while a descendant runs, naming them. Any end of a run cancels the descendants still living, recursively; the run watchdog cancels those a stopped process left.
- A child run works in the sandbox of the run that launched it by default (#2742): the same workspace, so large folders pass from one agent to the next without going through the platform, and the same machine. `workspace: "separate"` gives it its own. A child that cannot share is refused with `run_tree_sandbox_mismatch` or `run_tree_no_sandbox_to_share`, naming what differs. A child with no local integration starts no sandbox. Its calls are recorded on its own run, and `outputs/` is published once, at the end of the run that owns the sandbox. A child receives the files its launch names (`input`, and `context_files` for an inline one).
- `GET /api/runs` and `GET /api/orgs/{orgId}/runs` take `origin_run_id`, which lists the runs a run launched (#2742).
- The same two lists take `level` (`root` for the runs inside no other run's tree, `sub` for those inside one) and `root_run_id`, which lists every run of that root's tree, at every depth, without the root (#2774). Without them, the lists are unchanged; an unknown `level` is a `400`.
- The run lists and their summary take `id`, one or several run ids separated by commas, and `runId` on the files lists takes several runs too, at most 100 each. A run the caller may not read matches nothing.
- Every run row, in the lists and in the detail read, gains three fields (#2774). `sub_runs` adds up the runs below it in its tree, at every depth and without itself: `total`, `active`, `failed`, `cost`, `cost_pricing_status` and `tool_call_count`; it is `null` when there is none, and leaves out a run launched through the MCP server. `origin_run` describes the run behind `origin_run_id`, and is `null` when the caller may not read that run in the spaces the request covers. `tool_call_count` is the number of tools the run itself called, kept up while it runs; `null` means not recorded (a run launched before this release), never zero.
- The `run_update` frame of the realtime streams carries `rootRunId`, the root of the tree the run belongs to, or `null` (#2774). Deleting a root sends a frame for each run of its tree, which becomes a root.
- The files (`GET /api/files?context_chat_session_id=`) and the integrations of a conversation cover the whole trees of the runs it launched (#2774): what a child run published, consumed or reached was missing.
- A run that ends without calling `output` still answers what launched it (#2742): `GET /api/runs/{id}` and `GET /api/orgs/{orgId}/runs/{id}` carry `final_message`, the text of its last message, and `start_run` returns it as `result: { message }`. A run launched by a conversation is told that its last message is its result, as a child run is; an agent that only logged its findings came back to the conversation empty.
- A run that launches child runs reads the text files they, and the runs launched below them, published, with `read_resource` at the `appfile://` URI their result lists (#2742). A file that is not text, or over 16 MiB, is refused in words that say which run can open it.
- In the chat, a `start_run` call that returns before its run ends tells the model how to wait for it, and when to launch what depends on its result (#2742).
- A text file a run publishes under an extension of no known type (`.py`, `.go`, `.jsonl`, `Dockerfile`…) is stored as `text/plain`, no longer as `application/octet-stream`: it can be previewed, and read by a model (#2742). A `.sql` file is read as text too, and an upload declared `application/x-sql` is accepted.
- Every run reads its skills' and its integrations' documents by URI with `read_resource`, whether or not it has a sandbox (#2742). A run with a workspace still has its skills at `.pi/skills/`, where their scripts run; the integration documents are no longer copied there.
- A run's prompt says how the run ends: with a turn that calls no tool, after `output` when the agent declares a schema, and that a run waits for the runs it launched by ending its turn (#2742). `read_resource`, given a URI nobody serves, says what it reads and how the run's other files are read.
- `publish_file` publishes a text file from `content` and `name` (UTF-8, at most 1 MiB, the media type from the name), so a run with no sandbox can publish a deliverable (#2742). A run with a workspace may name a workspace `path` instead. The task message states the run's launch instant in UTC.
- A tool result of a local integration over about 8,000 tokens reached the model as a link nothing could read, and so did any result over about 256 tokens once the sandbox had served about 100,000. The platform now sizes and keeps these results as it does those of any other tool, and the model reads them as a file of its workspace or with `read_resource`.
- A resource that a local MCP server links to in a tool result is read with that result (2 MiB for the whole); a resource that was not read is named with the reason.
- The platform matches a local integration's tools on the name its server lists, as it does for a remote one: a name holding a hidden character no longer escapes a block or an approval recorded under it.
- An agent has the skills it declares from the start of every run (#2763): the system prompt holds the whole `SKILL.md` of each. It used to announce them by name and description, and an agent whose own prompt did not name a skill rarely read it. A skill needed only in some cases is marked `on_demand: true` in the manifest's `skills_configuration`: it is then announced and read when needed, as is a skill only another skill depends on. `appstrate run` follows the same rule.
- A launch says when the skills loaded in the system prompt take more than a quarter of the model's context window (#2763): `skills_fill_context` in `warnings`, and a `warning` step of the run's transcript. The run starts and nothing is cut.
- An agent uses the version of a skill it declares when another of its skills depends on an older one (#2763). The prompt, the files served to the run and its workspace could each hold a different one.
- The hosted run's `start_run` tool returns the launch's `warnings`, as the MCP server's does: on the launched child, on the result of a call that waited, and on the notice of a child's end. A parent agent learns which declared integrations its child started without.
- An inline child run whose manifest states no `timeout` has the time its parent has left, instead of 300 seconds. The credits checked before its launch are estimated on that time.
- An inline child run that names an integration without listing its tools gets its parent's tools of it. It got the integration's defaults, and was refused when its parent lacked one of them.
- A tool result too large for the model's context, saved to a file of the workspace, comes with how the text starts, the size of the parts to read it in, and the statement that the rest was not shown. An agent could report on a file it had never opened.
- A tool result is shown to the model as long as its context has room for it, up to about 8,000 tokens a result and 100,000 for the calls of one message, in runs and in the chat (#2799). The 100,000 counted for the whole run or chat turn and were never given back, even once the context was summarized: past them, every result over about 256 tokens was kept aside, and the agent lost turns reading files that were kept aside in turn.
- The sandbox image carries `jq` and the GNU `grep`, `sed`, `findutils`, `diffutils` and `coreutils`, and the system prompt names them with `rg` and `fd`. BusyBox's refuse common options (`grep --include`, `find -printf`, `date -d '2 days ago'`), so a command written for them failed or found nothing.
- A command in the sandbox that stays silent for more than 60 seconds is no longer cut with `Request timed out`: it lasts as long as its own `timeout` or the run allows. `APPSTRATE_MCP_TOOL_TIMEOUT_MS` keeps bounding the calls to the other local integrations, and the agent is told that an abandoned call may still have taken effect.
- A launch refused for an unknown tool lists the tools the integration exposes, and one whose manifest puts an integration's options in `dependencies` says where they go.
- The chat asks the lead run of a fan-out to launch its children by name and prompt alone, to read each report whole and to check at its source every finding it puts forward.
- `start_run`, in the chat, the MCP server and a run, takes `modelId` and `reasoning_level`: the model of the run it launches, and how far it goes. An agent could not choose either. Omitted, nothing changes: a saved agent keeps its settings, an inline run gets the default model and an inline child its parent's. In the chat, **Inline runs on the chat's model** wins over them: a call that names another model or level is refused.
- The chat sizes each run it launches to the request instead of putting a ceiling on all of them: an audit or a complete review runs at the `high` reasoning level and ends once what it must cover is covered.
- A launch refused with `reasoning_level_unsupported` lists the levels the model takes.
- **BREAKING**: an integration that gives a run no tool to call fails to start whatever its source (remote server, platform tools, no server), as a local one did: the run stops when the agent marks it `required`, otherwise its log says so and it continues. An `api_call` counts as a tool, so a local integration that selects only `api_call` now starts. Remove such an integration from the agent, or select a tool. Tools it lost because they are blocked or hidden are another case: the run goes on, degraded, and names them, `required` or not.
- **BREAKING**: a run whose agent marks an integration `required` fails when the launch itself has to leave that integration out: its credential cannot be delivered, its server address does not render or is refused, or another connection bound with it is lost. It went on without the integration, with only a warning in its log. It now ends with the error of a required integration that did not start, before its model is called, whether it was launched by hand, by a schedule or by another run. Fix or replace the connection the error names, or stop marking the integration `required`.
- A blocked `api_upload` selected without its `api_call` no longer gives the agent the `api_call`.
- A tool that an integration's own server lists under the name of one of the integration's `api_call` or `api_upload` tools is never given to a run. It was exposed when the platform did not serve that tool itself: blocked in the space or the organization, or belonging to an auth other than the bound connection's.
- With `tools: "*"`, a run left with no tool of an integration, because they are blocked, not approved or unusable, is marked degraded and names them.
- A text response an `api_call` writes to a file (`responseMode.toFile`) keeps the exact bytes the upstream sent, an encoding other than UTF-8 included. In runs the platform executes, one over the size limit is cut and reported beside the body (`"truncated": true`, or a line under the status), never inside it, and a binary one is refused without `toFile` too.
- A run whose integration receives its OAuth token by environment variable or file starts with a refreshed token when the stored one is about to expire. If the provider has revoked it, the integration is dropped with `no_delivery` and the cause in `detail`.
- A manifest whose JSON Schema names another draft than 2020-12 in `$schema` is refused with a `400` naming the schema (`input.schema`, `output.schema`, an integration's `credentials.schema` or `variables.schema`), wherever a manifest is taken: an inline run, its dry run, a remote run, and the creation, save, publication and import of a package. It answered `500 internal_error`.
- An integration can deliver an API key as a query parameter (#2867): `delivery.http` takes `"in": "query"` on an `api_key` or `custom` auth, for an API that reads its key nowhere else. The platform adds the parameter to each request, in a run, in the chat, over MCP and for a local MCP server, and never sends it outside `authorized_uris`. The key stays out of errors, logs, the call journal and the response headers. A response body that repeats the URL is not rewritten, so prefer a header when the API accepts one. See [Choose where the key goes](docs/site/integrations/custom-integrations.mdx#choose-where-the-key-goes).
- The descriptions of `api_call` say that a `{{field}}` of the credential goes anywhere in the URL, a path segment included, or in the body (#2867). Asked to call an API that takes its key there, a model often guessed a field name or asked the person for the key.
- A manifest refused for its `delivery.http.in` says what to write instead (#2867): a `Cookie` header for `cookie`, an `Authorization` header for `query` on an `oauth2` or `basic` auth. The published schema of the integration manifest offers `header` and `query` only.
- `appstrate run --integrations local` refuses a bundle whose integration declares a `delivery.http.in` its auth type does not accept (#2867), before any call. It sent the credential as a header, whatever the placement.
- **BREAKING**: `appstrate run` on your machine (`--local`, or a bundle path) stops when it cannot use an integration the agent marks `required`, with the error of a run the platform hosts (`Required integration '<id>' failed to start: <why>`) and exit code `1`, before the model is called. It ran without the integration. This covers a server that does not start, and what the CLI never serves: a `local` MCP server, and a remote one that needs a credential, which it skipped without a word. Agents that started this way are now refused, except for `@appstrate/sandbox`, which the CLI serves itself. Run such an agent on the instance (`--remote`), stop marking the integration `required`, or pass `--integrations none` to run without it.
- `appstrate run` on your machine says when it leaves out an integration it never serves and the agent does not mark `required`: a `local` MCP server, or a remote one that takes a connection. It was skipped without a word. The command now warns on stderr, with the reason and what to do, and the agent's prompt lists the integration as unavailable. One whose `api_call` still works stays among the available integrations, whose entry says that its other tools are missing. `--integrations none`, the choice to run without them, prints no such warning, for a remote server whose connection is optional either; the agent is told all the same, of an integration it uses through `api_call` alone too.
- A local MCP server whose API answers with an invalid HTTP status, such as `999`, receives a 502 with the API's headers and body (#2867), instead of a connection failure.

### Upgrade and client changes

- **Breaking (API contract):** a run can end with the status `input_required` (#2865): it asked the person a question and stopped there. It is over, and neither a success nor a failure. A client that lists the terminal statuses must add it, or it waits forever on such a run. The long poll, the streams and `start_run` return on it; the Responses API answers `completed`. The status stays once the question is answered. `POST /api/runs/{runId}/events/finalize` refuses it from a remote runner.
- **Breaking (API contract):** a notification can have the type `run_input_required` (#2865), on the lists and the reads of notifications. A client that reads them must accept the new type.
- Webhooks have a new event, `run.input_required`, with the `questions` the run asks in its `full` payload (#2865). A webhook receives it once you add it to its `events`.
- A conversation carries its own model (#2863): `model_id` and `generation` on the chat sessions, set by `PATCH …/chat/sessions/{id}` or by a message that names a model, `null` for the assistant's. `POST …/chat/sessions` takes `reply_to_run_id`, and a run read by its id says `can_reply`. `DELETE /api/agents/{scope}/{name}/runs` leaves the chat messages the agent answered and counts them in `messages_kept`.
- In a conversation's transcript, `turn_id` is the id of the message's run (`run_…`) (#2863). A tool that writes in the assistant's memory records what it wrote in its response's `memory` (`id`, `key`, `action`), and the `reason` of a `run_notice` names what refused the message that would have told the run's end, absent when nothing did: `integration_unavailable` comes with the `integration` the assistant requires. The message opened on a change of settings the person accepted starts with a `reprompt` step whose `reason` is `proposal_accepted` (`runs_ended` when it also tells a run's end); when none could be opened, a `turn_end` step carries a `proposal_notice` (`proposal_ids`, `reason`, `integration`) (#2884).
- `POST /api/orgs/{orgId}/chat` takes `answer`, `replaces_turn_id` and `head_turn_id`, and `PUT /api/orgs/{orgId}/chat/sessions/{id}/head` shows another version of a message (#2863). The detail of a conversation lists its messages that have several (`versions`). Two refusals are new, `409 chat_head_moved` and `409 chat_question_closed`, and the stream of a conversation's transcript ends on `path_changed` when it goes on from another version: read it again from its start.
- **BREAKING**: the integration call journal names the chat's calls `run-tools` in `auth_method`, not `chat-loopback`, and gives them a `runId`, the message's (#2863).
- **BREAKING**: the chat's routes (`/api/orgs/{orgId}/chat` and below) answer the dashboard's session only: any other credential (an API key, a token of the CLI or of an MCP client) is `403 dashboard_session_required`, and they are out of the MCP catalog (#2863). A message is answered by the person's assistant, with their memory, for them to read. From a program, launch an agent (`POST /api/agents/{scope}/{name}/run`, `start_run`) or use the Responses API.
- `POST /api/orgs/{orgId}/chat` answers a launch's refusals for an integration the assistant requires: `409 missing_integration_connection`, `409 sandbox_backend_missing` or `422 dependency_unresolved`, with `errors[]` on `integrations.<id>` (#2884). A message that launches an agent is `409 agent_launch_not_held` when the assistant does not hold `start_run`.
- A person's assistant is launched by its owner or by its schedule, never by a run or a conversation, nor executed by a remote runner (`POST /api/runs/remote`, `appstrate run`): `409 assistant_not_launchable_here` (#2863).
- **BREAKING**: an inline run launched by a conversation, or by a run through the API (`invoke_operation`, or an integration that calls this instance), holds at most the integrations of what launches it, with their tools, their `api_call` limit and their connections, as an inline child does (#2884). What its manifest leaves out is taken from there. Past that, the launch is refused with `403` `run_tree_integration_not_held`, `run_tree_tool_not_held`, `run_tree_api_access_not_held` or `run_tree_connection_not_held`, and nothing is created. Add the integration to the agent that launches, or to the assistant, or launch a saved agent, which keeps its own. `POST /api/runs/remote` refuses an inline manifest sent by a conversation or a run. An inline run that a person, an API key or an application launches still holds what its manifest declares.
- `GET /api/library` and `GET /api/spaces/{id}/library` rows carry `is_assistant`: `true` on the reader's own assistant, whose `allowed_actions` is empty (#2863).
- When someone leaves an organization, what still runs for them in the chat is cancelled, as are the inline runs in progress in their personal space (#2863). Their conversations, their assistant with its memory, the runs of both, and the inline runs of their personal space are erased with that space: when an administrator empties it or converts it to a team space, or 30 days after they left. Back before that, they find everything again. `POST /api/spaces/{id}/convert-to-team` and `POST /api/spaces/{id}/sweep-now` answer `409 space_has_active_runs` while one of these runs is in progress. What they spent stays in the organization's costs.
- A NUL character or an unpaired surrogate anywhere in a request no longer answers `500 internal_error`: PostgreSQL stores neither. In free text (names, labels, descriptions, messages, a run's input and prompt, and the manifest and content of a package sent as JSON) it is replaced with `U+FFFD`, as it is in what a run gives `start_run`. In any other body field (an id, a model, a URL, a scope, a secret) it is a `400 validation_failed` whose `errors[]` names the field, `invalid_format`; `/api/auth/*` answers its own `400 VALIDATION_ERROR`. A URL holding `%00` is a `400` with the new code `nul_in_url`. An imported package whose manifest or content holds one is a `400`: an archive's bytes are not rewritten.
- A transcript step's `type` takes a new value, `child_run_ended` (`data`: `message`, the text the run was given; `runs`, each ended child's `id`, `packageId`, `name` (its agent's display name) and `status`; `living`, how many of the run's descendants still ran; `steered`, `true` when the run was told while it worked), on `GET /api/runs/{id}/transcript` and the transcript stream (#2742). A client that switches over step types should read an unknown one as a generic step.
- A transcript step's `type` takes a new value, `child_run_alert` (`data`: `message`, the text the run was given; `reason`, `silent` or `deadline`; `run`, the child's `id`, `packageId`, `name` and `status`; `steered`, as above), on the same reads (#2775).
- An assistant message of a transcript carries `time_to_first_token_ms`, on the same reads, for runs and chat turns (#2799): the time from the sending of its model request to the first piece the model streamed. It is absent when it was not observed, and on the messages recorded before. The run page's per-turn table shows it.
- A notification carries `subject`, the package it is about with its current name, icon and color (an agent in none of the reader's spaces keeps the name written in the notification), or `null`, and both lists (`GET /api/notifications`, `GET /api/orgs/{orgId}/notifications`) take `?type=`, one or several types separated by commas (#2814). The `run_failed` payload gains `error`, `model_error`, `failures` and `first_failed_at`, the `integration_tools_review` payload `tools` (at most 20) and `tools_count`; a notification written before has none of them. The `runId` and `createdAt` of an unread `run_failed` move to the agent's latest failure. A tool that compares OpenAPI documents reports the variants of a notification as replaced: they only gain fields.
- **BREAKING**: saving or importing an integration refuses the SSE transport (`source.remote.transport: "sse"`), and an unknown key or a wrong type in `connect._meta["dev.appstrate/connect"]`. An integration already stored with the SSE transport stays readable; a run that requires it is refused with `409 integration_transport_unsupported`, and one that does not starts without it, with a launch warning of the same code. Set `streamable-http` and the server's Streamable HTTP URL.
- The login tool of a connection (`connect.tool`) is never offered to an agent, wherever the manifest names it.
- An integration can refuse a connection that grants more than an agent asks (#2744, migration `0141`, off by default): `refuse_broader_connections`, set per space (`PATCH /api/integrations/{packageId}/settings`, where `block_user_connections` is now optional too: send at least one) or for the organization (`PATCH /api/org-packages/{scope}/{name}/settings`); a space cannot lift the organization's. The organization settings responses gain `refuse_broader_connections`, also under `overrides`. A run bound to such a connection is refused with `409 missing_integration_connection`, item code `excess_scopes` with `extra_scopes`, whether or not the agent marks the integration `required`. Connection readiness candidates and those of `must_choose_connection` gain `extra_scopes`, and a connection whose only excess is an identity scope (`openid`, `email`, …) is no longer `scope_fit: broader`.
- An agent can limit an integration's `api_call` by method and URL (#2744): `integrations_configuration.<id>._meta["dev.appstrate/api"]` with `methods`, `uris` or both, set in the agent editor under **API access**. It only narrows `authorized_uris`, covers `api_upload` and the calls made for a run, and a refused call answers `403 api_access_refused`; a redirect outside the limit is returned unfollowed. Without it, the same calls are allowed, with one change: a remote run whose agent version is deleted while it runs now gets `409 run_definition_gone` on its integration calls.
- A connection's grant can be explained (#2744): the `integration.connection.created` and `.reconnected` audit events carry `scopesRequested`, a token refresh that changes the granted scopes writes `integration.connection.scopes_changed` with before and after, and the confirmation after a connect names scopes the provider added without being asked.
- **BREAKING** (spec readers, generated clients): the OpenAPI spec describes the manifest a package or inline-run route takes, where it declared an open object or pointed outside itself. `AgentManifest` is no longer a reference to `https://schemas.afps.dev/v0/agent.schema.json`: like the new `SkillManifest` and `IntegrationManifest`, it is the JSON Schema generated from the validator the server applies (`author` optional, `schema_version` required), and the spec holds no external `$ref` any more. They type `manifest` on `createAgent`, `updateAgent`, `createSkill`, `updateSkill`, `createIntegrationPackage`, `updateIntegrationPackage`, `runInline`, `validateInlineRun` and the inline source of `createRemoteRun`. The server accepts and refuses the same manifests as before (an inline run still fills a missing `display_name` from `name`); a client generated from the spec now types them. `AgentDetail.manifest`, a read, is an open object like every other manifest a response carries: the spec no longer promises an `author` on it.
- **BREAKING**: `PATCH /api/end-users/{id}` clears `name`, `email` or `externalId` when it is sent as `null`, which was ignored before, and follows RFC 7396 for `metadata`: a `null` value removes the key instead of being stored, and the limit of 50 keys is checked on the merged result (an end-user already above it still takes a patch that adds no key). An absent field or key is still left unchanged.
- An end-user `email` already used in the space is refused with `409 email_taken`, on create and on update, instead of a `500`.
- `DELETE /api/orgs/{orgId}/invitations/{invitationId}` answers `404` when the invitation is not pending (already accepted, cancelled or expired) or does not exist, instead of `204`.
- `GET /api/spaces/{id}/packages` answers `400` to an unknown `?type=`, naming the parameter, instead of a `500`.
- `GET /api/files` and `GET /api/orgs/{orgId}/files` send a `Link` header with `rel="next"` when another page follows, as the other cursor lists do.
- Deleting a package switches off the webhooks limited to it, and they keep its id as their `packageId`. The dialog that deletes an agent says so, and that its schedules are deleted with it. A new `packageId` that the caller cannot see is refused with `404` when a webhook is created or changed. The audit row `webhook.created` names the `packageId`.
- A new webhook secret is standard base64 after its `whsec_` prefix, instead of URL-safe base64, so any Standard Webhooks library reads it. Existing secrets are unchanged and keep signing the same way.
- `appstrate run` tells the agent that it runs directly on the user's machine, with the user's rights and nothing isolating it. A run reported to an instance needs `mcp_url` and `heartbeat_url` in the instance's answer; the CLI no longer derives them when they are missing.
- **BREAKING**: `appstrate run` refuses the model API `pi-messages` (`--model-api`, `APPSTRATE_MODEL_API`) as unknown. No model was served through it.
- **BREAKING**: turning a schedule on judges what it launches as creating it does (#2964): `404 no_published_version` when its agent has no published version, a `400` when its stored input can no longer start a run. It was accepted, then failed at every run. Publish the agent, or send the right `input` with `enabled: true`. Turning one off is always accepted.
- A launch refused for its parameters no longer uses up the uploads it names (#2964): the parameters are judged before any file is read, so the same request can be sent again once corrected.
- **BREAKING**: `rerun_from` replays the runs `previous_response_id` may continue: the caller's own with `runs:read` or `runs:read-all`, any other with `runs:read-all` and `agents:read`. Any other run answers `404`, as a missing one does. An API key that replays its creator's runs with `agents:run` alone now needs `runs:read`, and a key or a custom role that replays someone else's needs `agents:read`; the preset roles keep what they could replay. **Re-run** is greyed out, with the reason, on a run the reader may not replay.
- **BREAKING**: an API key acting for an end-user (`Appstrate-User`) reads and acts on that end-user's runs only, their files included, even when it holds `runs:read-all`: on the REST routes, through the MCP endpoint and in the child runs launched with `start_run`. Another's run answers `404`, or `403` where `X-Run-Id` names it on the LLM proxy. `DELETE /api/agents/{scope}/{name}/runs`, which needs `runs:read-all`, answers `403`. Without the header, the key reads what it did.
- **BREAKING**: an API key acting for an end-user (`Appstrate-User`) holds only the scopes an end-user can hold (#2937), the list an end-user's OAuth token is held to: `agents:read`, `agents:run`, `runs:read`, `runs:cancel`, `files:read`, `integrations:read`, `integrations:connect`, `integrations:disconnect`, `skills:read`, `models:read`, `credential-proxy:call-own`, `llm-proxy:call`, `mcp:read` and `mcp:invoke`. Any other operation answers `403`, whatever the key's scopes; without the header, the key does what it did. Four uses change:
  - Schedules: send the request without the header, and name the end-user in `actor.endUserId`.
  - Running a draft (`version=draft`, or a `draft` in `dependency_overrides`) or an inline agent, which takes the write permission on the package: publish it, and run the published version for the end-user.
  - Deleting or keeping an end-user's file: send the request without the header, with a key that holds `files:delete` and `runs:read-all`.
  - The credential proxy: the end-user's own connections are reached, no longer one a member shared into the space, and a call for a remote run (`X-Run-Id`) is refused.
- An OAuth client that acts for a member may request every scope an API key can hold (#2937), except `oauth-clients:*` and `spaces:write`: `schedules:read`, `agents:write` or `webhooks:read`, for example, which it could not ask for. A scope still gives no more than the member's role, and a client already registered gains nothing until an administrator adds the scope to it and the member signs in again: on the consent screen, or without one for a first-party client. A space-level client may add `credential-proxy:call-own`: the credential proxy now accepts an end-user's token, for that end-user's own connections. The LLM proxy still refuses it, so `llm-proxy:call` can no longer be registered on a space-level client (`400`); one that has it keeps it until its scopes are next changed, and its application must then stop requesting it. `GET /api/oauth/scopes` takes `level` (`org` or `space`) and lists what a client of that level may request; the client form uses it, with the scope picker of API keys.
- **BREAKING**: the realtime streams (`/api/realtime/*` and `GET /api/orgs/{orgId}/realtime`) answer `400 header_not_allowed` to an `Appstrate-User` header.
- **BREAKING**: an `Appstrate-User` header sent empty answers `400 invalid_end_user_id` with an API key, like any value that is not an end-user id, and `400 header_not_allowed` with any other credential.
- **BREAKING**: a package version can no longer be yanked. Nothing in the platform ever set the flag, so no version is affected unless an operator marked one by hand (Operators, below). `yanked` and `yanked_reason` leave the version responses, `X-Yanked` leaves the file and download responses, and a remote run no longer answers `410 version_yanked`. Withdraw a version by deleting it.
- `GET /api/spaces` only reads: it no longer creates the caller's personal space when it is missing. Every membership comes with one.
- An upload with no recorded owner is refused with `404`, as another member's is. Every upload records its owner, a member (API keys included) or an end user.
- `POST /api/runs/remote` no longer returns `workspace_url` or `files_url`, whose routes did not exist.
- The finalize request of a remote run ignores `artifacts`.
- The signed run routes answer `404` for a run the platform hosts.
- `tool_blocked_in_space` says whether the space or the organization blocked the tool. The code is unchanged.
- An integration the launch resolved no version of is dropped from the run as `not_found`, instead of being read from its draft.
- `appstrate run --report` tells the agent that an integration using the SSE transport has an invalid server address, instead of "no connection is bound".
- **BREAKING**: `POST /api/orgs/{orgId}/chat` no longer reads the `X-Model-Id` header. Name the model in the body, `modelId`; a turn that sends only the header runs on the organization's default model.
- In a conversation's transcript, a run that finished after its turn, when no turn can start for it, is announced by the `run_notice` of a `turn_end` step (run, space, agent, status, files) instead of an assistant message in French, and the `deadline` step of a turn cut short no longer carries a `message`. Announcements already stored are unchanged.
- The integration call journal (`GET /api/integrations/calls`, `GET /api/me/connections/{connectionId}/calls`) names the tool: each call carries `mcp_method`, `tool_name` and `tool_error`. A tool that answered with an error keeps its `200` `outcome` and has `tool_error: true`. One tool call is one row, with the outcome its caller got: a call that timed out, broke off or was too large is recorded as such even when its server had answered `200`. The three are `null` on a plain HTTP call. Any call its caller stopped (a cancelled run, a client gone) has the new `outcome` `cancelled`.
- A call made for an action of an agent's run carries that action's id, `tool_call_id`, `null` when it is not known (a call outside a run, a local server's, a remote runner's). `GET /api/runs/{id}/transcript` takes it as a filter, `tool_call_id`, and returns only the messages holding the action: its arguments and its response.
- `GET /api/integrations/calls` takes seven more filters (`spaceId`, space ids separated by commas, as on the run lists; `integration_package_id`, which lists the integration's calls without its tool listings and session openings, `tool_name`, `tool_call_id`, `agent_package_id`, `origin`, `failed`), and its rows say where a call came from (`origin`), whether it `failed`, and the names behind its ids: `agent_package_id`, `agent_name` and `actor_name` where the reader holds `runs:read-all`, `connection_label` for the reader's own connections and those shared into the space.
- New `GET /api/integrations/{packageId}/usage`: an integration's calls over a period, as totals (with the median and 95th percentile durations), days, callers and tools, and the calls and failures of the same period moved back by whole days (`previous`, `null` when the journal does not go that far). New `GET /api/integrations/{packageId}/unused-access`: the active agents that never called it and the selected tools never called, each with the date the agent's version was published; an agent a personal space only gets from its owner's teams is judged in the team's space alone. Both require `integrations:configure`, the second `agents:read` too, and both say since when calls are recorded in the spaces read (`calls_recorded_since`). `calls_recorded: false` marks an integration whose calls the platform does not record (`@appstrate/platform`), and `unattributed_calls` counts those of deleted runs. Calls recorded before this release do not say what they were: until they leave the journal, their tool listings and session openings count as calls, and their failed tools do not count as failures.
- New organization twins, over every space where the caller holds those permissions: `GET /api/orgs/{orgId}/integrations/calls`, `GET /api/orgs/{orgId}/integrations/{scope}/{name}/usage` and `/unused-access`.
- **Agents that declare skills send a larger system prompt** (#2763). No data script: the next run of every agent loads the skills its published version declares. Review the agents that declare many or long ones, and mark the skills needed only in some cases `on_demand` in `skills_configuration`, or "À la demande" (On demand) in the agent editor. The manifest field is AFPS §4.5, `@afps-spec/schema` 0.15.0.
- `warnings` of a launch, a validation and a remote run takes a new `code`, `skills_fill_context`, with `field: "skills"` (#2763).
- `warnings` of a launch and a validation takes a new `code`, `timeout_capped`, with `field: "timeout"`: the agent's `timeout` is above the deployment's ceiling, so the run ends earlier. The run was cut without a word.
- **BREAKING**: an unknown or invalid query parameter answers `400 invalid_request` with `param` on every list that reads parameters. The integration calls and usage, the files galleries, `GET /api/credential-proxy/tools`, `GET /api/orgs/{orgId}/personal-space-role/impact` and the chat commands answered `validation_failed` with `errors[]`.
- **BREAKING**: these reads refuse a query parameter they do not know instead of ignoring it: the run and chat transcripts, the chat sessions, the webhooks (where `all` takes only `true`) and their deliveries, the model-provider registry, a space's packages, `GET /api/me/integration-pins`, an integration's OAuth clients and a package's files.
- **BREAKING**: `downloadable`, `previewable` and `capabilities.visible` are removed from the file resource (`GET /api/files`, `GET /api/files/{id}`, `GET /api/orgs/{orgId}/files`, its single-file read, `POST /api/files/{id}/keep`) and from the MCP tools `list_files` and `read`. Read `capabilities.download` and `capabilities.preview`. A file you cannot see is still a 404.
- **BREAKING**: the error codes `invitation_failed` and `post_install_failed` are removed. An unexpected failure answers the neutral `500 internal_error`; a package with a circular dependency answers `400 invalid_request` with `param: "dependencies"`. Deleting an organization that no longer exists answers `404`.
- **BREAKING**: `POST /api/auth/bootstrap/redeem` no longer returns `bootstrap.warnings`: the default space is created with the organization.
- **BREAKING**: `required_identity_claims` holds for every way of connecting an account. Connecting or reconnecting with typed fields, or through a `connect.tool` run at `link`, is refused when a required claim is missing. Existing connections keep working until they are reconnected.
- **BREAKING**: a connection that lacks a required identity claim is refused with `400 identity_claims_missing` instead of `invalid_request`. A claim the provider returns is accepted even when `identity_claims` does not map it.
- A blocked tool asks for no OAuth scope. A new connection whose caller names no `scopes` no longer requests those only a tool blocked in the space or by the organization needs, and an agent that selects such a tool runs on a connection without them. Existing connections keep what they were granted, and a scope named explicitly is still requested. Once the tool is unblocked, a connection lacking its scopes is refused with `insufficient_scopes`, whose remedy is the usual scope upgrade.
- Responses gain the server's verdicts: `unblocked_status` on each tool of `tool_catalog` and of the tool-policy views, `admitted_by_auto` on each tool of the tool-policy views, and `refused_broader` on the candidate connections of an agent's readiness and of a `must_choose_connection` error.
- An expired invitation or API key leaves the lists as soon as it expires, no longer at the next restart, and answers `404` when edited, cancelled or revoked. An expired invitation no longer counts as a holder of a custom role.
- Rotating a webhook secret after the previous rotation's window has closed keeps the secret receivers already use as `secretPrevious`, and a delivery no longer erases a rotation made at the same time.
- **BREAKING**: `GET /api/models/openrouter` says in `reasoning` what OpenRouter publishes (it was always `false`). `reasoning` and `input` are `null` when it publishes nothing.
- **BREAKING**: `/api/llm-proxy/*` no longer adds its `Cache-Status` member, and an identical non-streaming request always reaches the provider. An internal failure while loading the model answers a logged `500 internal_error`, which runs and chat retry, instead of a `400` "not enabled".
- An error of a managed (aliased) model on `/api/llm-proxy/*` carries the same status in `Proxy-Status` (`received-status`) as the response itself. The header gave the status the provider sent, such as `529`, which could name the provider the alias hides. That status is in the server logs. Models that are not aliased are unchanged.
- **BREAKING**: `appstrate run --json` no longer prints `api_call.called`, `api_call.completed`, `api_call.failed`, `integration_tool.called`, `integration_tool.completed` and `resource.spilled` for a run executed locally. Read tool calls and their results from the `appstrate.transcript.entry` events.
- **BREAKING**: `appstrate run --integrations local` no longer shows `Set-Cookie` or `Set-Cookie2` in an `api_call` result. The CLI keeps an integration's cookies for the whole run and sends them back itself; an agent that read a cookie from the result must stop doing so.
- The prompt of `appstrate run` (remote runs) says that the user reads the agent's messages in the terminal, and no longer states the manifest's `timeout`, which the CLI does not apply.
- **BREAKING**: `appstrate install --upgrade-compose` is removed, and so are the "Compose drift" section of `appstrate doctor` and the `composeDrift` field of `appstrate doctor --json`. Run `appstrate install` on the existing directory, or replace the Compose file, to get the current one.
- **BREAKING**: the run event protocol of `appstrate run` executing an agent on the caller's host moves from `2` to `3` (#2808): an assistant message carries fields a platform of version `2` rejects, message by message. An instance refuses a CLI that speaks the other version with `400 runner_protocol_mismatch`, before the run is created: update the instance and every CLI together, the CLI with `appstrate self-update`. The instance asks for the version on each request a remote run sends, so one still going while the instance is updated has its next events refused, and the platform fails it once it has been silent for `RUN_STALL_THRESHOLD_SECONDS`: let the remote runs end first. The runs the platform executes are not concerned.
- A chat turn reuses the provider's prompt cache of the turn before it, whatever that turn did (#2808): its first request starts with the previous turn's last one. A file read, a result over 64 KiB, calls made at once whose results came back in another order, a failed call or an image in a result used to make the next turn pay again for all that followed. The text of a file the assistant reads is therefore kept in the conversation, where a line saying it was read stood in its place on the next turn; an image or a PDF is still replaced by such a line. The conversation's page and live stream still serve a tool result within 64 KiB.
- A Claude 4.7 or later served by an `anthropic-compatible` connection answers when **Reasoning** is ticked on it. Every request was refused with a `400`: it was asked to think with a token budget, a form these models no longer take. It is recognized by Anthropic's own id inside the model id (`ca.anthropic.claude-sonnet-5-5`, `anthropic/claude-sonnet-5.5`), and then has the reasoning levels and the temperature support it has at Anthropic. A stored value it does not take, `off` on Claude Sonnet 5.5 for one, is dropped at launch and reported in the run's log; the same value sent in a request, a temperature of `1` included, is refused with a `400` that names it. Nothing changes for Claude 4.6 and older, for another model, or for an id that does not name the model: on such an id, leave **Reasoning** unticked.
- A tool call goes back to the model with its arguments in the order the model wrote them, in a run as in the chat. They were sorted, so a provider that also caches what the model writes (DeepSeek does) found neither the call nor anything after it: on DeepSeek V4.1 Flash, the request after a 600-word tool call reads 190 input tokens outside the cache, where it read 1160.
- A conversation or a run with a Claude 5.5 or later behind an `anthropic-compatible` connection no longer stops answering once its instructions, its tools or an earlier message have changed. These models refuse to read again reasoning they wrote for another request, so a chat could be refused from the next full hour on, at every message. The refused request is now sent once more without that reasoning. A managed model is not covered: its provider's error text is hidden.
- `appstrate code sync` downloads changed skills up to 50 at a time, with the new `POST /api/packages/skills/served/archive` (`uris`, 16 MiB together), instead of one request per skill. Past 50 skills, the rate limit of the route (50 requests a minute) left a first sync incomplete and made a switch to another organization fail every time. A `429` is now waited out once. **Upgrade the instance before the CLI**: this CLI refuses to sync from an instance without the route, and leaves the installed skills as they are. `GET /api/packages/skills/served/archive` is unchanged, so an older CLI keeps working.

- The OAuth client an administrator registers for an integration is bound to the authorization server the integration declares when its credentials are saved (#2811). If a later version names another `issuer`, or a token endpoint on another origin, connecting is refused with `409 oauth_client_server_changed` and tokens are no longer refreshed through that client, before its credentials are sent. An administrator checks the new server, then saves the credentials again. The client lists carry `server_changed`: the integration's clients table marks the client **Server changed**, its overview lists it among the points to check, and the edit dialog names the new server, asks for the client secret again and says to register a new client, then make it the default, when that server issued another Client ID. Saving credentials for an integration that declares only an `issuer` is refused with `503 authorization_server_unreachable`, and stores nothing, when its metadata does not answer. The audit entry of a saved client names the recorded issuer and token endpoint origin. The page of a refused connection names the cause, and says when its link can be opened again. A client registered before this release has no recorded server and works as it did until its credentials are next saved; the client of a system integration records none.
- Connecting a remote MCP integration through an OAuth client an administrator registered (`@appstrate/github-mcp`, `@appstrate/gmail-mcp`) follows the rules an auto-provisioned client followed (#2811). PKCE is always `S256`. When the integration declares its `issuer` and that server's metadata does not list `S256`, connecting is refused (`403 authorization_server_pkce_unsupported`), as before, unless the integration declares `"code_challenge_methods_supported": ["S256"]`, for a server that supports it without listing it. An integration that declares only its endpoints connects as before. The RFC 8707 `resource` is always sent: the one the integration declares, else the one the server publishes, else the server's URL. A remote MCP server that does not answer counts as one that publishes none. When the authorization server does not answer and the integration leaves out an endpoint only its metadata gives, connecting answers a retryable `503 authorization_server_unreachable`, and a hosted link can be opened again. A provider that refuses the `resource` (`invalid_target`) is reported as a configuration problem, no longer as a temporary failure. A declared `resource` is now also sent for an auto-provisioned client, ahead of the published one. **Operators:** a remote MCP integration on Microsoft Entra ID must declare the `resource` its scopes start with; no integration shipped with the platform is concerned.
- An OAuth connection starts only when the integration's authorization endpoint, declared or read from its server's metadata, is an `http(s)` URL. Otherwise it is refused with `409 connection_not_ready`, and a hosted link can be opened again once the integration is corrected, unless its OAuth client is provisioned automatically. A missing endpoint is refused the same way: the headless start answered `500`, and the hosted page `502` with a spent link.
- An error the provider returns to the integration OAuth callback is shown as the provider's only once its `state` and issuer are checked, as a code is (#2811). Dynamic client registration sends `application_type`.
- When a provider answers that the quota, the credit or the spend limit of a model connection is used up, the next connection of its configuration serves until the date the provider gives, or for one hour when it gives none (#1899). Nothing switched before: the connection had to be suspended by hand. **When a subscription runs out and an API key comes next, that key is billed**: suspend it, or remove it, if it must not take over. A chat answer on an API key, and a run on an API key of the organization, go on with the next key within the same call; a run on a subscription or on a member's own key, and a chat answer on a subscription, end with an error, and the next launch or message uses the next connection. The side that pays never changes, and when every connection is exhausted the first one is still tried. See [LLM models](docs/site/integrations/llm-models.mdx).
- `model_error` of a run, and the error of a chat turn, take a new `reason`, `quota_exhausted`, beside an unchanged `category` (#1899). A connection of `GET /api/model-provider-credentials` carries `quota_exhausted`: `until` and `scope` (`connection` or `model`), or `null`.
- New system integrations `@appstrate/google-calendar-mcp`, `@appstrate/google-drive-mcp` and `@appstrate/google-sheets-mcp`: Google Calendar, Drive and Sheets through Google's hosted MCP servers. `@appstrate/google-drive` stays beside its own. An agent that selects no tool can only read; the write tools, and the scopes they need, are selected per agent. They use the endpoint Google provides for clients that cannot relay its approval prompts: it has no tool to delete an event, share a file or list shared drives, and Google refuses a call that needs the user's approval, such as a move to the trash or a change to a file shared outside the organization.
- New system integrations `@appstrate/google-docs-mcp`, `@appstrate/google-slides-mcp`, `@appstrate/google-chat-mcp`, `@appstrate/google-tasks-mcp` and `@appstrate/google-people-mcp`: Google Docs, Slides, Chat, Tasks and the People API (contacts, directory, profile) through Google's hosted MCP servers. An agent that selects no tool can only read; the write tools, and the scopes they need, are selected per agent, and People has none. The first four use the same limited endpoint as the other Google packages: it has no tool to send a Chat message, react or manage a conversation's members, nor to delete a task. People stands beside `@appstrate/google-contacts`, which writes contacts. They need the same kind of OAuth client, in a Google Cloud project where each product's API and MCP service are enabled (Tasks needs the MCP service alone, People the API alone).
- **BREAKING**: `@appstrate/gmail-mcp` 2.5.0 has no tool to send mail. It connects to the endpoint Google provides for clients that cannot relay its approval prompts (`/mcp/v1self`), which leaves out `send_message`, `reply`, `forward`, `apply_sensitive_message_label` and `apply_sensitive_thread_label`, and the `gmail.send` scope, which no other tool needs, leaves its catalog. On the endpoint used before, Google refuses most of those calls, for want of the user's approval. It accepts a message sent to the user's own address, and what their Workspace administrator allows without approval: both are lost. An agent that selects one of the five tools runs without it, and saving or publishing it is refused (`unknown_tool`) until the selection drops it: in the editor, clear the integration's tools and select them again. To send, use `@appstrate/gmail`, or have the agent create a draft.
- New system integration `@appstrate/firecrawl-mcp`: Firecrawl's hosted MCP server, connected with an API key. An agent that selects none gets five tools (scrape, search, map, crawl, crawl status); the others, those charged at a data provider's price included, are selected per agent.
- **BREAKING**: `@appstrate/calendly`, `@appstrate/canva`, `@appstrate/dropbox`, `@appstrate/fathom`, `@appstrate/firecrawl`, `@appstrate/github`, `@appstrate/google-calendar`, `@appstrate/google-sheets`, `@appstrate/jira`, `@appstrate/mailchimp` and `@appstrate/notion` are no longer shipped: use the package of the same name followed by `-mcp`. An organization that uses one keeps it as a package of its own, `@<organization>/firecrawl` for example, with the same connections, agents and schedules, and no update from Appstrate. What names the former id outside Appstrate, such as an API call or a repository's manifest, must name the copy, and so must an agent's instructions that quote its tools, since their names change (`appstrate_firecrawl__api_call` becomes `acme_firecrawl__api_call` for the organization `acme`; the part before `__` is cut at 20 characters). Its OAuth clients and its settings are now managed in the space that holds the copy, by whoever may configure integrations there, no longer by the organization's administrators alone. The MCP servers do not do everything the API did: no tool deletes a calendar event, nor a Canva design, asset or folder, and none reads a Canva design's analytics; none uploads a binary file to Dropbox or replaces the content of one; none adds, changes or removes a Mailchimp contact; none creates a webhook at Calendly, Fathom or Jira, nor manages Jira's users, permissions or fields; and Fathom's connects with OAuth only, no longer with an API key. The GitHub, Dropbox and Mailchimp ones can call the API too, with the same connection, but Mailchimp refuses that connection the automations, customer journeys, batches and SMS campaigns of its API.
- New system integration `@appstrate/airtable-mcp`: Airtable's hosted MCP server, beside `@appstrate/airtable`, which stays. It connects with OAuth, without an OAuth app to create, or with a personal access token. An agent that selects no tool can only read bases, tables, records and interface pages; the tools that write, delete, comment, submit a form or change a base, an interface or an automation, and the scopes they need, are selected per agent.
- New system integrations `@appstrate/intercom-mcp`, `@appstrate/stripe-mcp` and `@appstrate/vapi-mcp`: the hosted MCP servers of Intercom, Stripe and Vapi, beside the direct API integrations, which stay. An agent that selects no tool can only read; the tools that write, move money or place a call are selected per agent. Vapi connects with OAuth, without an OAuth app to create; Intercom with the access token of an Intercom app; Stripe with an agent API key, or with OAuth, a connection Stripe ends after 14 days. Intercom reaches a workspace hosted in the US or in the EU, chosen when connecting. Vapi accepts accounts hosted in the US only.
- New system integration `@appstrate/fathom-mcp`: Fathom's hosted MCP server. It connects with OAuth, without an OAuth client to register, and every tool only reads. An agent that selects no tool can list meetings and read summaries and transcripts; the person lookup, and the two tools that search inside transcripts, which need a Fathom Teams plan, are selected per agent.
- New system integrations `@appstrate/jira-mcp`, `@appstrate/calendly-mcp`, `@appstrate/mailchimp-mcp` and `@appstrate/dropbox-mcp`: Jira, Calendly, Mailchimp and Dropbox through the hosted MCP server of each. An agent that selects no tool can only read; the write tools, and the scopes they need, are selected per agent. The first three connect with no OAuth client to register. Calendly grants no read-only access: its connection may also change the scheduling, whatever tools an agent selects. For Jira, an administrator of the Atlassian organization first allows this instance's domain in Atlassian Administration, and the package covers Jira alone, not Confluence. Dropbox needs an OAuth client from a Dropbox app. The Dropbox and Mailchimp ones can also call the vendor's API, for what the MCP server has no tool for, such as uploading a binary file to Dropbox or adding a contact to Mailchimp. Mailchimp previews a write made with its tools, not one made through its API. The tool is `api_call`, and no agent gets it by default: select it. An agent whose selection is `"*"` gets it as it gets every tool.
- Registering the OAuth client of a remote MCP integration asks for refresh tokens when its authorization server lists no `grant_types_supported` and the integration declares `"refresh_token_issuance": "default"`, as `@appstrate/calendly-mcp` and `@appstrate/airtable-mcp` do. It asked for them only when the server listed that grant, and a server that then issues none has its connection refused. A client already registered is kept as is.
- An OAuth client the platform registers by dynamic client registration is named `Appstrate app-example-com`, where it was `Appstrate (app.example.com)`: Calendly refuses a name with parentheses or dots. A client already registered keeps its name, and the client metadata document is unchanged.
- A remote MCP integration connects to an authorization server that registers the platform as a public client (`"token_endpoint_auth_method": "none"`) and sends a `client_secret` with it, as Atlassian does. The secret is dropped. The connection was refused.
- Five MCP integrations declare the tools their servers list today: `@appstrate/gitlab-mcp` 1.1.0, `@appstrate/github-mcp` 1.2.0, `@appstrate/mcpemails` 1.1.0, `@appstrate/notion-mcp` 1.1.0 and `@appstrate/coolify-mcp` 1.1.0. An agent that chose its tools keeps them, but for those GitLab no longer lists. An agent that chose none gains a few of the new ones, which only read and need no further scope. The rest is selected per agent: every new tool that writes or deletes, `cloud_provider` of Coolify, which can order paid servers, and `get_env_values` of Coolify, which returns secrets. No connection has to be renewed for what an agent already does.
- `@appstrate/gitlab-mcp` 1.1.0 drops ten tools. Eight are no longer listed by GitLab, which covers them with others: `get_issue` with `get_work_item`; `get_merge_request_commits`, `get_merge_request_conflicts`, `get_merge_request_diffs`, `get_merge_request_notes` and `get_merge_request_pipelines` with the `include` parameter of `get_merge_request`; `get_pipeline_jobs` with `get_pipeline`; `manage_pipeline` with `save_pipeline`. The two others, `get_duo_session` and `list_duo_sessions`, are listed only where GitLab Duo is available. An agent that names one of the ten still gets it from an instance that lists it, and runs without it elsewhere.
- `@appstrate/github-mcp` 1.2.0 adds the scopes `read:noodles` and `write:noodles`, which the tools of GitHub Noodles need. A connection asks for them once an agent selects one of those tools.
- `@appstrate/github-mcp` 1.3.0 can also call the GitHub REST and GraphQL APIs, for what GitHub's MCP server has no tool for: publishing a release, deleting a branch, webhooks, Actions secrets, repository settings, archives. The tool is `api_call__oauth` for a connection made with OAuth, with the `repo` scope, and `api_call__pat` for one made with a personal access token. No agent gets it by default: select it. An agent whose selection is `"*"` gets it as it gets every tool.
- Four more MCP integrations declare the tools their servers list today: `@appstrate/twenty-mcp` 1.2.0, and `@appstrate/canva-mcp`, `@appstrate/expo-mcp` and `@appstrate/browserless`, all 1.1.0. An agent that chose its tools keeps them, but for those the server no longer lists. An agent that chose none gains new ones that only read, and needs no new consent. The rest is selected per agent, `simulator_start` of Expo included, which starts a billed cloud simulator.
- **BREAKING**: `@appstrate/twenty-mcp` 1.2.0 follows Twenty 2.76. Since 2.59, Twenty's server lists other tools in place of `execute_tool`, `get_tool_catalog`, `learn_tools` and `list_object_metadata_names`: an agent had no tool left to read or write a record. The package declares 129 of them. An agent that chose none now reads records (`find_records`, `group_records`, `search_records`, `get_workspace_schema`) and writes none: to write, select `create_records`, `update_record` and the like. With an older self-hosted server, an agent that chose none no longer reaches records: select the four former tools, which stay in the catalog. An agent that already names them needs no change. `save_role` needs Twenty 2.76: a server between the two versions has `create_role`, `update_role`, `set_object_permissions`, `set_permission_flags`, `set_row_level_permission_rules` and `upsert_field_permissions` instead, which an agent can still name.
- `@appstrate/canva-mcp` 1.1.0 drops `get-design-export-formats`, renamed `get-export-formats`, and `request-outline-review` and `generate-design-structured`, which Canva no longer documents. `@appstrate/expo-mcp` 1.1.0 drops `learn` and `workflow_create`, which Expo no longer lists.

### MCP clients

- **BREAKING**: the `run_and_wait` tool is renamed `start_run`, with the same arguments, defaults and result; a client calling `run_and_wait` gets `Unknown tool` and must re-list. Its description says what the tool does: it launches a run, then waits for it within the call (50 s unless `wait` says otherwise), or returns right after the launch with `wait: 0`. `@appstrate/core/run-and-wait-client` is renamed `@appstrate/core/start-run-client` with it (see the `@appstrate/core` changelog). The OpenAPI components of the tool's result, `RunAndWaitResult`, `RunAndWaitPending` and `RunAndWaitTerminal`, are renamed `StartRunResult`, `StartRunPending` and `StartRunTerminal`.
- **BREAKING**: `describe` of an `operation` returns what a call is built from: its parameters and request body, with the component schemas they reference. Each response is now its status and description only; the response bodies, their headers and the schemas they reference, most of a definition, come back with the new `include_responses: true` argument. An `include_responses` that is not a boolean, or sent with another `kind`, is refused (`invalid_argument`).
- `describe` of an operation that takes a manifest (the nine above) names the manifest's fields.
- A tool call that carries a `progressToken` is told how it is shown before it runs: one `notifications/progress` (`progress: 0`) carrying `_meta["dev.appstrate/presentation"]`, the presentation its result will carry, or `null` when nothing is known before the call runs. The dashboard chat reads it: a call of an operation or of an integration's tool is named and drawn (« Agents · Lecture », an integration's name and its tool's title) as soon as it is made, where it showed the tool's raw name until the call had finished. See [Showing a call](docs/guides/connecting-mcp-clients.md#showing-a-call).
- `search` leaves out the skills whose front matter says `disable-model-invocation: true` (#2763). `skills/list` still serves them, with their front matter, and `describe` and `read` answer at their URI.
- `search` takes `_meta["dev.appstrate/definition"]: "draft"`, as `skills/list` does, to find skills by their draft (#2763). A skill URI nobody serves is refused with the form expected and where to find the right one.
- **BREAKING**: an OAuth token issued for an MCP endpoint is held to the MCP scopes it was granted (#2811). With `mcp:read` alone it lists and reads; a tool that acts, or a `tasks/*` request, is refused with `403 insufficient_scope`, whose `WWW-Authenticate` challenge names both scopes and whose `detail` says how to authorize again. A token without `mcp:read` is refused everything. A client in one of these cases must authorize again and ask for `mcp:read mcp:invoke`; one that holds both, an API key and a dashboard session see no change. On a read-only connection, the server instructions and `get_me` (`read_only_reason`) say that the access token is the limit, whatever the role. No other `403` of these endpoints carries a challenge any more, and `error="invalid_token"` is only said of a token that was sent.
- An organization's or a space's MCP endpoint (`/api/mcp/o/…`) refuses with `403` a request that relies on the session cookie (a cookie and no bearer token) when its `Origin` is neither `APP_URL` nor in `TRUSTED_ORIGINS` (#2811). A request with an access token or an API key is judged by it alone, whatever its `Origin`: hosted clients and programs see no change. A web page on another origin still needs `TRUSTED_ORIGINS`, for CORS.
- The consent page of a client that registered itself shows the host the access is sent to and, when the client is identified by a metadata document, the host that publishes it (#2811). It says whether the access is read-only or covers what the user's role allows, and warns when the access is sent to a program on the user's device. An expired or altered consent link gets an error page: start the connection again from the client.
- **Settings › Me here › Connect an app**, its list of members' clients and **Account › Authorized apps** mark **Read-only** an MCP client that was not granted `mcp:invoke` (#2811). The access grants carry it as `read_only`: `null` for a CLI session, and for a client that holds no refresh token, whose scopes are not known.
- `start_run` answers with a task to a client that declares MCP tasks (`io.modelcontextprotocol/tasks`, on MCP 2026-07-28), instead of holding the call open (#2811): the client polls `tasks/get` and gets the result when the run ends, and `tasks/cancel` cancels the run. `wait: 0`, the dashboard chat and every other client are unchanged. See [Runs as tasks](docs/guides/connecting-mcp-clients.md#runs-as-tasks).

### Runs

- The platform follows MCP 2026-07-28 as a client of remote MCP servers, in a run and outside one (#2811):
  - A parameter that a tool declares with `x-mcp-header` is sent as a header too.
  - A tool list goes on until a page names no next one, or brings no new tool, so a page named by an empty cursor is read, and the tools a server lists there appear; a server that refuses the empty cursor of its last page keeps its tools. The first run after the upgrade still starts from the tool list stored before it: the added tools show from the second.
  - Before a call, the agent loop checks and converts the arguments by the types, properties, enums and bounds the tool declares, those of the definitions it refers to included; the rest of its schema (combinations, patterns, formats) is the server's to enforce, and what it refuses comes back as its own error.
  - A call that the server answers with a request for more input, a task, a capability it requires or a page the user has to open is reported as such, where the first two read as a server that did not answer.
- In a run the platform executes, the agent sees the HTTP status of every `api_call` response again: the result starts with a line `[api_call status=<code>]`, where an empty 204, 404 or 3xx read as a tool that returned nothing. The body follows as before. A redirect off `authorized_uris`, returned unfollowed since #2154, now gives its `Location` too (`location` in a `responseMode.toFile` descriptor), so the agent can fetch a signed URL such as GitHub Actions logs. A call that fills in a credential `{{field}}` is still refused that redirect.
- An agent that writes an `api_call` response to a file (`responseMode.toFile`) sees why a call was refused: for a status of 400 or above, the descriptor carries `excerpt`, the first 500 characters of a text error body. It gave only a status and a size, so the agent had to open the file to learn its mistake. `appstrate run` shows it too.
- In a run the platform executes, an agent sees how long a service asks it to wait (`Retry-After`), in seconds: `[api_call status=429 retry_after=30]`, or `retry_after` in the descriptor of a response written to a file. The header was dropped, so a throttled agent could not know when to call again.
- A run that calls `output` in the same message as other tools lets those finish before it ends. They were cut off, so a report written to `outputs/` beside `output` was missing from a run marked successful.
- A binary response an `api_call` writes to a workspace file (`responseMode.toFile`) is written whole again. In runs executed by the platform, since 1.0.0-beta.77, a PDF, an image, a spreadsheet or any other body that is not text was written as an empty file, reported with status 200 and `size: 0`. A binary response over the platform's limit (`CREDENTIAL_PROXY_LIMITS.max_response_bytes`, 50 MiB by default) is now refused with `upstream_response_too_large` instead of being cut.
- The credential proxy relays an answer whose status is outside 200-599, such as the `999` of some anti-bot services, as a 502 with its headers and body; `Proxy-Status` (`received-status`) gives the status the service sent. `/api/credential-proxy/proxy` answered `500 internal_error` when the credential went in a header. The call journal and the `api_call` of a run the platform executes give the status the service sent, wherever the credential goes.
- An `api_call` takes a JSON object as its `body` again, sent as `application/json` unless the call sets the header. Runs executed by the platform refused it since 1.0.0-beta.77, asking for base64 instead; `appstrate run` now takes it too.
- An `api_call` whose body is a workspace file named `*.json` (`{ fromFile: "record.json" }`) is sent as `application/json` unless the call sets a `Content-Type`, in runs executed by the platform and in `appstrate run`. It went out with no `Content-Type`, and many services then answer 400, 415 or 422 as if the body were empty. The file's name decides, not its content; any other file still goes out with the header the call sets, or none.
- A launch refused before it starts, for a missing connection or an unknown `modelId`, leaves its `upload://` files usable, whatever the door. An agent run consumed them, so the same request sent again was refused.
- A `dependency_overrides` value that is neither `draft` nor a version is refused with `400 validation_failed`, the dependency named in `errors[]`, on every route that takes the map. The agent run route answered `invalid_request`.
- An inline run records the runner that launched it (`runner_name`, `runner_kind`), as an agent run does, and a run is told that a child it launched starts with little room left by its skills (`skills_fill_context`).
- An agent is told that a child run has the `output` tool only when its manifest declares an `output` schema: it could ask for a call the child had no tool for.
- `appstrate run @scope/agent --local` resolves its model preset with an API key alone (`APPSTRATE_API_KEY`), where it stopped on `Profile "default" is not logged in`. `APPSTRATE_ORG_ID` is no longer required: the key carries its organization. The presets are read with the run's own credential and from its instance: with a key set beside a logged-in profile, they came from the profile's instance and organization. A key limited by `scopes` needs `models:read` in addition to `llm-proxy:call`.
- For a model that is not aliased, the LLM proxy (`/api/llm-proxy/*`) relays a provider's answer whose status is outside 200-599, such as the `999` of some anti-bot services, as a 502 with its headers and body; `Proxy-Status` (`received-status`) gives the status the provider sent. It answered `500 internal_error`. An aliased model already answered a 502.
- The cost of a run or a conversation is marked as a floor (`cost_pricing_status: partial`) when the model read cached input and the model catalog knows no cache-read rate for it. That input was counted at $0 with the status `priced`. The amounts do not change, and rows already recorded keep their status.
- The runs of an agent can be deleted however many there are, and so can a space, an organization or an end-user, whatever runs and files it holds. Past about 16,000 of them, the deletion answered `500 internal_error` and removed nothing.

### Operators

- **BREAKING**: script `0078` turns every stored chat message into a run of its author's assistant (#2863), and the release refuses to boot while one is left. Stop the platform, take a `pg_dump`, migrate, run `0076` then `0078-chat-conversations-to-runs.ts`, each as a dry run then with `--apply`, and start (`scripts/migration/README.md`, "Upgrading from `v1.0.0-beta.77`"). There is no code rollback once it has run: an older release does not read a converted conversation, so going back means restoring the dump. It took under three minutes on a laptop for 20,000 conversations and 1,000,000 entries, and needs free disk for a second copy of `transcript_entries`. An instance with no conversation has nothing to run.
- Script `0079` takes `call_integration_tool` out of the agent drafts that select it (#2884), and the release refuses to boot while one does. Run `0079-direct-call-out-of-drafts.ts` after `0078`, with the application stopped, before the new version starts. Only an instance that ran a build of `main` since `v1.0.0-beta.77` has such drafts: no release offered an agent that tool.
- **BREAKING**: script `0080` hands `@appstrate/calendly`, `@appstrate/canva`, `@appstrate/dropbox`, `@appstrate/fathom`, `@appstrate/firecrawl`, `@appstrate/github`, `@appstrate/google-calendar`, `@appstrate/google-sheets`, `@appstrate/jira`, `@appstrate/mailchimp` and `@appstrate/notion` to the organizations that use them and deletes the eleven system packages. The release refuses to boot while one is left, so **every instance runs it**: `0080-retire-api-integrations.ts` after `0079`, with the application stopped, before the new version starts. It also needs the platform's file storage. It refuses while an organization uses an OAuth client of `SYSTEM_INTEGRATIONS` for one of the eleven; `scripts/migration/README.md` ("`0080`") says what to do.
- Script `0081` moves what personal assistants were told outside the chat from two input parameters to their message (#2964), and the release refuses to boot while one is left. Run `0081-assistant-message.ts` after `0080`, with the application stopped, before the new version starts. Only an instance that ran a build of `main` since `v1.0.0-beta.77` has any: no release created an assistant.
- **BREAKING**: the environment variable `CHAT_SELF_ORIGIN` is gone (#2863). The chat makes no HTTP request to its own instance.
- **BREAKING**: the self-hosting Compose files (`docker-compose.yml` and `examples/self-hosting/*.yml`) hand the whole `.env` to the platform container through `env_file`, instead of a list of names. **Values your `.env` holds and the earlier file ignored now apply**: for example `FILE_MAX_BYTES`, `MIGRATIONS_ON_BOOT`, or an `S3_BUCKET` on Tier 1 or 2, which moves file storage from the volume to that bucket. Before you upgrade, read your `.env` and remove what you do not want applied, `APP_VERSION`, `GIT_SHA` and `HTTP_PROXY`-style lines included. [Upgrading](https://docs.appstrate.com/self-hosting/upgrading) has a command that lists the names that change between two Compose files without printing a value. `docker compose config appstrate` shows the final result, secrets included: do not share its output.
- **BREAKING**: `.env` must exist beside the Compose file, or Compose refuses to start. A variable exported in the shell no longer reaches the platform by itself nor overrides `.env`: write `NAME=${NAME}` in `.env` to take it from the shell. The names the Compose file itself reads as `${NAME}` do not change, the shell still wins there: the five secrets, `POSTGRES_*`, `MINIO_ROOT_*`, `S3_BUCKET` and `S3_REGION` where MinIO is bundled, `PORT`, `APPSTRATE_VERSION`, `BUN_CONFIG_MAX_HTTP_REQUESTS`. The Compose file forces `NODE_ENV=production`. `deploy/docker-compose.yml` does not change.
- `appstrate install --tier 1|2` on a Tier 3 install removes `S3_BUCKET` and `S3_REGION` from `.env`, since MinIO is no longer deployed. If you moved down from Tier 3 with an earlier CLI, remove them yourself before upgrading: they now reach the platform, which refuses to start without that bucket. Objects are not copied.
- `appstrate install` on an existing directory edits `.env` in place instead of rewriting it. Your lines stay as they are: comments, order, quotes, values over several lines, `export`. It used to drop the quotes, so Compose cut a value at ` #` and replaced `$NAME` in it. A value damaged by an earlier upgrade is not repaired: check your secrets and JSON values that hold a `$` or a `#`. `--sandbox-adapter` now replaces the backend `.env` names; it kept the old one before.
- **BREAKING**: Firecracker's guest protocol is now 6. Update the runner daemon and its guest artifacts together with the platform (`appstrate runner update`, `FIRECRACKER_ARTIFACTS_VERSION`). A daemon refuses downloaded artifacts of protocol 5. With `FIRECRACKER_ARTIFACTS_LOCAL`, nothing checks this: rebuild both the daemon and the rootfs, or runners start without their workspace.
- The sidecar reads the run's workspace from `SIDECAR_WORKSPACE_JSON` only; `WORKSPACE_HANDLE_JSON` is gone. An unreadable description stops the sidecar instead of starting runners without the shared workspace.
- **BREAKING**: the LLM proxy response cache is removed, with `LLM_PROXY_CACHE_MODE` and `LLM_PROXY_CACHE_MAX_AGE`. It was off by default and skipped streamed calls. Remove the two variables: one still set has no effect and is named in the boot warning about unread keys. The provider's own prompt caching is unchanged.
- An empty variable of `@appstrate/module-billing` (`BILLING_RECONCILIATION_INTERVAL_SECONDS=`) counts as unset and takes its default. It was read as 0, which paused metering or disabled the replay window. Write `0` to keep that behaviour.
- The credentials the platform serves to a run's sidecar no longer include the connection's stored fields (refresh token included) or its expiry, only the value each delivery plan injects.
- A CLI session refreshed at the moment it is revoked (a password change, a sign-out, a refresh token presented twice) ends with the others. The token issued by that refresh could outlive the revocation.
- The background jobs that run periodically (sweeps, retention, credential refresh, run watchdog, image warmer) share one start and stop. When shutdown starts, the passes in progress are told to stop, then waited for together with the hosted runs, within the same 30 seconds. Their log lines are now `Periodic job started`, `Periodic job pass failed` and `Periodic job did not stop in time`, each with a `job` field; a failed pass is logged at `error`. Update an alert that matched the former ones.
- Inline-run compaction always applies the current `INLINE_RUN_LIMITS.retention_days`, no longer the value stored in Redis when its job was scheduled.
- Inline-run compaction deletes the transcripts before it empties the manifests and prompts: a pass cut short is finished by the next one. In the other order, the transcripts of the runs it was purging stayed for ever. It also works past 65,534 runs to purge at once, where every pass failed.
- `SECURITY.md` and the Isolation and Security page state what a run shares with its child runs by default (files, machine, network) and that `workspace: "separate"` isolates a child.
- `TOOL_RESULT_BYTE_LIMIT` is no longer read by the platform, whose runs record tool calls whole (#2808). Remove it from the environment: one still set has no effect and is named in the boot warning about unread keys. A local `appstrate run` still reads it from the shell. Runs' transcripts take more room in the database: a tool result of up to about 8,000 tokens was stored as 2 KiB.
- Drizzle `0143` adds `runs.root_run_id` with its foreign key, `runs.chat_end_owed` and `chat_sessions.turn_choices`, and builds the partial indexes `idx_runs_root_run_status` and `idx_runs_chat_end_owed` without `CONCURRENTLY`, in the one transaction of the pending migrations: reads and writes of `runs` wait until it commits, for a few scans of the table (#2742).
- Drizzle `0144` adds `runs.tool_call_count`, a nullable column: no data script, no rewrite and no scan of the table (#2774). Earlier runs keep `NULL` and show no number of tool calls.
- Drizzle `0145` replaces the index of `notifications` by recipient with one that serves the history, adds the unique index that holds an agent's failures to one unread notice, and rebuilds per organization the one of the tools review notices (#2814). They are built without `CONCURRENTLY`: reads and writes of `notifications` wait until the pending migrations commit, for a few scans of the table. No data script.
- Drizzle `0146` adds `runs.previous_run_id` with its foreign key and `runs.conversation_id`, and builds the partial index `idx_runs_previous_run_started` without `CONCURRENTLY`, in the one transaction of the pending migrations: reads and writes of `runs` wait until it commits, for two scans of the table (#2808). No data script: earlier runs keep `NULL`. One that has a stored transcript can be continued, from its tool calls as they were recorded, cut at 2 KiB.
- Drizzle `0147` adds `registered_issuer` and `registered_token_origin` to `integration_oauth_clients`, two nullable columns with a check constraint, at boot: no data script and nothing to do (#2811).
- Drizzle `0150` builds the partial index `idx_runs_conversation_started` without `CONCURRENTLY`, in the one transaction of the pending migrations: reads and writes of `runs` wait until it commits, for one scan of the table (#2850). It also adds a column to `runs`, which `0152` drops.
- Drizzle `0154` adds `runs.authored_fields` and `chat_sessions.exchange_id`, two nullable columns, then builds the partial index `idx_chat_sessions_exchange` without `CONCURRENTLY` and adds the check constraint `chat_sessions_agent_holds_nothing`, in the one transaction of the pending migrations: reads and writes of `runs` and `chat_sessions` wait until it commits, for two scans of `chat_sessions` (#2945). No data script: earlier runs keep `NULL`. **An earlier build must not serve once a conversation with an agent exists**: deleting the runs of such a conversation, or the space it is in, breaks the constraint and fails there.
- Drizzle `0155` renames `runs.conversation_id` (`0146`) to `runs.exchange_id` and `idx_runs_conversation_started` (`0150`) to `idx_runs_exchange_started`, metadata only: no data script, no rewrite and no scan of the table (#2960). It drops the function that announces the changes of `runs` with its triggers; the platform installs them when it starts.
- Drizzle `0156` adds `runs.message`, `runs.message_authored`, `runs.reported_history` and `package_schedules.message`, four nullable columns, and two check constraints of `runs` left `NOT VALID`: no rewrite and no scan of a table (#2964). They hold every row written from then on; a later release validates them. No data script for an instance that goes from one release to the next: earlier runs keep `NULL`, and what they were told stays in their input.
- `SIDECAR_INLINE_TOOL_OUTPUT_TOKENS` and `SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS` are removed: the platform sizes every tool result, per run. Remove them from the environment; they are ignored.
- The platform and the sidecar image must be of the same release; on Firecracker, install the guest artifacts of that release too.
- `npm`, `npx` and `/dev/fd` in the terminal (#2775) come with the images: deploy `appstrate-mcp-runner-pi` at the platform's version, as always, and rebuild or reinstall the rootfs of a Firecracker host.
- Run `scripts/migration/0077-start-run-tool-calls.ts` (dry run, then `--apply`) after the deploy, with the app serving: it renames the `run_and_wait` tool calls stored in transcripts to `start_run`, without which those calls show as an unknown tool, lose their run card and connect offers, and are replayed to the model under a name it no longer has. It does not block boot. An integration that targets this platform's own MCP server must replace `run_and_wait` with `start_run` in its manifest (`tools_policy`, `default_tools`, an agent's selected tools).
- An integration that delivers its credential over HTTP fails to start, with the cause, when the sidecar cannot create the run's certificate authority. It used to start without its credential.
- `@appstrate/ssh` works on the Firecracker backend: its key file is written where the server reads it. It used to fail with `no such identity: /run/secrets/ssh_key`. The guest root filesystem of the release carries the fix.
- On the Firecracker backend, a local integration whose `delivery.files` path cannot be written (anything outside `/run/secrets/` and `/tmp/`) is refused when it starts, naming the path. The file used to land elsewhere, under a path given in `APPSTRATE_FILE_MOUNT_<path>`, a variable that no longer exists.
- `appstrate install` restores the previous version when a migration asks for a data script the new release no longer ships, instead of leaving the instance stopped on a script it cannot run.
- The upgrade floor stays `v1.0.0-beta.75` with its data scripts run (#1787). The scripts below it are no longer in the image: an older database upgrades to `v1.0.0-beta.74`, then to `v1.0.0-beta.75`, running each one's scripts with that release's image, before this release. The boot no longer checks scripts `0048` and `0062`, which `v1.0.0-beta.75` already required.
- The live model catalog is built from the catalog Pi publishes on pi.dev for the Pi version an instance runs, several times a day between Pi releases, instead of from the latest Pi npm package: models Pi adds between its releases now reach instances (for example Mistral 5 Flash and Mistral 5 Nano on Pi 1.10.0). Nothing changes on an instance; its file's `source_version` is now the catalog's revision, `sha256-…`.
- The Pi SDK moves from 1.10.0 to 1.12.0 (#2951), and some models leave the offer. Before the upgrade, run `bun run verify:system-models` with the platform's environment: a `SYSTEM_PROVIDER_KEYS` model the new registry does not record refuses the boot. Removed: OpenAI `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o3` and `o3-pro`; Z.ai `glm-4.7`, `glm-5-turbo`, `glm-5.2`, `glm-5.2-highspeed` and `glm-5.3-highspeed`; Together AI `Qwen/Qwen3.6-Plus`, `Qwen/Qwen3.7-Max`, `Qwen/Qwen3.7-Plus`, `Qwen/Qwen3.8-Flash` and `Qwen/Qwen4-Max`; a few OpenRouter ids. A model an organization already added keeps its stored values and loses the catalog's (label, limits, capabilities, price): point it at another model.
- `claude-opus-5-6` and `claude-sonnet-5-6` replace `claude-opus-5-5` and `claude-sonnet-5-5` among the featured models of the `anthropic` and `claude-code` providers (#2951): a first Claude Code connection now defaults to Opus 5.6. Z.ai features `glm-5.4` instead of `glm-5.2`. The models already added are untouched, and the 5.5 models stay in the offer.
- The scopes stored with a space's Google or GitHub sign-in are now requested, in addition to the provider's default scopes. They were stored but never sent, so check the ones already saved: the provider asks the user for them, or refuses the sign-in if it does not know them.
- `MODEL_RETRY_ENABLED` and `MODEL_COMPACTION_ENABLED` hold for the chat as for agent runs (#2883). It retried a failed model request and summarised a long conversation whatever they said. With compaction off, the context gauge speaks of the model's window, not of a summary that never comes.
- **BREAKING**: the five `/internal/llm-proxy/*` operations are removed (#2883). They carried the model calls of the platform's own runs, which now reach the LLM proxy as the chat does, in process. Neither a run nor a chat message calls its model once it is over.
- A chat turn on a Claude or Codex subscription sends its requests as a run does: a token the provider refuses is renewed once and the request sent again, and `LLM_PROXY_FIRST_RESPONSE_TIMEOUT_MS` and `LLM_PROXY_STREAM_IDLE_TIMEOUT_MS` apply to it. Codex turns go over HTTP instead of a WebSocket.
- Billing checkout, plan change and portal are limited by the platform's own rate limiter, each at 5 requests per minute per user, instead of 5 per minute per organization.
- Billing e-mails are written in each recipient's language, French when the address has no account or its account no language.
- A run hosted by the platform no longer sends its `api_call.*`, `integration_tool.*` and `resource.spilled` events through the run ingestion, where nothing read them.
- **BREAKING** (modules): `onRunStatusChange` no longer receives `cost` and `modelSource`.
- The server log says why a connection's token was not refreshed just before a call: a `warn` line, `credential-proxy: integration credential not refreshed before the call`, names the connection, the cause and the provider's error with anything that looks like a token removed (for Microsoft, the `AADSTS` code). A connection flagged for reconnection at that moment used to leave no trace of the reason.
- Script `0076` gives a personal space to every member who has none. The release refuses to boot while one is left: on its first start it applies its migrations, then refuses. Run `0076-provision-personal-spaces.ts` with the platform environment loaded, as a dry run, then with `--apply`, and start again (`scripts/migration/README.md`, "0076").
- Drizzle `0140` drops what no code reads (#2052, #2456): the table `package_shares`, `model_provider_credentials.base_url_override`, `org_models.provider_id`, `org_models.credential_id`, `org_models.source`, `package_versions.yanked` and `package_versions.yanked_reason`. `config_id` becomes NOT NULL on `model_provider_credentials` and `org_models`, and a webhook delivery's `status` is `success` or `failed` only. It is one-way, and the previous release fails on the columns it drops: stop the app and take a `pg_dump` before migrating. It refuses to apply, changing nothing and saying what to do, while the database holds a `package_shares` row (script `0048`, from the tag `v1.0.0-beta.75`), a connection or a model without `config_id` (script `0062`, same tag), a yanked version, or a delivery stored as `pending`.
- The integration call journal (`connection_calls`) is kept 90 days instead of forever: a daily sweep (03:37 UTC) deletes the rows recorded earlier, those of deleted organizations included, and logs `Call journal retention sweep finished` with the number deleted. The first sweep after the upgrade deletes the whole backlog, in batches of 5,000 rows, and what it deletes is gone: to keep more, set `CONNECTION_CALLS_RETENTION_DAYS` (1 to 3650) **before** upgrading. On a Compose install, take this release's Compose file, which hands `.env` to the platform.
- Migration `0142` holds the reads and writes of `connection_calls` while it builds an index, without `CONCURRENTLY` (about 1 s per million rows on a laptop). It runs at boot, before the first sweep, so over the whole backlog.
- Migration `0149` holds the reads and writes of `transcript_entries` while it rewrites the table (`jsonb` to `json`; about 7 s for 575 MB on a laptop), and needs free disk for a second copy of it. Its rows keep their content.
- Notifications are kept 90 days instead of forever (#2814): a daily sweep (04:23 UTC) deletes those created earlier, read or not, and logs `Notifications retention sweep finished` with the number deleted. The first sweep after the upgrade deletes the whole backlog, in batches of 5,000 rows, and what it deletes is gone: to keep more, set `NOTIFICATIONS_RETENTION_DAYS` (1 to 3650) **before** upgrading. The unread state of runs is not touched.
- An audit row written from a request made with an OAuth access token names the client in `after.oauthClientId` (#2937); the actor stays the person who signed in. A package imported through the MCP tool `import_package_file` is recorded like the REST import, with the API key or the OAuth client that acted.
- An edit to a first-party OAuth client applies at its next authorization (#2937); a client that existed when the platform started kept its former settings until the next restart.
- An audit row whose actor is an API key acting for an end-user (`Appstrate-User`) names that end-user in `after.endUserId`. The rows already written do not change: for those, the end-user is in the log line of the request, under the same `requestId`.
- The billing module now uses Stripe API version `2026-12-16.endive` with stripe-node 23.4 (#2786). Recreate the billing webhook endpoint in Stripe at that version when you deploy: an endpoint keeps the version it was created with, and events are rendered at the endpoint's version.
- A run that answers before its sandbox has started no longer logs `integration tool source failed to start` (#2808): its end stopped the start, nothing failed. An optional integration that fails to start is still logged.
- `enabled: false` on a model of `SYSTEM_PROVIDER_KEYS` now applies wherever the model is named, as for a disabled model of an organization: launching a run or saving a schedule with it is refused, a schedule, an agent or an organization default already set to it falls back to the next model, the LLM proxy refuses it, and it cannot be set as the default model (`409 model_disabled`).
- On Docker, the sidecar of a run may use one CPU, up from half of one, so a run's sandbox starts sooner (#2724). Memory and process limits do not change. Plan for it on a host that runs many sandboxes at once: each sidecar can take twice the CPU it could.
- The new Google MCP integrations each need an OAuth client: one entry per package id in `SYSTEM_INTEGRATIONS`, or a client an administrator registers. The same Google client can serve all of them. In its Google Cloud project, enable the Calendar, Drive or Sheets API and the MCP service of the same product, and select **Use this client for an AI-powered agent** on the client: Google refuses MCP calls from a client without it, those of `@appstrate/gmail-mcp` included. On Google Workspace, reading a file or an event that an account outside the organization owns or shared needs an approval Appstrate cannot relay, until the Workspace administrator sets **External data access** to **Allow** (Admin console, **Agent access controls**, **User review for external agents**).

### Dashboard

- When a run launched from a conversation ends after the turn that launched it, the conversation starts a new turn with its result, with no message from the person (#2742). That turn keeps the choices of the conversation's last message: model, settings, model of the inline runs, context of every space, language. A notice of the ended run is posted instead when no turn can start.
- A run launched by another run is marked so where its trigger is shown, and its page links to the run that launched it (#2742). A child run raises no notification and no unread mark.
- The runs list shows one line per root run, which says how many sub-runs it has, how many failed or are in progress, and unfolds them in place, at every depth (#2774). « Coût total » is the cost of a run with its sub-runs, in a column that can be hidden. The « Niveau » filter, kept in the address, goes from « Racines » to « Tous », the flat list, where a sub-run names the run that launched it. When a search or a filter also matches sub-runs, a line says how many and shows them. An agent's runs tab opens on « Tous ».
- A run takes two lines at every width, in the runs lists, on the dashboard and in the Agents and Files tabs of a conversation's panel. On a phone a long name, its badges and its facts wrapped onto three to five lines. What does not fit is now cut, whole on hover; a narrow line drops the « Inline » badge and keeps the figures alone of the sub-runs pill.
- The runs lists and the dashboard's recent runs show a run's status as its icon alone, the word on hover, and the room goes to the names. A run waiting to start has an icon of its own instead of the spinner of a running one.
- The dashboard's recent runs, run total, running count and success rate count root runs only, so that a run that launches ten others counts once (#2774).
- A run's page shows its execution tree, updated live: every run below it, at every depth, with its status, its place on a common timeline, its duration and its own cost, each linking to its page, then their total cost (#2774). The runs launched through the MCP server are listed apart, outside the total. The usage card gives the cost of the run alone and with its sub-runs, and the breadcrumb of a sub-run names the runs above it.
- In a conversation, and in a run's Journal, the folded line of a run gives its duration, its number of tools and its number of sub-agents, and the runs launched by one message stand under one header that counts those finished (#2774).
- Opening a conversation reads the runs it shows, and the files they produced, in a few requests whatever their number, instead of two per run. A run that produced more than 100 files lists them all under its line.
- The « Runs » tab of the chat's side panel becomes « Agents »: the agents the conversation launched, each with its sub-agents under it, and what they cost together (#2774).
- The Info tab of the chat's side panel says what the conversation cost: the total, then the assistant's own calls, the agents it launched and their sub-agents. `GET /api/orgs/{orgId}/chat/sessions/{id}` returns the assistant's share as `cost` and `cost_pricing_status`.
- A child run its parent run cancelled, or whose parent ended, says so instead of « Annulé par l'utilisateur ». The run's Journal and a conversation show each notice of ended runs as a step naming them with their status, « Compteur · Complété ».
- An integration's page has a « Utilisation » tab, for whoever may configure the integration: its calls over the last 7, 30 or 90 days (count and failure rate beside the preceding period's, calling agents, median duration, calls per day), who makes them, which tools they use, and the access agents hold that no recorded call used. The count, the failure rate, a day, a caller or a tool opens the calls it counts, newest first: when, who called, which tool, how it ended in words, how long it took and on which connection, with filters kept in the address. A click on a call opens its detail on the right: its facts, then the arguments and the response of the agent's action it was made for, read from the run with the reader's own rights. In the run's Journal, a tool call's line opens that same detail in place of its raw entry. In « Tous les espaces », the tab adds up the spaces where the reader configures the integration, and names those of the integration it leaves out.
- In a transcript (the chat and a run's Journal), an activity made of reasoning alone, with no tool call, opens on its text in one click: the line under it that repeated its label, with a second disclosure, is gone.
- In a conversation, and in a run's Journal, a line an agent logs shows once: the `log` call that wrote it is no longer an action beside it. A call that failed still shows, and the run's Trace has them all.
- A call's detail (the chat and a run's Journal) shows every text block of the result. The HTTP status line of an `api_call` was hidden when the response body was JSON.
- Stopping a chat turn works whichever replica receives the request. With several replicas, a stop that reached another one than the turn's did nothing.
- The announcement of a run that finished after its turn is worded in the reader's language.
- A tab whose live connection died without a word reconnects and catches up: within 75 seconds, or as soon as it is shown again after longer than that. It stayed on what it last showed. A tab waiting to reconnect no longer finishes its wait, up to 30 seconds, once it is shown again or the network comes back.
- A package's version history no longer has a status column and filter: every version listed is published.
- The skills tab of the agent editor says, for each skill, whether it is loaded at the start of a run or on demand, how much it weighs, and what the loaded ones weigh together (#2763).
- In the chat, a file's name in an answer opens the file in the side panel (#2775): the exact name of one of the conversation's 100 most recent files, written as inline code, or a link to its `appfile://` address. When several files share the name, the most recent opens. An unknown name and a path stay plain text.
- What an agent writes is drawn as what the assistant writes, in a conversation with an agent and in a run's Journal: the text runs on instead of coming in blocks, and a file of the run it names opens in the side panel. Both keep the line breaks of the text, and a link to a page of the application opens a new tab.
- Asked where a run stands, the chat's assistant answers from its progress and that of the runs it launched (#2775). It used to read the run's status alone, and could not say what was done.
- The chat names every skill its model may use, however many there are (#2763). Past a fixed size, the list used to lose its descriptions, then every name. It now takes a share of the model's context window (2 %, at most 40,000 characters), and only descriptions are shortened.
- The chat keeps the instructions of the skills it loaded when a long conversation is summarized (#2763), and does not pick by itself a skill marked `disable-model-invocation`, which a pin or `/` still loads.
- A run's status has the same name everywhere: the chat, its side panel and the Journal use the words of the run pages, a run still waiting included. A call that was interrupted says so, instead of showing a failure with no reason.
- A model added from the OpenRouter search keeps its reasoning capability. Models added before stay stored without it: open the model in the organization's settings, tick **Reasoning** and save. Editing a model no longer stores a capability box nobody changed.
- The Tools tab's "Scopes requested at connection" shows what a new connection really requests: the required scopes and those of the default tools the organization does not block.
- A schedule's connection picker no longer offers, while the page loads, a connection the integration refuses as too broad.
- The OAuth connection window says when the account lacks identity information the integration requires, instead of a generic failure.
- The organization's OAuth client form shows its list of permissions.
- Emptying a field of an end user clears it, and removing a metadata row removes the key.
- Creating an organization stops the instance from showing `/claim`.
- A conversation is tied only to the spaces it uses: those it acts in, reads from, or whose entries a search returns. **Context of every space**, on by default, tied it from the first message to every space holding an integration or an agent, so it was listed under each of them and hidden once its author lost access to one. Ties already recorded stay.
- One click on a notification of any kind, no longer a failed run's alone, marks it read and opens what it is about: the run, the connection to repair, the connect dialog, the tools to review (#2814). An agent's message opens its run, with the message at its top. The notification's own page opens when that target is closed to the reader, or from the row's menu in the history.
- The bell counts and lists the notifications of every space the reader has a role in, whichever space is open, where it followed the open space (#2814). It lists the 20 latest, all or unread only. A row shows the package it is about, its kind, its space and the reason of a failure.
- « Moi ici » › « Notifications » keeps every notification of the organization, read or not, by day (#2814). It filters by kind and by unread, in the address, and a row's menu copies the link of what the notification is about for a colleague.
- The failures of one agent in one space hold one unread notification that counts them, with the cause of the latest, instead of one per run (#2814). Once it is read, the next failure starts a new one.
- A notification of tools to review names them, is refreshed by a new listing, and is marked read for everyone once none waits any more, whoever decided (#2814). Someone who decides in two organizations is asked by each for the same system integration.
- A model connection whose quota is exhausted says so in the settings, with the date it is tried again, and a run or a chat answer that fails for that reason names it instead of a rate limit (#1899). Suspending then resuming the connection tries it again at once.
- Asked again about an image attached a few messages earlier, the chat's assistant keeps the answers it gave about it and opens the image again when it needs to. It used to say that it had never seen the image, and took back correct answers. The same holds when the conversation moves to a model without vision, which keeps what the previous model read and says that it cannot view the image for the rest. An image left out because its message carried too many is now read too, instead of being declared unreadable.
- The filters of every list stay behind their **Filters** button until one presses it. They opened by themselves on the runs page, in an agent's runs and on an address already filtered, and took one to four lines above the list. The button counts what narrows the list, and **Reset** is now beside it.

## [1.0.0-beta.77] - 2026-12-21

### Operators

- Script `0073-org-tool-approvals.ts` runs with the new image, the platform stopped, **before the migrations** (#2695): drizzle `0135` drops `integration_tool_approvals.space_id`, the column the script reads, and is one-way (the beta.76 image reads that column: going back means restoring the dump). The script is needed when the database holds a space tool approval (`integration_tool_approvals.space_id IS NOT NULL`) or two unread `integration_tools_review` notices of one recipient for the same integration; its dry run prints both counts, and a database where both are 0 needs no `--apply`. `--apply` deletes, in one transaction, every space approval, whose tool then waits for the organization's review (fail closed; the organization's own approvals are untouched), and the repeated notices, the newest kept. After the `pg_dump`, on a Compose install holding the release's `docker-compose.yml` and `.env`: `docker compose stop appstrate`, then `docker compose run --rm --no-deps appstrate bun scripts/migration/0073-org-tool-approvals.ts` (dry run), the same command with `--apply`, then `docker compose up -d`; from a checkout, `set -a && . ./.env && set +a && bun scripts/migration/0073-org-tool-approvals.ts [--apply]`. Until it has run, `0135` applies nothing and the migrations fail with `<n> space tool approval(s) and <n> duplicate unread tool review notice(s) remain: run scripts/migration/0073-org-tool-approvals.ts --apply with this release (app stopped), then migrate again`: `docker compose up -d` exits on `service "migrate" didn't complete successfully: exit 1` (the message is in `docker compose logs migrate`), with the platform's container already replaced and not started, and a platform that migrates at boot fails its boot with the same message. On an upgrade, `appstrate install` recognises a migration's refusal that names a data script of the release: it keeps the new `docker-compose.yml` and `.env`, stops the `appstrate` service and prints these commands; before, it restored the previous files, with which the script cannot run (`scripts/migration/README.md`, "0073").
- Script `0071` declares `@appstrate/sandbox`, required, on every stored agent (#2646): a run now has the terminal and file tools and a workspace only when its agent declares it. On its first start the release applies its migrations, then refuses to boot while an agent manifest is left: run `0071-declare-sandbox.ts` with the platform environment loaded, as a dry run, read it, then with `--apply` (`set -a && . ./.env && set +a && bun scripts/migration/0071-declare-sandbox.ts [--apply]`), and start the platform again (staging applies it unattended). Once the release has served, nothing is rewritten again: agents created by the previous release during a rollback run on this database (not on the restored dump) keep their manifest at the re-upgrade. A rewritten published version keeps its stored archive, so its `manifest.json` in the version's file explorer does not show the sandbox; an export of it carries the rewritten manifest and loses its signature, so an importer with `AFPS_SIGNATURE_POLICY=required` refuses it and importing it where the same version exists answers `integrity_mismatch`. Details and rollback: `scripts/migration/README.md`, "0071".
- Script `0074` converts every stored conversation to the transcript the chat now writes (#2715): runs and chat turns share one store, `transcript_entries`, and nothing reads `chat_messages` or `run_logs` any more; both tables are kept, untouched, until the next release drops them. On its first start the release applies its migrations, then refuses to boot while a conversation is unconverted: run `0074-unified-transcript.ts` with the platform environment loaded, as a dry run, read it, then with `--apply` (`set -a && . ./.env && set +a && bun scripts/migration/0074-unified-transcript.ts [--apply]`), and start the platform again (staging applies it unattended). It commits by batches and resumes where an interrupted run stopped. Each converted entry keeps its message's date. A part the live chat would not write is dropped, and a part over 64 KiB (a person's message text, over 256 KiB) is bounded to a marker (permanent once `chat_messages` is dropped); the dry run and the apply report both, per conversation. A conversation it cannot convert is listed by session and message and keeps the boot refused until it is fixed or deleted by hand. A run's former log is not converted and is not deleted: its page shows its transcript, empty (the Journal reads empty) for a run that finished before the release, and the rows stay in `run_logs` for an operator who wants to export them before the next release. It applies the display rewrites of `0055`, `0061`, `0067` and `0072` to what it converts, so those need not run. Details and rollback: `scripts/migration/README.md`, "0074".
- An agent `0071` rewrites needs a sandbox: on an instance with no `SANDBOX_ADAPTER` (tier 0 included), every such agent is refused at launch with `409 sandbox_backend_missing`, and each of its enabled schedules fires a failed run, until the instance sets `SANDBOX_ADAPTER=docker` (Docker Engine 29.7.1 or newer, below) or the agent's author removes `@appstrate/sandbox` from it.
- **BREAKING (operators)**: a Compose install must take this release's `docker-compose.yml`, not only its `APPSTRATE_VERSION` (#2646). A file from an earlier release pulls the agent image (`appstrate-pi`), which this release no longer publishes, so `docker compose pull` fails, and it forwards neither `SANDBOX_ADAPTER` nor `RUNNER_IMAGE_PI`. `appstrate install --dir <dir>` rewrites the file; a hand-managed install replaces it with `examples/self-hosting/docker-compose.tier<N>.yml` of the release, or diffs against it. When the new release refuses to start on a pending data script such as `0071`, the installer keeps the new files (its migrations are applied), stops the `appstrate` service and prints the commands that run each script with the new image, then start the stack; before, it restored the previous files and the script could not be run with them.
- **BREAKING**: `RUN_ADAPTER` is renamed `SANDBOX_ADAPTER` and has no default (#2646). It names the backend that starts a run's sandbox: `docker`, or `firecracker` with its module. Unset or empty, the instance has no sandbox: the agent loop runs in the platform process, an agent with no local source runs, and a run that needs a sandbox (`@appstrate/sandbox` or another local-source integration) is refused at launch with `409 sandbox_backend_missing`, naming the variable, as is a connect login that needs a sidecar. A value no loaded module registers refuses boot. The shipped compose files pass it through with no fallback, so an existing installation must set `SANDBOX_ADAPTER=docker` (or `firecracker`) in its environment before the upgrade; nothing reads `RUN_ADAPTER` any more, and an `.env` still carrying it gets no backend. The `process` backend is removed: an instance without Docker or Firecracker runs only agents with no local source.
- An instance with no sandbox backend logs it once at boot (`No sandbox backend is configured (SANDBOX_ADAPTER is unset)`), at `warn`; `/health` keeps reporting it healthy, since it still runs every agent that needs no sandbox (#2646).
- Under `SANDBOX_ADAPTER=docker`, a platform that runs in a container whose Docker network it could not detect logs a warning at boot (#2646): unless that container uses the host network, no sandbox is reachable from it. Attach the platform to a user-defined network and leave its hostname as Docker sets it; the shipped compose files already do.
- **BREAKING**: the agent image is gone, and `PI_IMAGE` with it: the loop no longer runs in a container. `RUNNER_IMAGE_PI` (`ghcr.io/appstrate/appstrate-mcp-runner-pi`) names the runner image that serves `@appstrate/sandbox` (Pi's terminal and file tools, with `ripgrep` and `fd`); the platform pre-pulls it and keeps it warm. It replaces the agent image in the version contract: `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` must carry the same tag, and the platform's own version when all three are release versions, or boot fails; the shipped compose files set both from `${APPSTRATE_VERSION}`, so only a hand-pinned pair needs the same tag on both. `bun run docker:build:runtime` builds the pair (sidecar and `pi` runner) from one revision; `bun run docker:build:runners` builds the other runners.
- **BREAKING**: the CLI installer's `--run-adapter` flag and `APPSTRATE_RUN_ADAPTER` are renamed `--sandbox-adapter` and `APPSTRATE_SANDBOX_ADAPTER`; the old spellings are not recognised. On a Docker tier (1-3) the installer writes `SANDBOX_ADAPTER=docker` (or `firecracker`) to `.env`; on tier 0 it writes `SANDBOX_ADAPTER=docker` only when the operator names `docker`, writes nothing otherwise, and refuses `firecracker`. An upgrade that names no backend asks nothing and keeps the one the install runs: the `.env`'s `SANDBOX_ADAPTER` if set, else `firecracker` when its `MODULES` loads the `firecracker` module, else `docker`; pass `--sandbox-adapter` to change it. `appstrate doctor` reports the sandbox backend, or its absence and what that refuses.
- Variables no longer read: `RUN_ADAPTER` and `PI_IMAGE` (above), and the sidecar's `SIDECAR_API_CALL_CONCURRENCY`, `SIDECAR_LLM_FIRST_RESPONSE_TIMEOUT_MS` and `SIDECAR_LLM_STREAM_IDLE_TIMEOUT_MS` (#2646): the agent loop and its model calls run in the platform process, bounded by the platform's own `LLM_PROXY_*_TIMEOUT_MS`; remove them from your environment. `SIDECAR_MAX_REQUEST_BODY_BYTES` keeps its meaning and is now read by the platform, which serves `api_call`: keep it in the platform's environment. New: `RUN_LOOP_MAX_CONCURRENCY` (default `100`), the run loops one API process drives at once; a run past it waits `pending` in arrival order and fails once `RUN_BOOT_DEADLINE_SECONDS` has passed. Keep `BUN_CONFIG_MAX_HTTP_REQUESTS` above the sum of it and `CHAT_PI_MAX_CONCURRENCY`.
- Runs in flight at the deploy are not resumed (#2646): their loop runs in the platform process, so stopping the platform ends every run it hosts or queues as `failed` ("The platform stopped before this run finished. Please retry.") and stops its sandbox, and the next boot ends any run a crashed process left the same way. Drain the runs before stopping the platform, or relaunch those it ended.
- **BREAKING (operators)**: under `SANDBOX_ADAPTER=docker`, the Docker sandbox backend requires Docker Engine 29.7.1 or newer and refuses to initialise on any engine it has not found confining an archive to its destination (#2646): an engine older than 29.7 writes an archive entry through a link out of its destination, and 29.7.0 refuses that write. Check `docker version` on the host before upgrading. On such an engine the platform boots, logs `Sandbox backend initialize failed — retrying in background` with the engine's socket, version and what it did, and reports `/health` `degraded` (`checks.agents`). The image's `HEALTHCHECK` passes only on `healthy`, so the container is reported unhealthy, and an orchestrator that gates a deployment on health (Compose `service_healthy`, Coolify) counts the deployment as failed. A run whose required integration needs the sandbox (`@appstrate/sandbox` included) fails at its start with `Required integration '…' failed to start: The sandbox backend is not ready: its Docker engine has not met the platform's requirements. An administrator finds the detail in the platform's logs.` until the engine is upgraded; the background retry then accepts it without a restart. A platform that has accepted an engine keeps that verdict: replacing the engine under it requires restarting the platform.
- **BREAKING (operators)**: under `SANDBOX_ADAPTER=firecracker`, upgrade the `appstrate-runner` daemon in the same window as the platform (#2646). The runner protocol moves from 3 to 5, and the platform refuses a daemon of another version (`daemon speaks protocol 3, platform expects 5 — upgrade the older side`), and one whose guest artifacts come from another release; until both match, no run that needs a sandbox starts. On the runner host, update the CLI to the release first (`appstrate self-update`), then run `sudo appstrate runner update`: it installs the daemon of the CLI's version, pins `FIRECRACKER_ARTIFACTS_VERSION` in `/etc/appstrate-runner/env` to it and restarts the service.
- Under `SANDBOX_ADAPTER=firecracker`, a sandbox's `python3` and `pip` are now the Python venv the prompt describes, as under Docker: the bundled libraries (`pandas`, `openpyxl`, …) import and `pip install` needs no flag. Before, the microVM resolved the system interpreter, which has none of them and refuses `pip install` as externally managed. The fix ships in the guest rootfs, which `sudo appstrate runner update` installs with the release.
- An inline run or an imported agent gets the terminal and file tools only when its manifest declares `@appstrate/sandbox`. On the platform their names are prefixed by the integration (`appstrate_sandbox__bash`, `appstrate_sandbox__read`, …); a local `appstrate run` serves the sandbox with Pi's own tools and keeps their unprefixed names (`bash`, `read`, …). A prompt or a skill that names these tools should be reread.
- `appstrate.run.container_spawn` now measures a run's sandbox start (#2646), the loop itself starting in the platform: `error.type` is `boundary` when the backend could not start the sandbox, `workload` when it started but did not answer healthy, or the run was stopped meanwhile.
- New: `SANDBOX_EGRESS` (`open` by default, or `closed`), the operator's ceiling on the network of the code an agent runs in its sandbox (#2667). It is read from the platform's environment only; no manifest, prompt, launch parameter or schedule widens it. Under `closed`, `@appstrate/sandbox`'s runner gets no forward proxy, only the egress listener every integration without authorized destinations gets, which refuses every destination (`tunnel-refused`, `reason: "not-authorized"`, answered with `Proxy-Status: appstrate-sidecar; error=http_request_denied`), and its names resolve only through the sidecar's responder, which never forwards a query; HTTP, DNS and package registries then fail by policy, and only the agent's integrations reach the outside, on their unchanged paths. The platform prompt then tells the model, before its first turn, that the machine has no network and that no package can be installed, instead of offering `curl`, `git` and `pip install`. `PROXY_URL` stays the route and grants nothing. In `open` mode the forward proxy now logs each destination it opens to the sidecar's standard output (`forward proxy event`, `kind: tunnel-opened | request-forwarded`, `target: host:port`, never a path or a query): the inventory to read before switching, kept only where the sidecar container's logs are retained. No action is required: the default keeps today's behaviour. How to adopt it: the sandbox documentation, "Network policy".
- Drizzle `0137` adds `runs.sandbox_egress` (`open` or `closed`, NULL for a run whose sandbox runner requests no network; no backfill), the ceiling the run started under; its CHECK `runs_sandbox_egress_valid` is added `NOT VALID` and validated in the same migration, which scans `runs` under SHARE UPDATE EXCLUSIVE only (#2667).
- **BREAKING (operators)**: a run no longer chooses its egress route (#2666): it takes the instance's `PROXY_URL`, or none, and the release refuses to boot while a proxy, a proxy choice, a `proxies:*` grant or a proxy audit url is stored, naming script `0075` (`scripts/migration/README.md`, "0075"). No drizzle migration comes with this change:
  1. Before the deploy, dry-run `0075-retire-run-proxy-selection.ts` with the new release's image or checkout and the platform's environment, against the running release (`set -a && . ./.env && set +a && bun scripts/migration/0075-retire-run-proxy-selection.ts`; read-only; on an embedded database stop it first; with Compose, put the release's `docker-compose.yml` and `APPSTRATE_VERSION` in place first, since the previous image does not carry the script, and add `-e SYSTEM_PROXIES`). It lists the instance's `PROXY_URL` and `SYSTEM_PROXIES`, then per organization its custom proxies, its default, each agent's choice and each schedule override (enabled schedules flagged: they may depend on a fixed IP), the `proxies:*` grants and the proxy audit events recording a `url`, never a URL, host or credential.
  2. Choose the route: set `PROXY_URL` to an `http://` URL or leave it unset, and remove `SYSTEM_PROXIES`. Nothing promotes a tenant's proxy for you: as `PROXY_URL` it carries every organization's runs. A need of one site (a geolocation, a fixed IP) moves to the service that visits it, such as Firecrawl's proxy or location setting.
  3. Drain the runs, stop the platform, take a `pg_dump` (the stop and the dump `0073-org-tool-approvals.ts`, above, already ask for).
  4. Deploy, then run `0075 --apply` with the new image, after the release's migrations and before the platform serves: one transaction deleting the custom proxies, clearing the defaults, choices and schedule overrides, removing `proxies:read|write|delete` from keys, OAuth clients, consents, tokens, CLI tokens and space roles, and the `url` from those audit events (it may hold a proxy's credentials). Start the platform. A `deploy/` stack with `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data` (disposable data only) runs it in its `appstrate-data-scripts` service; the route of step 2 stays yours to choose.

  This change drops nothing, but the release is one-way (`0135`, above): what `--apply` cleared is only in the dump. The next release drops `org_proxies` and the selection columns, and `runs.proxy_label` with its values.

- **BREAKING (operators)**: `SYSTEM_PROXIES` is removed: the release does not read it, and the shipped compose files no longer forward it. Nothing of it is stored, so the boot refusal above does not cover it: an instance whose runs left through its default entry boots, and its runs then leave through `PROXY_URL`, or directly. The dry run of step 1 names the key; run it before the deploy on an instance that sets it.
- **BREAKING (operators)**: `PROXY_URL` is validated. Only `http://[user:pass@]host[:port]` is accepted (credentials percent-encoded; blank means none): an `https://` or `socks*://` value, port 0, a path, a query or a fragment now fails boot, with the reason and never the value, and a sandbox's sidecar applies the same rule at its start. Being `http://`, the proxy receives its credentials as `Proxy-Authorization: Basic` in clear: keep it on a network you trust. It carries a platform run's `api_call` / `api_upload`, which the platform sends, and the outbound HTTP and `CONNECT` traffic of the run's `@appstrate/sandbox` runner; the other local runners, remote MCP servers and model calls do not go through it (`docs/architecture/SIDECAR.md`, "Upstream egress proxy"). An `api_call` to a host listed in `EGRESS_ALLOW_INTERNAL_HOSTS` goes through it too. On the sandbox's path, which has no bypass list, the proxy resolves the target names, so it is the barrier against internal names (the sidecar still refuses a blocked IP literal or a name such as `localhost`). A proxy that fails fails the request it carried, never retried direct; a `407` is answered as the proxy's failure: the sandbox gets `502` (HTTP and `CONNECT`), `api_call` a transport failure (`upstream_unreachable`, naming the proxy's host and port). Another 4xx or 5xx refusing a `CONNECT` is relayed. The rest of the platform process is not governed by `PROXY_URL`: its `fetch` calls follow the standard proxy variables of its own environment (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`), if you set them. An `api_call` is one of that process's `fetch` calls: a host its `NO_PROXY` lists is called direct, so keep the hosts runs call out of it.

### Upgrade and client changes

- **BREAKING**: `GET /api/runs/{id}/logs` is removed (`404`), with its `RunLog` schema (#2715). A run is read through its transcript: `GET /api/runs/{id}/transcript` (`after` cursor, `limit` up to 1000) for the stored entries, `GET /api/realtime/transcript?runId=` for the live ones. The run page's Journal and Trace draw that transcript, and the Trace's JSON export is the transcript's entries. A reader who may not read the agent's content (no `agents:read` in the run's space, as for the run's `input`) is not given the run's system instructions nor its task message, and nobody is given a system agent's instructions; an inline run shows both.
- A chat message is stored as it was sent (#2715): the text of a `user` message is kept up to 256 KiB, the size a message is accepted at, where every other part of a transcript entry is bounded at 64 KiB. The model reads the entry as the store keeps it.
- A reader of a run's transcript who is not given its `user` message (no `agents:read` in the run's space, or a system agent's run) is not given its `compaction` steps either, on `GET /api/runs/{id}/transcript` and on the transcript stream (#2715): a compaction's summary restates the task.
- **BREAKING**: the run event streams carry no run log any more (#2715): `run_log` is gone from `GET /api/realtime/runs`, `GET /api/realtime/runs/{id}` and `GET /api/realtime/agents/{packageId}/runs` (with the `RealtimeRunLogEvent` schema), and their `verbose` query parameter is removed. A run's progress streams on `GET /api/realtime/transcript?runId=`.
- **BREAKING**: the chat API speaks the transcript, not AI SDK messages (#2715). `POST /api/orgs/{orgId}/chat` takes `{ id, message }` (`id` the conversation's, `chs_` and 32 lowercase hex digits as the dashboard mints it; `message` the new user message only, with its `id`) and answers `202` with the turn's id (`turn_id`), the new user entry's id (`user_entry_id`) and the `uploads` it resolved, instead of streaming the turn; the turn's entries stream on `GET /api/realtime/transcript?chat_session_id=` and page on `GET /api/orgs/{orgId}/chat/sessions/{id}/transcript` (`getChatSessionTranscript`, `after` cursor, `limit` up to 1000). `GET /api/orgs/{orgId}/chat/sessions/{id}` returns the session and its usage without `messages`, and `GET /api/orgs/{orgId}/chat/sessions/{id}/stream` (`resumeChatStream`) is removed (`404`).
- A run launched through the platform records what launched it (#2715): the run resource carries `origin_chat_session_id`, `origin_tool_call_id` and `origin_run_id`, `null` for a run launched otherwise.
- **BREAKING**: the routes only the agent container called are removed (`404`), since the agent loop runs in the platform (#2646): `GET /api/runs/{id}/workspace`, `GET` and `POST /api/runs/{id}/files`, `GET /api/runs/{id}/files/{name}`, `GET` and `POST /internal/mcp`, `GET /internal/oauth-token/{credentialId}`, `POST /internal/oauth-token/{credentialId}/refresh`, and `POST /internal/integration-credentials/{scope}/{name}/tools-observed`. A remote run (`appstrate run`) used none of them.
- A local integration's tools are checked by the platform itself (#2646): of what a run's sandbox reports, it keeps only the tools the agent's selection, the manifest's `hidden_tools`, the space's blocks and its approved definitions allow, as for a remote server's tools, and drops the others instead of trusting the sandbox to have applied them.
- `409 tool_definition_not_approved` on a remote tool call now says which of three cases refused it (#2646): the server lists the tool at a definition the space did not approve, no longer offers a tool under that name, or cut its tool list before reaching it. Nothing is sent in any of them, and the answer is the same on `POST /api/credential-proxy/tools/call` and on the MCP server's `call_integration_tool` and `describe`.
- On the MCP server, a tool holding an approval whose server's catalog cannot be read answers `503 tool_catalog_unavailable` (#2646), as the REST route does, instead of an unknown tool.
- A result the MCP server cut (an `api_call` body past its cap or the result's budget, a remote tool's result past 256 KiB) carries its sentence on what was cut under `_meta["dev.appstrate/result-note"]` (#2646).
- The dashboard's chat keeps a tool result too large for its model's context for the rest of the turn, and its assistant reads it in pieces with `read_resource` (#2646); the conversation stores the notice, never the result.
- A run carries `sandbox_egress` (`open`, `closed`, or `null` for a run whose agent declares no `@appstrate/sandbox`), the network ceiling the code it runs started under, shown in the run's details (#2667). Under `SANDBOX_EGRESS=closed`, `POST /api/runs/remote` (a local `appstrate run` reporting to the instance, the GitHub Action) answers `409 sandbox_egress_unenforceable` before creating anything for an agent that declares an integration running in a sandbox: it would run on the caller's machine, whose network the platform cannot restrict. An agent with none registers as before.
- **BREAKING**: a remote run (`appstrate run` executing an agent on the caller's host) states the run event protocol its runner speaks in the `Appstrate-Runner-Protocol` header, on `POST /api/runs/remote` and on every call to the run's sink (events, finalize, heartbeat, run MCP server). The platform refuses a missing or different version with `400 runner_protocol_mismatch`, on the launch before any run is created. **Every CLI released before this change is refused until it is updated with `appstrate self-update`** (#2711).
- A third-party tool's schemas reach a run without `pattern` or `patternProperties` (#2646): the agent loop validates a call's arguments in the platform process, where a pattern that backtracks exponentially would stall every run. A dropped `pattern` is restated in its schema's `description` (`Pattern: …`) for the model, and the server that declared it still enforces it; a call it refuses comes back as that server's error instead of a validation message from the loop. An `api_call` tool, the platform's own, keeps its schema as is.
- A run's connection to a remote MCP integration is retried on a transient fault (#2646): the server unresolved, unreachable or silent, or answering `5xx`, `408` or `429`. Four attempts at most, within the one connect deadline, with a jittered backoff capped at 1 s; they stop with the run, and a server that stays down fails the integration after about a second. A `401`, a `403`, any other `4xx` and a protocol error are not retried.
- After a remote MCP integration's session is reopened during a run, its tools are listed again: a tool whose definition changed since the run started, or that is no longer listed, is refused for the rest of the run (#2646).
- `publish_file` stops with the run or the turn that called it (#2646): a call cancelled while the file is read stores nothing.
- An image a tool returns is replaced by a short text in the conversation when its bytes are not PNG, JPEG, GIF or WebP, when its header cannot be read, or when it declares more than 25 million pixels (#2646). The agent loop decodes tool images in the platform process, where an image of a few hundred kilobytes declaring 11000 x 11000 pixels costs about ten seconds of CPU and several hundred megabytes.
- A tool call's arguments are truncated by the runner like its result (`TOOL_RESULT_BYTE_LIMIT`, with the same marker) (#2710).
- A package's content (the detail `GET /api/packages/{agents|skills|integrations}/{scope}/{name}`, its versions, `…/files`, `…/files/content`, `…/{version}/download`, a fork's source, the organization-level settings) is read wherever the caller holds the type's `read` in a space where the package is placed, whatever `X-Space-Id` names: a `viewer` of a team reads its agents from any space they reach. A caller with no such read gets `404`, as for an unknown id, so a `runner` without `agents:read` now gets `404` instead of `403` on the version and file routes, while the agent detail answers them its summary from any space when they hold `agents:run` where the agent is placed. `403` remains for a credential whose scopes lack the type's read (on the file, download and fork routes, any package read). A credential pinned to one space, or the chat's bearer, reads from the space it entered. The file routes answer `Vary: X-Org-Id` without `X-Space-Id` (#2689).
- **BREAKING**: `availability` on `AgentDetail` and `OrgPackageItemDetail` is nullable: `null` when the package is not placed in the space the detail was read from, where `AgentDetail.active` is `false`, and absent where it is placed but the caller lacks the type's `read` there; where it is not placed, `AgentDetail.input` carries no value (`values`, `organization.values`, `in_force`) and no `locked_fields` (#2689).
- A run reaches the tools an MCP server defines in MCP 2026-07-28 terms, such as an `outputSchema` whose root is not an object (`type: "array"`, `["null","object"]`, SEP-2106), where it failed at boot: the agent and its sidecar speak 2026-07-28 to each other, and a tool result whose only payload is `structuredContent` reaches the model as its JSON text. A listed tool a run cannot serve is left out and the run continues, what is wrong with it written to the run log (and to `appstrate run --local`'s output): an input schema the model cannot be given, its `properties` not an object or its `required` not an array of strings (`properties: []`, `required: null`), an `outputSchema` that does not compile, an invalid `x-mcp-header`, and on a server speaking the 2025 revision any other definition outside the MCP `Tool` schema (an `inputSchema` whose root is not `type: "object"`, an `outputSchema` that is not a JSON object, a `title` that is not text, …). The tool sync applies the same rule, so such a tool is never offered for approval. When the agent selected that tool by name, the run is marked degraded with the new reason `invalid_definition` in `runs.metadata.unavailable_tools[].reason`. On a server speaking 2026-07-28, one such `inputSchema` or `outputSchema` still makes the official MCP client refuse the server's whole tool list: that integration lists no tools and the run fails at boot, its error naming the entry at fault (#2722).
- **BREAKING**: `/api/mcp` on the 2025 revision: a `resources/read` of an `appfile://` or `skill://` URI the caller cannot read answers `-32602` with `data.uri`, as on 2026-07-28, instead of `-32002`; and a JSON-RPC error's `message` no longer starts with `MCP error <code>: ` (`Unknown tool: x`, not `MCP error -32602: Unknown tool: x`), as on 2026-07-28. The `read` tool's refusal of a `skill://` file whose injected draft changed loses the same prefix. Codes are unchanged (#2722).
- A run a conversation launched is no longer unread and writes no `run_failed` notification, whatever its agent (an inline run already was neither): its `unread` is `false` and it counts in no `unread_count`. The conversation shows its result, in the turn that waits for it or as the notice posted when it finishes with no turn generating, and is itself unread then. The agent's own `notify` message is still delivered.
- The account preference **Expand activity in progress** (formerly « Déplier l'activité pendant le tour », off by default) now decides every disclosure of work in progress, not only a chat reply's tools: a run launched from a conversation, a run nested in a run and a run's Journal stay folded on their status line while they work unless it is on. Before, a run was drawn open in flight whatever the preference said. The preference is shown without the chat module too.
- **BREAKING**: a run no longer chooses its egress route (#2666); it takes the instance's `PROXY_URL` (Operators, above). Removed: `GET`/`POST /api/proxies`, `PUT /api/proxies/default`, `PATCH`/`DELETE /api/proxies/{id}`, `POST /api/proxies/{id}/test` and `GET`/`PUT /api/agents/{scope}/{name}/proxy`; `proxyId` on the launch bodies (`POST /api/agents/{scope}/{name}/run`, `POST /api/runs/inline` and `/inline/validate`), on `PATCH /api/spaces/{id}/packages/{scope}/{name}` and `PATCH /api/org-packages/{scope}/{name}/settings`, and in the space package, `run-config` and settings reads; `proxy_id_override` on schedules; `proxy_label` on runs; the permissions `proxies:read`, `proxies:write` and `proxies:delete`, API-key and OAuth scopes included. A request still sending one of the removed fields answers a validation error. `credential-proxy:*` and `llm-proxy:call` are unchanged.
- An organization can enforce its default OAuth client for an integration auth (#2536): `PUT /api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/enforcement` `{ enforced }` (`org-integrations:configure`, audited as `integration.default_client.enforcement_set`; `409 oauth_client_default_missing` without a default). While enforced, every new connection and reconnection in every space goes through the organization default; a space's choice of a default (`client_ref: null` still drops one), a `client_ref` naming another client on `connect/oauth2` and `connect/session`, the callback of a connect started through another client, and registering a client that does not reach every team space answer `409 oauth_client_enforced`. The enforcement follows the default when another client becomes it and ends when the organization is left without one. Space choices are kept and apply again once released; connections other clients minted are left as they are. The client lists carry `default_enforced`. Drizzle `0138` adds `integration_oauth_clients.default_enforced`; no data script.
- **BREAKING**: the organization's client list (`GET /api/org-integrations/{scope}/{name}/auths/{authKey}/clients`) names the spaces holding a default client of their own as `overrides` (`[{ id, name, value, can_reset }]`, `value` the chosen `client_ref`), the shape every organization setting lists its overriding spaces in; a client no longer carries `default_in_space_ids`. `POST /api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/reset` `{ space_ids }` (`org-integrations:configure`, a user credential unconfined to spaces) drops the named spaces' choices in one transaction, refused whole as the other resets (`404` for a space the caller does not see, `403` without `integrations:configure` there), each space audited `integration.default_client.set` with `clientRef: null`; allowed while the default is enforced. « Tous les espaces » shows them under the organization's default client (« Réécrit dans N espaces », « Choix ignorés dans N espaces » while enforced) with « Rétablir ».
- **BREAKING**: the CLI's `appstrate run --proxy` and `APPSTRATE_PROXY` are removed. A platform run takes the instance's route; a run executed locally leaves from your host, as before. `appstrate models --proxy-only` is unchanged.

### Dashboard

- The OAuth clients of an integration carry a switch under the organization's default, « Imposer ce client à tous les espaces », for who manages the organization's clients (#2536). Switching it on asks for confirmation with the number of spaces that chose another client and of connections another client made; a space's default field then reads as text, with the reason, and the connect dialog offers no other client.
- The organization's « Proxies » settings page, the agent's « Proxy » section, the proxy choice of a launch and of a schedule, and the proxy shown on a run are gone: runs take the instance's route (#2666).

## [1.0.0-beta.76] - 2026-12-15

### Operators

Upgrading applies drizzle `0132` to `0134`. `0132` is one-way: it renames `integration_org_defaults` to `space_integration_defaults`, which the beta.75 image reads by its old name, so going back to beta.75 means restoring the dump of step 1 (and SQL or BI reading the table by its old name must be updated). `0134` is one-way too: it drops `integration_oauth_clients.space_id` and its foreign key, and refuses to apply while a client still holds a space, naming script `0070` at tag `v1.0.0-beta.75`. **Upgrade floor: `v1.0.0-beta.75`**, with its data scripts run (`0069` before its migrations, `0070` after): scripts `0069` and `0070` are deleted, with the beta.75 boot guard that refused to start until `0070` had run, and so are `0032`, `0033` and `0036`, which read `integration_org_defaults` (their code is at tag `v1.0.0-beta.75`). What each migration does and how to roll back: `scripts/migration/README.md`, "drizzle 0132 to 0134".

1. Drain the runs, stop the platform, take a `pg_dump` and verify it.
2. Start the new image: it applies `0132` to `0134`, then starts. Below the floor, `0134` refuses and names the script and the tag to run first.
3. After the release, while the platform runs, run `0072-chat-run-notice-links.ts`, dry run then `--apply` (`set -a && . ./.env && set +a && bun scripts/migration/0072-chat-run-notice-links.ts [--apply]`). Display only, not a boot guard: until it has run, the run link of a chat notice posted before the upgrade (a run that finished after the turn that launched it) opens the not-found page, the dashboard's addresses having moved to `/o/<org>/…`. A notice whose run no longer exists keeps its link and is counted (`scripts/migration/README.md`, "0072").

- Drizzle `0132` creates `org_integration_pins` and `org_integration_defaults` (the organization's level of an agent's connections and of an integration's default connections) and renames `integration_org_defaults` to `space_integration_defaults`. DDL only.
- Drizzle `0133` adds the nullable `integration_connections.reconnected_at` (no backfill: `NULL` means no reconnection recorded).
- Boot installs a fourth NOTIFY channel, `credential_revoked` (triggers on `session` and `api_keys`), with the others; a failure to install the NOTIFY triggers now stops the boot instead of being logged (#2665).
- During a graceful shutdown, the requests an in-flight run needs (its LLM proxy calls, events and finalize) pass the shutdown gate while every other write is refused with `503 shutting_down`, so a drain no longer starves the runs it waits for. A reaper stops the containers, network and volume of a run that finished more than 60 seconds ago, at boot and every 60 seconds, so a run that finished after an API restart no longer leaks its sidecar (#2647).
- Once shutdown begins, `GET /health` answers `503` with `{ "status": "draining" }` and `Retry-After: 5`, so a load balancer stops routing to a draining replica (below, Upgrade and client changes).

### Upgrade and client changes

- `GET /api/orgs/{orgId}/realtime[?channels=…][&view_as=…]` streams the `run_update` and `chat_session_update` frames of every space of the organization the caller reads, each judged by its own space's grants. Dashboard session cookie only: an API key, a bearer or an internal MCP dispatch is refused with `401`, a signed-in user who is not a member with `403` (#2656).
- `GET /api/realtime/changes` streams the change feed of the signed-in user, every organization they belong to: `resource_change` frames (`{ type, orgId, operation, ids }`: a hint that reads of `type`, a connection or a notification, may have moved; `operation` is `INSERT`, `UPDATE` or `DELETE`; `ids` is `null` past 100), and `request_done` frames. Dashboard session cookie only. Every mutating request of a session answers `Appstrate-Echo: request_done` (exposed in CORS) and announces its end on that feed, so a tab can tell its own writes from another's (#2665).
- The realtime streams end when the access they were opened with may have changed: a space stream (`/api/realtime/runs`, `/runs/{id}`, `/agents/{packageId}/runs`) and the organization stream on a grant or membership change of the caller; every stream, the change feed included, when the API key it was opened with is revoked, deleted or expires, or when the session signs out, is revoked or expires; and every stream when the server lost its database notifications for a moment. Reconnect: the access is checked again, and a reconnection whose credential or access is gone is refused (`401`, `403`). Nothing is replayed: refetch what the stream patches.
- The first `ping` of every realtime stream carries an SSE `retry:` of 1 to 5 seconds, drawn per stream: wait that long before reconnecting (`EventSource` does on its own). A browser `EventSource` refused at reconnection closes for good: reopen it when its `readyState` turns `CLOSED`.
- One user (their sessions together) or one API key holds at most 64 open realtime streams per server, every stream kind counted; one more is refused with `429 too_many_streams` and `Retry-After`.
- The OpenAPI document publishes the `data` of every realtime event as JSON Schema: `x-sse-events` of each stream's `text/event-stream` response maps each event name to a `Realtime…Event` component (`#/components/schemas/RealtimeRunUpdateEvent`, …), generated from the schemas the server validates its frames with.
- **BREAKING**: once shutdown begins, `GET /health` answers `503` with `{ "status": "draining", "version": … }` and `Retry-After: 5`, the shape it already had while `starting`, which the spec now documents too. A client parsing the 503 body must accept both. The `503 shutting_down` refusal of writes during the drain carries `Connection: close`.
- An agent's connections (`GET`, `PUT`, `DELETE /api/org-integrations/{scope}/{name}/pins/{agentPackageId}`) and an integration's default connections (`…/default`) have an organization level, set under « Tous les espaces » with `org-integrations:configure` and an org-wide credential. A team space uses its own value when it sets one, else the organization's; a personal space never inherits. The reads answer the organization's value (`connection_ids: null` when it sets none), the team spaces setting their own and the connections it may name; writes answer the same plus `schedules_disabled_count`. `POST …/pins/{agentPackageId}/reset` and `POST …/default/reset` (`{ "space_ids": [...] }`) delete those spaces' own value, all or nothing. An open pin against an enforced default is refused with `409 connection_additions_conflict` at either level. The space reads (`GET /api/integrations/{packageId}/default`, `…/pins`) carry the required `level` and `organization` of what is in force; `DELETE` of a space's own default or pin returns the team space to the organization's, and answers `409 connection_additions_conflict` when that one would be open to additions against an enforced default there (#2653).
- **BREAKING**: the operationIds of a space's connection governance carry `Space`: `listIntegrationPins` → `listSpaceIntegrationPins`, `upsertIntegrationPin` → `upsertSpaceIntegrationPin`, `deleteIntegrationPin` → `deleteSpaceIntegrationPin`, `getIntegrationOrgDefault` → `getSpaceIntegrationDefault`, `upsertIntegrationOrgDefault` → `upsertSpaceIntegrationDefault`, `deleteIntegrationOrgDefault` → `deleteSpaceIntegrationDefault`. Paths and bodies are unchanged; a generated client or an MCP `invoke_operation` call naming the old ids must be updated. `GET /api/integrations/{packageId}/default` still answers `204` when none is in force.
- Each integration a run bound under an admin pin or a default records which level imposed it: `connections_used[].level` on run reads, and `resolution.level` in connection readiness, is `space` (the space's own pin or default) or `organization` (the organization's, inherited by a team space); `null` on other sources and on runs recorded before the upgrade. Connection lists (`GET /api/integrations/{packageId}/connections`, `GET /api/me/connections`) carry `locked_by_level` (`space` | `organization` | `null`) beside `locked_by`, which is unchanged.
- `409 connection_pinned` names the setting to edit, as RFC 9457 extension members: `layer` (`admin_pin` | `org_default`), `level` (`space` | `organization`), `spaceId` and, for a pin, `agent_package_id`; `detail` names the level. The spec declares them as `ConnectionPinnedProblem`.
- The organization's own pin and default writes are audited under their own names: `integration.organization_pin.upserted` / `deleted` (resource `integration_organization_pin`) and `integration.organization_default.upserted` / `deleted` (resource `integration_organization_default`), with no space id. A space's own writes and the organization's resets keep `integration.pin.*` and `integration.org_default.*`.
- A connection carries when it was connected and last used: `reconnected_at` (nullable, required on the 7 connection responses: the last reconnection, `null` if none was recorded) and `lastUsedAt` (the newest call of the connection's journal, absent unless the caller owns it or governs the space it was used in). `createdAt` and the account list's `connected_at` are documented as the same instant, which a reconnection keeps (#2673).
- **BREAKING** (modules, spec readers): `x-appstrate-space.default` is a structure instead of a token: `{ "personal": "first" | "fallback", "when"?: { "field": "<dotted path>", "absent": true } | { "field": "…", "equals": "…" } }`. The tokens map as `"personal"` → `{ "personal": "first" }` and `"personal_for_inline_source"` → `{ "personal": "first", "when": { "field": "source.kind", "equals": "inline" } }`. A module still declaring a string is refused at registration; MCP `describe` returns the new shape in `space_rule`.
- `GET /api/orgs/{orgId}/schedules/{id}` and `GET /api/orgs/{orgId}/files/{id}` read one schedule or one file in whichever space of the organization holds it, with the body of their single-space twins (`GET /api/schedules/{id}`, `GET /api/files/{id}`), as runs and notifications already did. Both are read-only: a schedule's edit and a file's content, deletion and keep stay on the single-space routes, in the space the resource names (#2652).
- **BREAKING**: the detail of a skill or an integration (`GET /api/packages/{skills|integrations}/{scope}/{name}`, and the body its writes echo) names the packages declaring it under `dependents`, each `{ id, display_name, type }` with `type` the package type (`agent`, `skill`, `integration`). It was `agents`, without a type, though it already listed every package of the organization declaring it, skills included; `agents` is no longer emitted. The list is the one a deletion is refused on (`409 in_use`), whatever the caller may read; the index's `used_by_agents` counts the agents among them (#2654).
- `GET /api/library` and `GET /api/spaces/{id}/library` rows carry `used_by_agents` (how many distinct agents of the organization declare the package as a dependency; a deletion stays refused with `409 in_use` while any package declares it), `icon` (an integration's manifest `icon`, `null` otherwise) and `source_kind` (an integration's `source.kind`, `null` otherwise) (#2652).
- **BREAKING**: a personal space's name is fixed. `PATCH /api/spaces/{id}` on a personal space refuses every field, `name` included, with `409 personal_space_immutable` (an empty body still answers 200 and writes nothing); the dashboard names a personal space in its reader's own words, so the stored name was never shown. Its « Espace de travail › Général » page is gone, like its Membres and Clés API pages.
- **BREAKING**: `POST /api/spaces/{id}/convert-to-team` requires a body `{ "name": "…" }`, the team space's name (1 to 100 characters, as on create), written with the conversion; a request without it is a `400`. The organization's Espaces page asks for it in the conversion dialog.
- **BREAKING** (generated clients): the code lists of responses are extensible, declared with `x-extensible-enum` instead of `enum`: `warnings[].code` (run and schedule launches, readiness, activations, MCP discovery, server sync), `errors[].code` of readiness and of the missing-connection `409`, `integrations_unbound[].code`, `model_error.reason`, a readiness item's `resolution.error_code` and `proxy_connection.status`. A new value may appear in any release: accept any string and handle an unknown one without failing. A client generated from the spec now types these fields as open strings.
- Every authenticated operation documents its `401` (`#/components/responses/Unauthorized`); `GET /api/auth/get-session`, the MCP discovery metadata and the device-authorization `/activate` pages declare `security: []`.
- An organization slug with the shape of an organization id (a UUID) is refused with `400 slug_reserved`, on creation and on rename.
- `PUT /api/packages/{scope}/{name}/home` and `PUT …/access` document the order in which a package's owner, access and activations are written together, and what a refused step leaves standing.
- On the organization MCP endpoint (`/api/mcp/o/{org}`), when nothing designates a space (one reachable space, or the conversation's origin space), `initiateIntegrationConnect`, `initiateIntegrationOAuth` and `importIntegrationConnection` without `connection_id`, and `getIntegration`, act in the caller's personal space instead of refusing with `missing_argument` on `space_id`; a refusal there is returned as is, no other space is tried. A designated space still wins, an explicit `space_id` still decides, and a reconnect (`connection_id` given) still asks (#2662).
- `@appstrate/clickup-mcp` 1.2.9 matches ClickUp's remote MCP server again: it declares the eight ClickUp Brain tools the server now exposes (`clickup_ask_brain`, `clickup_get_brain_response`, `clickup_get_brain_controls`, `clickup_prepare_brain_upload`, `clickup_get_brain_upload`, `clickup_get_brain_upload_part`, `clickup_complete_brain_upload`, `clickup_cancel_brain_upload`) and three more (`clickup_get_space`, `clickup_get_personal_priorities`, `clickup_update_personal_priorities`), all in `default_tools` since none deletes anything, and drops `clickup_get_profile`, which the server no longer lists. An agent that named `clickup_get_profile` in its tool selection no longer gets it (#2630, #2680).
- Integration discovery from an MCP URL (`POST /api/integrations/discover`) looks up the server's OAuth Protected Resource Metadata (RFC 9728) even when the server answers the handshake and `tools/list` without a Bearer challenge. Only a document whose `resource` is the URL itself counts; the server is then proposed with the OAuth auth its metadata describes, marked `detected` and required as on a challenge, with an `authentication_from_metadata` warning saying how to make its connection optional (below), which the proposal never does, and an authorization server that cannot be read answers `502`. An OAuth auth for a pre-registered client declares the metadata's `resource`, the RFC 8707 audience its connect requests. An open server publishing no metadata is proposed without `auths`, with an `authentication_not_detected` warning (#2657).
- Integration discovery from an MCP URL (`POST /api/integrations/discover`) bounds every auth it proposes for a Streamable HTTP server to the endpoint itself: `authorized_uris` is that URL alone, query included, instead of `https://<origin>/**`, so the credential reaches no other address of the server's origin and an `api_call` on that auth reaches nothing. An SSE server keeps `https://<origin>/**`, since it names the endpoint its messages go to, and so does an endpoint whose URL holds a `*`, which `authorized_uris` reads as a wildcard. `source.remote.url` is the URL as WHATWG serialises it (lower-case host, default port, userinfo and fragment dropped), or, when the probe is redirected within the URL's origin (`/mcp` → `/mcp/`), the endpoint it reached; a redirect to another origin keeps the URL typed. RFC 9728 metadata is judged against the endpoint that answered, not the URL typed, and `existing` lists the integrations at either. It no longer lists `offline_access` among an auth's scopes, which connect requests itself whenever the authorization server lists it. The review step of the « From an MCP URL » wizard shows where each auth's credential goes (an origin-wide bound as a warning) and lets the user untick the permissions an oauth2 auth requests. Integrations already created keep their bound (#2657).
- A remote MCP integration can make its connection optional with `_meta["dev.appstrate/connection"] = { "requirement": "optional" }` (`{ "requirement": "required" }` says it cannot serve a run without one; the released per-auth `_meta["dev.appstrate/auth"].required: true` still reads as `required`, and `auths[].required` is true on every auth when the integration's requirement is `required`), accepted only on a remote source declaring auths, none of them `required`, whose URL renders without a connection. With no connection in reach, its server is called without a credential, unless the agent selects only `api_call`/`api_upload` tools: on a tool call (REST and MCP `call_integration_tool`), a listing, a server sync and in a run, whose launch warns `integration_served_without_connection`. Outside a run, a call the server refuses with `401`, or `403` and `error="insufficient_scope"`, answers `502 upstream_connection_required` with the connect link, its `required_scopes` adding the challenge's `scope` values the auth's `scope_catalog` declares. The connection verdict reads `optional`; `api_call` always needs a connection; a local CLI run reports such an integration unavailable, and a run registered with `POST /api/runs/remote`, whose runner calls no server without a credential, answers it `not_connected` as any integration with nothing in reach: a 409 when required, a launch warning otherwise (#2657).
- **BREAKING**: a remote MCP server answering `401`, or `403` with `error="insufficient_scope"`, to an integration that declares no authentication fails with `502 upstream_authentication_required` (with `upstream_status`) instead of `502 bad_gateway` (a bare `403` stays `bad_gateway`), on a tool call (REST and MCP `call_integration_tool`), a listing (`unlisted`), a server sync and a tool-snapshot refresh (#2657).

### Dashboard

- The dashboard opens one organization stream per tab (`GET /api/orgs/{orgId}/realtime`) instead of a stream in the last visited space plus one per read space, and no longer polls the lists under « Tous les espaces »: each run frame invalidates the lists of its own space and the lists spanning spaces (#2656).
- **BREAKING**: every page's address names what it shows, at one of four levels, each drawn in its own shell under one shared header (#2652):
  - Instance, no organization: sign-in, invitations, `/onboarding/create`;
  - Account, `/account/<page>`: general, appearance, security, your connections and your apps, in every organization;
  - Organization, `/o/<org>/…`: the catalogue (`/o/<org>/catalogue/<type>`), a package's sheet (`/o/<org>/packages/@<scope>/<name>`), the organization's settings (`/o/<org>/settings/<page>`) and « Moi ici » (`/o/<org>/me/<page>`);
  - Work, `/o/<org>/s/<space>/…`: the Studio and the chat (`…/chat[/<conversation>]`), `<space>` being a space id or `all` for « Tous les espaces ».
- The former addresses (`/agents…`, `/catalogue…`, `/org-settings/…`, `/workspace-settings/…`, `/preferences/…`, `/chat/…`) show the not-found page, with no redirect: bookmarks and links saved before the upgrade must be updated. `/` still opens your last organization. `<org>` is the organization's slug or its id: the dashboard shows the slug and replaces an id by it, and the links the platform stores or sends (a chat run notice, a billing email, a payment page's return) name the id, so renaming the slug breaks only an address saved by hand with the old one.
- A package has a sheet, for the whole organization: Aperçu, Définition, Fichiers, Versions, Utilisé par (a skill's, an integration's: the agents declaring it, then the other packages declaring it, each opening its own sheet), and the actions on the package itself (access, versions, duplicate, download, use an integration in an agent, delete; « Lancer dans… » for an agent). What it does in a space stays on its Studio page, whose Actions menu opens with « Voir le package » (to the sheet): an agent's Aperçu · Runs · Mémoire · Configuration, an integration's Aperçu · Connexions · Configuration, a skill's Aperçu. Activating a package in spaces goes through « Gérer l'accès… ».
- A skill has a Studio page, `/o/<org>/s/<space>/skills/@<scope>/<name>`, which its row in « Skills » opens: its description with « Voir le package », whether it is active in the space and what that offers the space's chat and MCP clients, and « Activer » / « Désactiver » in its Actions menu. The agents that use a skill are on its sheet, under « Utilisé par ».
- On a phone the catalogue opens on its list of kinds (with counts), as the settings open on their sections, and a kind's page leads back to it; the row of kind chips is gone.
- The Work sidebar and the Account and Organization rail share one width, resizable from `md` up (200–360 px, remembered per browser, double-click to reset).
- The « À partir d'une URL MCP » review step warns when no authentication was detected, pointing to « Continuer en configuration manuelle ». When the authentication comes from the server's metadata though the server answered without a credential, it offers « Se connecter seulement si nécessaire », unchecked by default, which, checked, makes the connection optional; the connect step then offers « Continuer sans compte », and a run using such an integration without a connection says so in its launch toast (#2657).
- Preferences are split: what concerns you in every organization is in Account (« Compte »); what concerns you in one organization is in « Paramètres › Moi ici » (« Mon accès », « Applications », « Mes clés de modèles »). « Mon accès » left the organization and space switcher.
- A connection locked by the organization's pin or default says so (« Épinglée par l'organisation », « Défaut de l'organisation »), in the connection row, the agent connection picker and the `409 connection_pinned` message; a member holding `org-integrations:configure` gets a link to the organization's connection rules in « Tous les espaces ».
- On a team space's integration page, the default-account line says when the organization imposes the account (« Compte imposé par l'organisation ») and, for a member holding `org-integrations:configure`, links to the organization's connection rules in « Tous les espaces »; a run's connections and the connection picker's warnings also name the organization's pins and defaults.
- Every realtime stream of the dashboard and the chat reconnects through one client that honours the stream's `retry:` hint and a `429`'s `Retry-After`, and refetches what it patches after a gap; the run page and the chat no longer use a native `EventSource`.
- **Account › Mes connexions** and the integration page's connection table show when each connection was connected (or last reconnected) and last used (#2673).

### Development

- `bun run check` fails when `apps/api/src/openapi/baseline.json` differs at all from the generated spec (regenerate it with `bun run openapi:baseline`), not only on a breaking change. CI's Check job reports in its summary the API changes since the newest `v*` tag, and `bun run release:breaking` prints the same list for the release rehearsal.

### Erratum (beta.75)

- The beta.75 notes say `*.access_changed` counts the personal spaces a change enters under `after.personalSpacesEntered`. Only `personalSpacesLeft` is written; a personal space entered records its own `space_entered` in that space.
- They say the share doors no longer write `integration.connection.share_removed`. True of the doors; the platform's own withdrawals (a space deleted, an owner who lost access, a member leaving the organization) still write it, with a `reason`.

## [1.0.0-beta.75] - 2026-12-10

### Operators

Upgrading applies drizzle `0126` to `0131`. `0128` is one-way: once it has applied, going back to beta.74 means restoring the dump of step 1. **Upgrade floor: `v1.0.0-beta.74`**, with its data scripts run: scripts `0041`, `0043`, `0044`, `0045`, `0051`, `0059` and `0065` are deleted (the code that ran is at tag `v1.0.0-beta.74`; `0069` runs `0051`'s one statement), and the boot guards of `0011`, `0044`, `0058`, `0059`, `0060`, `0063`, `0064` and `0065` are removed. What each script does, what `0128` refuses and how to roll back: `scripts/migration/README.md`, the Detail sections of `0069` and `0070`.

1. Drain the runs, stop the platform, take a `pg_dump` and verify it.
2. With the new image, before the migrations (the database is still at `0125`): run `0069-prepare-space-reach.ts` on every database, as a dry run, read it, then with `--apply` (`set -a && . ./.env && set +a && bun scripts/migration/0069-prepare-space-reach.ts [--apply]`). Below the floor, `0069` and drizzle `0128` both refuse first, naming the floor, and write nothing: bring the database to `v1.0.0-beta.74` with its data scripts first. Otherwise `0128` applies nothing while `0069` has work left, and its refusal names the script: run `0069`, then boot again (where the database stays, and why never to restart beta.74: `scripts/migration/README.md`, "0069").
3. Apply the migrations (start the platform: it applies them, then refuses to boot while `0070` has work left), then run `0070-settle-space-reach.ts`, dry run then `--apply`, and start the platform. Staging's `appstrate-data-scripts` service applies `0070` unattended.
4. After the release, while the platform runs, run the three scripts that fix display and scope-set deletion, none a boot guard: `0068-settle-connection-request-recipients.ts --apply`, `0066-integration-tools-review-notice-name.sql` (`psql -f`), then `0067-chat-resume-metadata.ts --apply`. Until `0068` has run, a recipient already covered by a connection before the upgrade shows as pending and the scope set of their request cannot be deleted. Until `0067` has run, an old chat conversation shows the resume sentinel as text instead of its resume notice.

- Drizzle `0126` rewrites the `client_id` of every row adopting a platform OAuth client from `''` to `NULL`, then re-states `ioc_system_xor_own`. It adds a shape CHECK on `space_packages.oauth_client_defaults` (an object of strings), `last_refresh_error` and `last_refresh_error_at` on `integration_oauth_clients`, `fulfilled_at` on `connection_request_recipients`, one unread `credential_needs_reconnection` notice per recipient and connection, `suspended_at` and `suspended_by` on `model_provider_credentials`, and `runs.model_connection_label`.
- Drizzle `0128` drops `org_package_offers.mode` and `0131` the axis columns it added: the row's presence is the offer, to every team space; both released modes reached every space, so no row is rewritten, and `available` (placed, off until a space switched it on) has no image under the rule that an offer places and activates. `0128` renames `integration_connections.share_all_spaces` to `all_team_spaces` (with its CHECK). It also gives every OAuth client a reach (#2578): the boolean `all_team_spaces` joins `integration_oauth_clients`, and the new `integration_oauth_client_spaces` holds the team spaces chosen one by one. A client has no home of its own: it reaches its integration's home (`packages.home_space_id`). An org-tier client reaches every team space; a space client keeps its former `space_id` (used by no code, set NULL by `0070`, dropped by the next release) until `0070` turns it into reach (below). CHECKs keep the organization default and auto-provisioned clients reaching every space. Deleting a space touches no client. Scripts `0069` (before `0128`) and `0070` (after it, before the platform serves) settle the data it reshapes; what each does, the unattended `appstrate-data-scripts` case and the rollback: `scripts/migration/README.md`, "0069" and "0070".
- Script `0070` settles each former space-tier OAuth client (`space_id` X): it reaches X when X is a team space other than its integration's home (a chosen space) and its integration's home, which a client of another space did not serve before. A client of a former personal space reaches only its integration's home, and a platform integration's home is none: such a client reaches no space. It is then governed by its integration's governor: `integrations:configure` in the integration's home, `org-integrations:configure` for a system integration, not whoever governed X. `0070`'s dry run lists the personal-tier clients (id, integration, auth, former space): widen each (`PUT …/oauth-clients/{clientId}/access`) or delete it; narrow or delete any other client the same way if its settled reach is not wanted. Moving an integration's home (`PUT /api/packages/{scope}/{name}/home`) carries its clients and can answer `409 connection_pinned` (Changed, below).
- Manifest write paths no longer refuse `auths.<key>.default_scopes`: every stored manifest was renamed by beta.74's script `0063`, so the key, which nothing reads, is stored as any unknown field.
- The `dompurify` root override is replaced by a dated accepted advisory: `monaco-editor` loads its own vendored copy and never sets `SAFE_FOR_TEMPLATES`.

- Drizzle `0127` adds `space_packages.run_size` (NULL = the default size) under the CHECK `space_packages_run_size_valid`; `0129` creates `org_package_settings`, one row per (organization, package) holding the organization-level settings of a package (below).
- Drizzle `0130` drops `integration_connections.shared_space_ids` and its two CHECKs (`integration_connections_end_user_not_shared`, `integration_connections_space_shares_own`): shares live in `integration_connection_shares`, and the column was read only by script `0044`. It refuses to apply, applying nothing, while a connection still holds an entry there: run `0044 --apply` from tag `v1.0.0-beta.74`, then migrate again. It also adds `runs.run_size` (NULL = not recorded; the CHECK `runs_run_size_valid` is added `NOT VALID` and validated in the same migration, which scans `runs` under SHARE UPDATE EXCLUSIVE only) and the value `connection_out_of_client_reach` of the enum `schedule_disabled_reason`.
- **BREAKING**: `PLATFORM_RUN_LIMITS.agent_memory_ceiling_mb` and `agent_cpu_ceiling` are removed. The object is strict, so an instance still setting either fails at boot: replace them with `max_run_size` (`s`, `m`, `l` or `xl`, default `m`). A run's memory and CPU are now a run size, set per agent and per space: `s` 1 GiB / 1 vCPU, `m` 2 GiB / 2 vCPU, `l` 4 GiB / 2 vCPU, `xl` 8 GiB / 4 vCPU. The default allocation moves from 1536 MiB to 2048 MiB with 2 vCPU (`m`): on a Docker host with 1 vCPU, set `max_run_size: s`. A size stored above a ceiling later lowered runs at the ceiling (`docs/guides/configuring-run-sizes.md`, #2585).

### Upgrade and client changes

- **BREAKING**: the access of a package to its organization is one atomic door, and the offer names its reach on one boolean axis (#2569, #2606). `PUT /api/packages/{scope}/{name}/access` (operationId `setPackageAccess`) replaces `PUT` and `DELETE …/org-offer`, which no longer exist (`404`). The strict body is the whole access, every field required: `{ "all_team_spaces": boolean, "space_ids": string[] }` (every team space, current and future; the team spaces chosen one by one, never the home; a personal space in `space_ids` is `400 validation_failed` on `space_ids[i]`, coded `personal_space`). A missing or unknown field (`org_offer`, `mode`, `available`) is a `400`, and so is `all_team_spaces: true` with a non-empty `space_ids`: the team axis covers every team space, so it stands alone (as in GitHub's `all|selected` visibility) and turning it on empties the list: every explicit team placement becomes an offer row, its `enabled` state, settings and schedules kept. One transaction writes the offer (no row when the axis is `false`) and makes the explicit placements outside the home equal `space_ids`; a space dropped from `space_ids` loses its row (when the new team axis covers it, the row becomes an offer row: no longer chosen, still reached), a placement in a space the caller may not name in `space_ids` is kept and not listed (the library's `access` lists the same set), and what an axis stops reaching and `space_ids` does not name loses the package and has its schedules disabled (`package_removed`), while a team space `space_ids` names when the team axis goes off keeps running the package if the axis ran it there. Changing the axis needs an organization owner or admin and `<type>:share` in the home; changing `space_ids` needs `<type>:share` in the home. The answer is `200 { all_team_spaces, space_ids, warnings }` (`warnings` also carries the activation warnings, such as `integration_not_active`, of each added space where the package landed on), idempotent: an identical body writes and audits nothing. `org_offer` is replaced by `access`, the very body `PUT …/access` takes (`{ all_team_spaces, space_ids }`), in the library, the package detail and the availability; the OpenAPI component `PackageOrgOffer` (`object: "package_org_offer"`, the answer of the removed `PUT …/org-offer`) is replaced by `ReachAccess` and `PackageAccess`. `POST …/shares` and `DELETE …/shares/{spaceId}` are both refused `409 space_covered_by_axis` while the offer's `all_team_spaces` is on. A published version is required whenever the offer is created or widened, and a system package given `space_ids` is a `400`. The audit actions `package.offered_to_org`, `package.offer_mode_changed` and `package.offer_withdrawn` are replaced by `package.access_changed` in the home (`before` and `after`: `allTeamSpaces`, `spaceIds`; `disabledScheduleIds` when schedules were disabled), plus `package.space_entered` / `package.space_left` in each space the package began or stopped reaching. The dashboard asks one question in one dialog, « Accès à « X » » (« Dans les espaces d'équipe »), saves with one `PUT`, and confirms a narrowing with the counts of the spaces it leaves; a package's home reads as ownership (« Appartient à l'organisation », « Appartient à l'équipe X », « Vous appartient »), the `home_*` fields are unchanged.
- **BREAKING**: the connection field `share_all_spaces` is renamed `all_team_spaces`: the column, the body of the access doors below, the connection read fields and the audit payloads. The connection descriptor and the `/api/me` entry carry `access` (`{ all_team_spaces, space_ids }`) instead of a top-level `all_team_spaces`, the OpenAPI component `ReachAccess` that packages and OAuth clients carry too. In the `actions` a connection lists for its caller, `share_all_spaces` is renamed `share_all_team_spaces`. `PUT /api/integrations/{packageId}/connections/{connectionId}/access` and `PUT /api/me/connections/{connectionId}/access` replace the two `…/shares` axis doors (`404`): the strict body `{ "all_team_spaces": boolean, "space_ids": string[] }` is the whole access and replaces the axis and the share rows in one transaction, answering `200` with it; `all_team_spaces: true` with a team space in `space_ids` is a `400` on `space_ids`, and turning the axis on withdraws every share. `PUT` / `DELETE …/shares/{spaceId}` (and their `/api/me` twins) stay, and both are `409 space_covered_by_axis` for a team space while the axis is on. The access door audits `integration.connection.access_changed` in the connection's space (the organization for an org-scoped one) and `space_entered` / `space_left` in each space it began or stopped serving, and no longer `share_added` / `share_removed`; the item doors below record the same pair (only the platform's own withdrawals, a deleted space or a lost access, still write `share_removed`, with a `reason`). Narrowing a connection out of a space disables every schedule there naming it, the owner's included, and drops it from the owner's pins there. The old name is a `400`.
- **BREAKING**: an integration OAuth client has no home of its own: it serves its integration's home and where its access says, on the team axis an offer and a connection use (#2578); a personal space reaches a client through its owner's teams, derived at read time (#2606). Client DTOs, the client lists, create and `PATCH` carry `access` (`{ all_team_spaces, space_ids }`, the team spaces chosen one by one) and `allowed_actions` (`edit`, `delete`, `manage_access`) for the caller; `connection_count` counts the client's connections across the organization. `PUT /api/integrations/{packageId}/oauth-clients/{clientId}/access` (new, operationId `setIntegrationOAuthClientAccess`) takes the strict whole access `{ all_team_spaces, space_ids }`, replaces the axes and the chosen spaces in one transaction and answers `200` with it, the only door of a client's access (there is no per-space item door); the whole access with `all_team_spaces: true` and a non-empty `space_ids` is a `400` on `space_ids`, and turning the axis on deletes the chosen spaces. A change is audited `integration.oauth_client.access_changed` in its integration's home, and `integration.oauth_client.space_entered` / `space_left` in each space it enters or leaves; editing and deleting a client are recorded in its integration's home too. `space_ids` names only the spaces the caller can see, and a client the caller cannot see answers `404` to `PATCH`, `PUT …/access` and `DELETE`. Any access change of a client that has or gets the axis of the whole organization needs `org-integrations:configure` and, for an organization integration, the governance of its integration's home; otherwise the client is governed by whoever governs its integration (`integrations:configure` in its home, `org-integrations:configure` for a system integration), chosen spaces included (holding it in a chosen space alone changes nothing). Narrowing a client out of a space deletes the space's choice of it (widening the client again restores none), removes the shares into that space of the connections it made, disables every schedule there naming one of them, the owner's included (`connection_out_of_client_reach`), and drops them from the owner's pins there. A narrowing is refused while an admin pin or the space's default names one of those connections. The organization default is refused narrowing or deletion (`409 default_client_in_use`) while another client reaching every space could replace it; every client view carries it as `default_in_use`, and `allowed_actions` omits `delete` while it is true. `GET /api/integrations/{packageId}/auths/{authKey}/clients?connection_id=` lists only the clients a reconnect of that connection from the space may go through: those reaching every space it is used in. `POST /api/integrations/{packageId}/auths/{authKey}/oauth-clients` takes an optional `access` and registers a client of the integration, reaching its home alone (an organization integration) or every space (a system integration) by default; a platform client is adopted once per organization (`409 system_client_already_adopted`). The organization routes `POST /api/org-integrations/{scope}/{name}/auths/{authKey}/oauth-clients`, `PATCH`/`DELETE …/oauth-clients/{clientId}` and `POST …/oauth-clients/{clientId}/promote` are removed (`404`); `GET …/auths/{authKey}/clients` and `PUT …/default-client` of the organization stay (`default_in_space_ids` per client, the default must reach every space). `auto_client_exists_at_org` is no longer emitted. A space's default client is resolved when read, never copied into the space by a client write: its own choice, else the organization default reaching it, else the one client reaching it, else a connect without `client_ref` is `409 oauth_client_default_missing`; `PUT …/default-client` with `client_ref: null` always succeeds and the space client list envelope gains `automatic` (what the space resolves to without its own choice). `source` (`org` or `space`) is removed from the OAuth client lists and from the `default-client` answers (which are those lists), and `spaceId` from the client DTO: a client has no tier of its own, read `access`. Deleting a space is no longer refused by a pin or default stored in that space. `PUT /api/packages/{scope}/{name}/home` of an integration carries its clients: the new home is dropped from their chosen spaces; with `keep_in_previous_home`, the previous home, when a team space, becomes a chosen space of each client that does not reach it through `all_team_spaces`; otherwise each client whose axis does not cover the previous home leaves it, with the consequences of a narrowing (its space choices there cleared, the connections it minted withdrawn from there, the schedules there naming them disabled), and the move answers `409 connection_pinned` while an admin pin or the organization default names one of those connections. Each changed client is audited `integration.oauth_client.access_changed` with `after.reason: "package_home_moved"`, plus `space_entered` in the new home for a client that did not reach it, and never names a personal previous home by id (payloads: docs/architecture/SPACES.md, OAuth clients). Moving the home of an integration requires `integrations:configure` in both homes. A client of a platform integration must reach at least one space (`400 validation_failed` on `access`, code `reaches_no_space`); an organization administrator still sees, fixes or deletes one that reaches none. A space chosen for a client must be one the caller sees (`404` otherwise, as for a package's `space_ids`). The personal-space sweeper audits, as the platform, each client entering its integration's new home.
- **BREAKING**: a connection a member makes in a space is scoped to the organization whatever client made it, and is served only in the spaces that client reaches. Sharing it into a space its client does not reach is refused; reconnecting it through a client that does not reach every space it is used in answers `409 client_reach_too_narrow` (`extensions.space_ids`). `connection_scope_narrowing` is removed, and so is the audit `integration.connection.scope_widened`. Script `0069` widens to the organization each member's connection beta.74 kept in a space because a space client made it (`scripts/migration/README.md`, "0069"): the client still reaches that space alone, so the row serves there until the client is widened. A connection's `all_team_spaces` serves every team space its client reaches, the future ones included, computed at read time.
- **BREAKING**: `403 authorization_server_iss_unsupported` is removed. An integration whose authorization server does not advertise RFC 9207 issuer identification (`authorization_response_iss_parameter_supported`) now connects, by dynamic client registration, whether or not it is a system integration; a Client ID Metadata Document is still presented only to a server that advertises it. A response carrying `iss` must still name the server the request was sent to, and a server advertising it must send it. The MCP-URL discovery keeps its `authorization_server_iss_unsupported` warning, which now says the server's responses cannot be verified as its own.
- **BREAKING**: an OAuth client that adopts a platform client carries `client_id: null`; its display fingerprint (`sys_…`) moves to the new `client_id_fingerprint`, in the client DTOs and the client lists (`GET …/auths/{authKey}/clients`).
- **BREAKING**: `oauth_client_not_registered` answers `409` (it answered `403`).
- **BREAKING**: an `invalid_scope` or `unsupported_grant_type` answer of a token endpoint is the new credential-failure cause `oauth_request_misconfigured` (it was `oauth_client_rejected`, which now means `invalid_client` / `unauthorized_client` only). An OAuth client shows the code of the last refresh it made fail as `last_refresh_error` / `last_refresh_error_at`, cleared by the next successful refresh.
- **BREAKING**: the payload of an `integration_tools_review` notice names the integration `integration_name` (it was `display_name`). A `credential_needs_reconnection` payload gains `connection_id`, and the notice is read when the connection is reconnected.
- **BREAKING**: `GET /api/me/invitations` returns each invitation's `id` and `expiresAt`, never its token. `POST /api/me/invitations/{id}/accept` is new and `POST /api/me/invitations/{token}/decline` becomes `POST /api/me/invitations/{id}/decline`, both authorized by the account's verified email. The emailed link keeps `/invite/{token}/accept`.
- **BREAKING**: the `Appstrate-Space-Approved-Tools` header of an agent bundle export is an RFC 9651 List of inner lists, `("@scope/name" "tool"), …` (non-ASCII text as Display Strings).
- **BREAKING**: deleting a scope set a connection request still waits on answers `409 scope_set_in_use`, listing the requests. The audit actions of connection requests are named `integration.connection_request.created`, `.cancelled` and `.declined`.
- **BREAKING**: a connection request recipient's answer is stored: `fulfilled_at` is set when one of their connections covers the request and stays set if that connection later dies. `GET /api/connection-requests/received` filters in SQL and takes `limit` / `offset`.
- `DELETE /api/integrations/{packageId}/tool-policy/approvals/{toolName}/{fingerprint}` (and its organization twin) withdraws one approved definition of a tool.
- `GET /api/org-integrations/{scope}/{name}/tool-policy/space-blocks` lists each tool the team spaces the caller sees (with `integrations:read`) block on their own, with those spaces (who blocked it, when, and `can_reset`); `POST …/tool-policy/space-blocks/{toolName}/reset` (`space_ids`) lifts the named spaces' own block, refused whole as the other resets of the organization level (#2695).
- **BREAKING**: `POST /api/model-configs` takes `providerId` (it took `provider_id`); `ModelConfig.provider_id` is `providerId` and `accepts[]` is `{ providerId, displayName, authMode }`; the provider registry's `config_provider_id` is `configProviderId`, `fields` filter included (`docs/CASING_CONVENTIONS.md` 4e).
- A model connection gains `suspended_at`, `suspended_by` and `serving_rank` (its place among the connections of its side that serve now). Connections created at the same instant are tried in id order. A run keeps the label of the model connection it launched with (`model_connection_label`), whatever happens to the connection later.
- The sidecar's POSTs to the platform's internal routes share one retry rule: a transport error or a `5xx` is retried after a jittered backoff, a `429` is final (its window outlasts every caller's budget). The tools-observed report no longer retries a `429` and caps each attempt at 3 s; the call journal now pauses before its one retry.
- **BREAKING**: `force_account_select` is removed from `POST /api/integrations/{packageId}/auths/{authKey}/connect/oauth2` and `POST …/connect/session`; a body still carrying it is answered `400`. The integration's manifest decides instead: the authorize parameters it lists under `_meta["dev.appstrate/oauth"].new_connection_params` of an auth are sent on every connect without `connection_id`, and never on a reconnect or scope upgrade. Drop the field from the calls that send it (#2559).
- The Google and Microsoft system integrations declare `new_connection_params: { "prompt": "select_account" }` (Gmail 1.1.9, Gmail MCP 2.4.1, Google Calendar, Contacts, Drive, Forms and Sheets 1.0.8, YouTube 1.0.7, Microsoft Outlook, Teams and OneDrive 1.0.7, Dynamics 365 1.0.6). An integration of your own that relied on the dashboard's "add another connection" to show the provider's account chooser now declares it the same way; one that declares nothing receives no `prompt` from the platform, which also ends the refusal Dropbox answered to a second connection.
- A `prompt` in `authorization_params` and one in `new_connection_params` are sent together (`consent select_account`, the `authorization_params` values first), so Google keeps `consent` and shows the account chooser. `authorization_params.prompt: none` is sent as written.
- **BREAKING**: a personal space is its member's private workshop (drafts, runs, files, chat, connections) and derives what it reaches instead of receiving it (#2606). An organization offer no longer reaches personal spaces directly: a personal space receives what reaches a team space of the organization where its owner can run agents (`agents:run`). It reaches a package or an OAuth client when it is its home, when the deployment activates it by default, or when such a team space reaches it; for a package, that team must have it active and the owner must read it there (`agents:read`, `skills:read` or `integrations:read`, by its type), so a `runner` keeps launching a team's agents in the team and derives none of them (#2632). The reach is computed when read and stored nowhere, and follows the owner's membership of the team. Connections never derive: a connection shared with a team does not serve its members' personal spaces. The library's `not_offered` verdict and `409 personal_space_takes_offers_only` are removed.
- In the « Tous les espaces » overview, « Lancer » and « Actions » are split buttons with a space picker (#2606). The default is the personal space on a list page, and on a package's page the package's home space, else the personal space; the choice is not kept from one page to the next. « Activer dans… » keeps its multi-space menu.
- The audit `package.home_space_changed` reports `keptInPreviousHome: "offer"` when the space a package leaves keeps it as an offer row, because the organization's offer reaches that space (`enabled`, settings and schedules kept); it reported `false`, which reads as a withdrawal. `true` is the space's own row, `false` a withdrawal.

- The run resource carries `run_size` (`s`, `m`, `l`, `xl`, or `null` for a run launched before it was recorded): the size the run was sized to at launch, after the instance ceiling. `GET /api/spaces/{id}/packages/{scope}/{name}/run-config` adds `run_size`: the size in force, held under the instance ceiling.
- A run's size is runtime configuration (#2585). `GET` / `PUT /api/agents/{scope}/{name}/run-size` read and write an agent's size in a space (`{ "run_size": "s" | "m" | "l" | "xl" | null }`; `agents:read` / `agents:configure`), and `run_size` joins `PATCH /api/spaces/{id}/packages/{scope}/{name}` and the `space_package` DTO. A size above `PLATFORM_RUN_LIMITS.max_run_size` is a `400` on `run_size`. **BREAKING**: `_meta["dev.appstrate/resources"]` is no longer read (and `AGENT_RESOURCES_META_KEY`, `AgentResourceHints` and `getAgentResourceHints` leave `@appstrate/core/validation`): an agent whose manifest asked for more than the default runs at `m` until a size is set on it.
- A package's settings gain an organization level (#2593). `GET` / `PATCH /api/org-packages/{scope}/{name}/settings` (field-level merge: a field sent replaces its value, `null` removes it; model, proxy, generation settings, run size, input values and `block_user_connections`) and `POST …/settings/reset` write the value every space inherits where it sets none of its own; audited `package.settings_updated` (`after.level: "organization"`, input values by field name only). They need the new permission `org-agents:configure` (or `org-integrations:configure`), owner and admin only, never granted to an API key, and a user credential not confined to spaces: a space-pinned MCP token or chat bearer is refused `403`. The space reads of an agent's `/model`, `/proxy`, `/run-size` and `input`, and of an integration's detail, carry an `organization` object beside the space's own value (required). Generation settings follow the model: a space door refuses (`400`) generation settings while the space inherits the organization's model, and any write of the space's model clears them. The `run-config` of an agent placed with no settings answers `200` with its empty shape (it answered `404 package_not_placed`). `connection_blocked_by_admin` can now come from the organization level: the organization's `block_user_connections` is lifted only by `org-integrations:configure` held org-wide.
- **BREAKING**: the organization axis of `PUT /api/packages/{scope}/{name}/access` and of an OAuth client's access needs a credential acting org-wide: an owner's token confined to spaces (a pinned MCP token) is refused `403`.
- The three access doors (`setPackageAccess`, `setIntegrationOAuthClientAccess`, `setIntegrationConnectionAccess` and its `/api/me` twin) refuse a `space_ids` entry the same way: a space unknown to the organization or that the caller cannot name is `404`; a personal space or the subject's home is `400 validation_failed` with one `space_ids[i]` problem coded `personal_space` or `home_space` (the package door answered `409 personal_space_takes_offers_only` / `share_target_is_home`, the client door a `400` on `spaceId`, the connection door `403` or `invalid_share_target`). The item doors (`POST …/shares`, the connection `…/shares/{spaceId}`) keep their own refusals.
- A client of an integration homed in another member's personal space, and the organization's client list of that integration, answer `404` to everyone but that member, organization administrators included (RBAC §3.6).
- **BREAKING**: the library entry (`GET /api/library`, `GET /api/spaces/{id}/library`) and the `availability` of a package detail no longer carry `org_offerable`: they carry `allowed_actions`, an array of `set_axis` (may change the offer's `all_team_spaces`, the former `org_offerable`) and `choose_spaces` (may change `space_ids`). The library entry no longer carries `home_shareable` either: `choose_spaces` is that verdict. The other shapes of a package's home (`AgentDetail`, the type indexes, `OrgPackageItemDetail`, `PackageHome`) keep it.
- **BREAKING**: one pair of audit actions per change of reach, whatever the door. `POST` / `DELETE /api/packages/{scope}/{name}/shares` and the activation door that places a package (`POST /api/spaces/{id}/packages`) write `package.access_changed` in the home (`before`, `after`, and for a withdrawal `authority`) plus `package.space_entered` / `package.space_left` in the space, instead of `package.shared` / `package.unshared`; the connection share doors (`PUT` / `DELETE …/connections/{connectionId}/shares/{spaceId}` and their `/api/me` twins) write `integration.connection.access_changed` plus `space_entered` / `space_left` instead of `share_added` / `share_removed`. Creating or deleting an OAuth client records `integration.oauth_client.space_entered` / `space_left` for each space its access reaches. `*.access_changed` no longer names personal spaces by id in the subject's home: `after.enteredSpaceIds` / `leftSpaceIds` list team spaces, `after.personalSpacesEntered` / `personalSpacesLeft` count the personal ones, each of which records its own `space_entered` / `space_left`.
- **BREAKING**: `generation_config` is `generation` in the `PATCH /api/spaces/{id}/packages/{scope}/{name}` body, in the `space_package` DTO and in `GET` / `PATCH /api/org-packages/{scope}/{name}/settings`, as on the agent `/model` resource and the launch bodies; the old name is a `400` (the SQL column keeps its name).
- **BREAKING**: one audit action, `package.settings_updated`, for every settings door (`/model`, `/proxy`, `/run-size`, `/input-settings`, `PATCH /api/spaces/{id}/packages/{scope}/{name}`, the organization `PATCH` and its reset). It replaces `agent.model_updated`, `agent.proxy_updated`, `agent.run_size_updated`, `agent.input_settings_updated`, `package.placement.updated` and `package.org_settings_updated`: `after.level` is `space` or `organization`, `after.spaceId` names the space, `before` / `after` hold only the changed fields, `after.fields` names changed input fields (never their values), a reset records what it cleared, and a write that changes nothing records nothing.
- The agent `/model`, `/proxy` and `/run-size` resources carry `in_force: { value, source }` (`space`, `organization` or `default`), computed by the rule a run applies, and the agent detail carries `input.in_force` (`values`, and `sources` per field); `run-size` `sizes[]` gain `held_size`. **BREAKING**: `GET /api/agents/{scope}/{name}/proxy` no longer returns `resolved`, read `in_force`.
- `PUT /api/agents/{scope}/{name}/proxy` and `PATCH /api/spaces/{id}/packages/{scope}/{name}` answer `404` for a proxy the organization does not have, as the organization door does. A run whose space proxy or model is unavailable falls to the organization's choice for the agent, then to the default (it skipped the organization's choice); a model fallback is still logged on the run (`model_fallback`).
- **BREAKING (semantics)**: `block_user_connections` on an integration (list and detail) is the space's own block, no longer the block in force. Read `user_connections_blocked` for the block that applies to the caller; the organization's block stays in `organization.block_user_connections`.
- **BREAKING**: the version list, version info and version detail of a package and its fork (`GET /api/packages/{agents|skills|integrations}/{scope}/{name}/versions`, `…/versions/info`, `…/versions/{version}`, `POST /api/packages/{scope}/{name}/fork`) answer `404`, worded as for an id that does not exist (`Package '…' not found`), unless the caller holds the type's read (`agents:read`, `skills:read`, `integrations:read`) in a space where the package is placed (#2632). They asked that read in the request's space and, where the package is placed, accepted `agents:run` alone: a member holding the `runner` preset in a team read the manifest and prompt of its agents, or forked them, from any other space where they read agents, their personal space included.
- **BREAKING**: a credential confined to spaces (a pinned MCP endpoint, a space API key, a space-limited bearer) is refused `403` on these writes of the organization level: `PATCH /api/org-packages/{scope}/{name}/settings`, `PUT /api/models/default` and the `default_model_id` of `POST /api/models/apply` (#2632; the rest of that body is unchanged), `PUT /api/proxies/default`, `PUT /api/org-integrations/…/default-client` and the organization scope-set and tool-policy writes (one refusal, `callerActsOrgWide`). The chat's conversations are bound to spaces, so they are refused too. The other writes of `/api/models` and `/api/proxies` still answer such a credential holding their permission (`models:write` or `proxies:write` to create and edit, `models:delete` or `proxies:delete` to delete), and still move the default as a consequence: the first model or proxy of an organization becomes its default, and deleting the default clears it. `PUT …/default-client` also answers `404` for an integration homed in another member's personal space.
- Importing an agent whose manifest holds a `_meta["dev.appstrate/*"]` key this version does not read answers a warning naming the key (such keys were ignored silently, so an agent that asked for more memory through the retired resources key now says so).
- `GET /api/packages/{scope}/{name}/shares` lists only the spaces the caller can name, the set `access.space_ids` lists.
- A schedule disabled because the OAuth client of a connection it names no longer reaches the space carries `disabled_reason: connection_out_of_client_reach` (`connection_unshared` stays the withdrawal of a share and a member's departure).
- **BREAKING**: credentials an auth's `credentials.schema` refuses answer `400 validation_failed` with one `errors[]` item per `credentials.<field>`, coded `required` (a value left empty) or `invalid_credential` (the validator's wording in `message`), on `POST /api/integrations/{packageId}/auths/{authKey}/connect/fields` and `POST /api/integrations/connect/submit`; they answered `invalid_request` on `credentials`, the validator's text in the detail (#2061).
- The hosted connect form's oauth2 refusals `authorization_server_pkce_unsupported` (`403`) and `authorization_server_unreachable` (`503`) keep their code on `POST /api/integrations/connect/submit`, with a generic detail; they answered `connection_not_ready`, and an unreachable authorization server `502 connect_start_failed`. On `GET /api/integrations/connect/start`, an unreachable authorization server is a `503` page naming it (it was the `502` page), and the `502` page says the link is used up instead of asking to try again (#2109).
- The agent image bakes `poppler-utils`: `pdftotext`, `pdfinfo`, `pdftoppm` and `pdfimages` are on the sandbox `PATH`. The platform prompt names them, and the pre-installed Python libraries, only for a run that executes in that image (`RUN_ADAPTER=docker` or `firecracker`): a run on the `process` backend or under `appstrate run` uses the host's tools and its prompt no longer claims `python3`, `openpyxl`, `pandas`, `requests` or `PyPDF2`. A skill can extract a PDF's text with `pdftotext`, which the unprivileged `pi` user cannot install at run time (#1653).
- `@appstrate/clickup-mcp` 1.2.7 declares the seven tools ClickUp's remote MCP server now exposes: `clickup_get_chat_message`, `clickup_get_profile`, and the AI Skills tools `clickup_search_skills`, `clickup_get_skill`, `clickup_create_skill`, `clickup_update_skill` and `clickup_delete_skill`. All but `clickup_delete_skill` join `default_tools` (#2588).
- A schedule write for another member (`POST /api/agents/{scope}/{name}/schedules`, `PATCH /api/schedules/{id}`) is no longer refused `409 missing_integration_connection` over a `must_choose_connection` item, whatever connections that member holds: the write no longer depends on, and so no longer tells, whether the member holds one connection or several. The write is accepted with `warnings: null`; the first fire still tells, to whoever reads the schedule and its runs: it binds the member's one connection by default and, over several own connections with no pin, for an integration the agent uses, records a failed run and disables the schedule (`disabled_reason: connection_choice_invalid`): the member names one with a pin of their own, or a writer names a shared one in `connection_overrides` (#1935).

### MCP clients

- **BREAKING**: the operation `setMeConnectionAccess` is renamed `setMyConnectionAccess` and moves under the `Profile` tag.
- **BREAKING**: an item of a `describe` call with `ids` that is refused carries `kind: "tool_refusal"` or `"route_refusal"` and no longer `isError: true`.
- An integration's Lucide icon in MCP `icons` is two inline SVG data URIs, one per theme, instead of a URL on `api.iconify.design`: a client draws it without a third-party request. Other Iconify sets keep their `api.iconify.design` URL.
- The sidecar's `resources/read` answers an unknown blob URI with `-32002` (`Resource not found`, with `data.uri`) as the MCP specification states (it answered `-32602`).
- Text a member wrote (connection labels, agent and skill descriptions) reaches the chat prompt as one quoted, flattened, bounded string.

### Dashboard

- **BREAKING**: a chat user message accepts `metadata.appstrate` only as `{ resume }`; anything else is a `400`.
- A first connection to a Google or Microsoft integration asks which account to use instead of taking the one the browser is signed in to. An address that is both a work and a personal Microsoft account could connect as the personal one, and the integration then read an empty mailbox (#2559).

- Package settings (model, proxy, run size, generation settings, input values, connection block) have an organization level: « Tous les espaces » in the space switcher edits it, a space edits its own, and the « Configuration de l'espace » select is gone. A control shows what it inherits (« Hériter de l'organisation (X) »), a pill under a setting lists the spaces that override it with « Rétablir » per space and « Rétablir partout », and a block set by the organization reads « Imposé par l'organisation » (#2593). A **Run size** section sits in an agent's settings (#2585).
- An organization opens on « Tous les espaces » until the reader narrows to a space, whatever the entry (#2571).
- `transparent` is a colour for an organization, a space or an agent: its icon, emoji or image shows with no tile behind it (#2561).
- The chat assistant sends a remote MCP server URL to discovery first (#2590).
- A connection whose provider identifies the account only by an opaque OIDC `sub` is named « Connexion N » instead of that identifier; its `account_id` still is the `sub`, and existing connections keep their label (#2525).
- The hosted connect form says which credential field is refused, under the field and by its title, in French or English, without the validator's English or its regex (#2061), and names a refused or unreachable authorization server instead of « pas encore prête » (#2109).

## [1.0.0-beta.74] - 2026-12-04

### Operators

Upgrading applies drizzle `0122` to `0125` and needs three data scripts the boot waits for (`PENDING_DATA_SCRIPTS`), so the platform must stay stopped until they have run. A stored manifest that still carries `default_scopes`, a connection still pinned to a `SYSTEM_INTEGRATIONS` client id and not flagged, or an OAuth client default still implicit (a space client carrying the default flag, or an organization auth with manual clients and none flagged) makes the release refuse to boot. In order, each script as a dry run first, then `--apply` (`scripts/migration/README.md`):

1. Drain the runs, stop the platform, take a `pg_dump` and verify it.
2. Run `0063-rename-default-scopes.ts`, which renames `default_scopes` to `required_scopes` in every stored organization integration manifest, drafts and published versions.
3. Apply the migrations (`0122`–`0125`, applied together), then run `0064-flag-system-client-connections.ts`, which flags for reconnection every connection minted by a `SYSTEM_INTEGRATIONS` client (#2505), then `0065-explicit-oauth-client-defaults.ts`, which writes every OAuth client default down: a space's choice on the integration's placement row in that space, an org's default as its flag (#2523).
4. Start the platform.

- **BREAKING (operators)**: `SYSTEM_INTEGRATIONS` no longer activates anything. An integration it names is inactive in every space that holds no row for it, like any other catalog integration; a space that had switched it on or off explicitly keeps its choice. To have one active in every space of an organization, an owner or admin offers it "on by default". Before upgrading, list the spaces that relied on the default: they lose the integration until someone activates it (#2505).
- **BREAKING (operators)**: every `SYSTEM_INTEGRATIONS` entry must declare at least one client. An entry without `clients` (it used to mean "active by default, client provisioned by DCR") aborts boot, with a message naming the entry: remove it.
- **BREAKING (operators)**: a `SYSTEM_INTEGRATIONS` client is offered, never used on its own. An administrator adopts it per space or per organization when registering an OAuth client ("Client provided by the platform"); until then the auth is not connectable. Nothing is adopted on upgrade: adopt each client you rely on after the release, then have each owner reconnect the connections script `0064` flagged, once. Removing a client from the variable makes its adoptions unavailable (the auth is no longer connectable; connect and `PUT …/default-client` answer `409 system_client_unavailable`), and each of their connections asks to be reconnected at its next token refresh, which can no longer resolve the client: until then it keeps working, and a connection whose token never expires (GitHub, for one) is never flagged, so revoke it at the provider or delete the adoption, which deletes the connections it minted.
- A Google or GitHub sign-in through a space-level OIDC client now runs on the OAuth App the space configured (`space_social_providers`). It ran on the instance's own app before: the per-space credentials were never applied. Before upgrading, check each space's Google and GitHub configuration: the app must list `https://<APP_URL host>/api/auth/callback/google` (or `/github`) as a redirect URI and the stored secret must be current, or those sign-ins fail at the provider after the release. A provider the space has not configured is refused (`social_provider_not_configured`) instead of falling back to the instance's app.

Drizzle `0124` adds three tables (`integration_scope_sets`, `connection_requests`, `connection_request_recipients`) and re-state `notifications_type_valid` with the `connection_requested` kind.

### Upgrade and client changes

- A sign-in or account link with an `idToken` (`POST /api/auth/sign-in/social`, `POST /api/auth/link-social`) is verified against the instance's OAuth App, and now opens or links platform accounts only: for an account of a space it answers `403 signup_disabled`.
- **BREAKING**: a platform OAuth client is adopted through the existing routes, `POST /api/integrations/{packageId}/auths/{authKey}/oauth-clients` and `POST /api/org-integrations/{scope}/{name}/auths/{authKey}/oauth-clients`, with the body `{ "system_client_ref": "<id>" }` instead of credentials (`400` on an id the platform does not offer for that auth, `409 system_client_already_adopted` when the tier already adopted it). The adopted client holds no credential, cannot be edited, and deleting it deletes the connections it minted. In the auth status, `has_system_client` is replaced by `system_clients` (`[{ system_client_ref, has_client_secret, token_endpoint_auth_method }]`, the clients offered), and an auth with only an offered client is not connectable. In the client lists (`GET …/auths/{authKey}/clients`), `source` is `org` or `space` (`system` is gone: an organization inherits no client, a space inherits the organization default only), and each client carries `system_client_ref` and `available`; `PUT …/default-client` takes a client UUID only. OAuth clients carry `system_client_ref` (#2505).
- **BREAKING**: an OAuth client default is explicit at each tier; the fallback to the oldest client is gone. An organization's default is the client it marks, a space's default is its own choice, else the organization's default, and the first manual client registered at a tier becomes its default. A connect where clients are registered but none is the default is refused with `409 oauth_client_default_missing`. Data script `0065` writes down the defaults the old rule gave (#2523).
- **BREAKING**: in the client lists (`GET /api/integrations/{packageId}/auths/{authKey}/clients`, `GET /api/org-integrations/{scope}/{name}/auths/{authKey}/clients`), clients no longer carry `is_default`. The list carries `default` (`{ client_ref, inherited } | null`, the effective default, `inherited` when it is the organization's) and `org_default_ref`, and each organization client carries `default_in_space_ids`, the spaces that chose it, limited to those the caller can see (#2523).
- **BREAKING**: `PUT /api/integrations/{packageId}/auths/{authKey}/default-client` accepts one of the space's clients, an organization client, or `client_ref: null` to inherit the organization default. `null` is refused with `409 oauth_client_default_missing` while the space has manual clients of its own and the organization has no default (#2523).
- **BREAKING**: deleting an OAuth client is refused with `409 default_client_in_use` when it is the organization default and other organization clients exist, and when it is a space's choice while that space has other manual clients of its own and the organization has no default. Deleting an organization client a space chose otherwise leaves the space inheriting the organization default (#2523).
- **BREAKING**: registering a space OAuth client (`POST /api/integrations/{packageId}/auths/{authKey}/oauth-clients`) for an integration not placed in the space answers 404. Withdrawing a placement deletes its row and the space's client choices with it; the space then inherits the organization default (#2523).
- `POST /api/integrations/{packageId}/auths/{authKey}/connect/session` and `…/connect/oauth2` accept `client_ref`, a client of `GET …/auths/{authKey}/clients` to connect through instead of the default. Only a caller who manages the target's OAuth clients may send it (`integrations:configure` in the space, `org-integrations:configure` for an organization-level reconnect); anyone else, an API key included, gets `403 oauth_client_choice_forbidden`, and a client out of reach is a 400 (#2523).
- The audit events `integration.connection.created` and `integration.connection.reconnected` record `clientRef`, the OAuth client the credential was minted through, whether the default or a caller's choice (#2523).

- **BREAKING** for integration authors: `auths.<key>.default_scopes` is removed from AFPS integration manifests (`@afps-spec/schema` 0.14.0) and replaced by `auths.<key>.required_scopes`, the scopes every connection on that auth always requests (identity such as `openid` and `email`, refresh such as `offline_access`). The scopes of a connection are the auth's `required_scopes`, the scopes of the selected tools and the agent's `scopes`. `api_call` declares its scopes like any other tool, in `tools_policy.api_call.required_scopes.<authKey>` (`api_call__<authKey>` on a multi-auth integration). Tools inherited from `default_tools` and the wildcard `tools: "*"` (every `tools_policy` entry) contribute their scopes exactly like a written list. A connect kickoff that sends no `scopes` gets `required_scopes` plus the scopes of the integration's `default_tools`, one that sends a list (empty included) gets `required_scopes` plus that list, and a reconnect keeps what the connection already holds. A `not_connected` or `insufficient_scopes` readiness item on an `oauth2` auth carries `required_scopes`, empty when the agent's selection needs none; a `needs_reconnection` item carries none. A connection that covered an agent selecting `tools: "*"` or inheriting `default_tools` may answer `insufficient_scopes` at its next run, as those selections now require their tools' scopes; reconnecting it with the scopes the refusal names clears it. The rule that `allow_undeclared_tools` needs a wildcard-usable auth (non-OAuth, or OAuth with non-empty `default_scopes`) is removed. Every write path (create, draft save, import, fork, publish) refuses a manifest that still carries `default_scopes`; reads ignore the key. The system integrations are migrated and patch-bumped. `@appstrate/github-git` no longer requests `repo` on every connection: a new connection asks for `read:user` and `public_repo`, and private repositories need `repo` ticked at connect or listed in the agent's `scopes`; existing connections keep what they hold. Data script `0063-rename-default-scopes.ts` renames the field in every stored organization integration manifest, drafts and published versions (#2499).
- Permission sets (#2507). An organization names lists of an auth's OAuth scopes: `GET` and `POST /api/org-integrations/{scope}/{name}/auths/{authKey}/scope-sets`, `PATCH` and `DELETE /api/org-integrations/{scope}/{name}/scope-sets/{scopeSetId}` (`org-integrations:configure`), and `GET /api/integrations/{packageId}/auths/{authKey}/scope-sets` for the person connecting. The connect dialog offers them as a first group; a set is a suggestion, and a connect that sends no `scopes` is unchanged.
- Connection requests (#2507). A new space permission, `connection-requests` (`read`, `write`; granted to the `admin` and `builder` presets, never to an API key), lets its holders ask members to connect an integration auth with a permission set and follow each recipient's derived state (`pending`, `fulfilled`, `declined`, `unavailable` once they can no longer connect in the space): `GET` (paginated) and `POST /api/connection-requests`, `DELETE /api/connection-requests/{id}`, `GET /api/connection-requests/recipients` (the members who can be asked), `GET /api/connection-requests/received`, `POST /api/connection-requests/{id}/decline`. Creating and cancelling a request take the dashboard session alone. Recipients who have not already connected get a `connection_requested` notification, and again when a change of the set's scopes leaves them uncovered; the notification is read once they decline or a connection of theirs fulfils the request. A custom space role does not hold the new permission until it is granted.
- New system integration `@appstrate/composio-mcp`: Composio's hosted MCP server (`connect.composio.dev/mcp`), connected by OAuth with a client the platform registers itself. Composio's authorization server does not advertise RFC 9207 issuer identification. It declares the twelve meta-tools the server lists, which reach the apps connected in the member's Composio account; an agent that selects none gets the seven Composio documents (search, schemas, execute, connection management, remote workbench and bash).
- `@appstrate/gmail-mcp` 2.4.0 declares the seven tools Google's remote Gmail MCP server now exposes: `send_message` and `reply` (`gmail.send`), `forward` (`gmail.modify`), `update_draft` (`gmail.compose`), `update_label` (`gmail.labels`), `create_filter` (`gmail.settings.basic`) and `list_filters` (`gmail.readonly`, added to `default_tools`). The scope catalog gains `gmail.send` and `gmail.settings.basic`, and `gmail.compose` and `gmail.modify` now imply `gmail.send`. A connection lacking a selected tool's scope answers `insufficient_scopes` until it is upgraded with that scope or a new connection is created (#2136).
- The model provider registry (`GET /api/model-provider-credentials/registry`) gives each entry `config_provider_id`, the provider a configuration of its family is stored under: the entry itself, or its family's provider for a way to connect that family (`claude-code` → `anthropic`). It is also a `fields` value (#2541).
- A module that contributes model providers can no longer give two of them a `catalogProviderId` that no registered provider carries: the platform refuses to boot, naming them, because their configurations could not be told apart. Register the family's own provider, or give them distinct families (#2541).

### Dashboard

- Adding a model configuration in **Settings › Models** now connects it before choosing its models: service, then connection, then models, in one dialog whose title follows the step. The service picker lists one row per configuration, naming its ways to connect (« Clé API ou abonnement »): Claude Code is no longer a service of its own, but a way to connect Anthropic. Every « Connecter » (the add flow, a configuration's row, **Preferences › Models**) asks how to connect when the configuration takes both a key and a subscription, instead of opening the API key form, and « Retour » returns to that choice. Closing the dialog (the close button, Escape, « Annuler ») ends the whole flow, and « Connecter plus tard » goes on to the models without a connection. A gateway's models are detected with the key the connect step just saved, not a second key typed for the request (#2541).

### MCP clients

- `skills/list` over an organization endpoint (`/api/mcp/o/{org}`) lists a skill active in several spaces once, at the URI of the first space reached, in listing order, where the caller may read it. It listed one entry per space, all under the same `name`, of which Claude Code kept one and dropped the others (#2549). The `skill://` URI of the skill in its other spaces still answers `skills/get` and `resources/read`; a space endpoint is unchanged.
- `get_me` (`GET /api/me/context`) gains `unauthenticated_integrations`: the integrations active in the space that declare no authentication, in the `{ data, truncated, total }` envelope (`integration_package_id`, `name`, `published`, and `version` and `default_tools` when the manifest states them). They bind no connection, so neither `connections` nor `connectable_integrations` named them and a client reading `get_me` as its inventory did not see them (#2529). The chat's context lists them too. A remote one also carries `tools` (`available`, `pending_approval`, `listed_at`), judged from its server's last stored listing without contacting it, so a caller sees that every tool still awaits approval or that the server was never listed.
- The tool listing (`GET /api/credential-proxy/tools`) reports why a remote integration offers fewer tools than its server holds, or none: `unreachable` (its server did not answer the listing, with `listing_failure` when the cause is known), `pending_approval` (its server lists tools the space has yet to approve, with their number) and `unpublished` (it has no published version). The three arrays are always present. `search` relays the entries its query relates to, each with a note, where it used to answer only that the integration offers no tool (#2529).

## [1.0.0-beta.73] - 2026-12-01

### Operators

Upgrading from beta.72 applies drizzle `0120` and `0121` and needs no data script: set `APPSTRATE_VERSION` and redeploy. `0121` re-states `notifications_type_valid` as `NOT VALID`; it still checks every new row.

- The billing module now uses Stripe API version `2026-11-18.endive` with stripe-node 23.2. Configure the billing webhook endpoint in Stripe to deliver events at the same API version.
- `deploy/docker-compose.yml` gains a one-shot service, `appstrate-data-scripts`, between `appstrate-migrate` and the platform (#2461). With `MIGRATIONS_DATA_SCRIPTS` unset — production — it exits at once and nothing changes: a pending one-off data script still makes boot refuse until an operator runs it. A deployment whose data is disposable (staging) sets `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data` to have each pending script applied before the platform starts (`docs/deployment/STAGING.md`). A compose file copied from an older release keeps working without it.

### Upgrade and client changes

- Remote MCP integrations are now a closed catalog by default. On a remote integration whose manifest neither declares a tool in `tools_policy` nor sets `allow_undeclared_tools: true`, an agent keeps only the tools a space has approved. A run that selects any other tool continues without it and is marked degraded (`definition_not_approved`). Saving or publishing such an agent is refused until the tool is approved. After the upgrade, for each such integration, open its **Tools** tab, select **Read the server again**, then approve the tools under **Tools to review** in every space that uses them. To keep every listed tool usable without approval, publish a version of the integration that declares them or sets `allow_undeclared_tools: true`. See [Remote Tool Approvals](docs/site/integrations/remote-tool-approvals.mdx).
- Creating an integration from an MCP URL no longer declares tools: the wizard asks whether to review each tool in each space (the default) or to trust every tool of the server (`allow_undeclared_tools: true`). **BREAKING**: `POST /api/integrations/{packageId}/discover` no longer returns `tools`, `tools_policy`, `default_tools` or the `tools_truncated` warning; it returns the server's identity and instructions only, and tools are read through `POST /api/integrations/{packageId}/tool-snapshot/refresh`.
- The credential proxy refuses an integration's own MCP endpoint with `403 remote_mcp_endpoint_not_proxied`, and an in-run `api_call` refuses it as `not_authorized` (« its MCP endpoint is reached through its tools, not api_call »), redirects included. Reach its tools through the tool calls.
- `POST /api/credential-proxy/tools/call` and the tool listing answer `422 sync_transport_unsupported` for an integration on the SSE transport (it was `integration_not_remote`): only Streamable HTTP servers are read and called.
- A space can block a tool, including `api_call` and `api_upload`. A blocked tool is neither offered nor callable in that space.
- Tool approvals and blocks also exist for the whole organization, written by holders of `org-integrations:configure` through `GET /api/org-integrations/{scope}/{name}/tool-policy` and `POST`/`DELETE` on its `approvals` and `blocks` (dashboard session only). An organization block holds in every space and a space cannot lift it: a space's unblock of a tool only the organization blocks answers `409 tool_governed_by_organization`. The organization's decision on a tool's definition wins: once the organization approves a tool, only the organization's approvals count for it in every space, a space's approval of it counts for nothing, and a space's approval of it answers `409 tool_governed_by_organization`; withdrawing the organization's approvals gives the tool back to each space. The space policy read returns both levels' rows that hold there with a `level` field, the effective tool catalog marks a blocked tool with `block_level` (`space` | `organization`), the 500-block limit counts a space's blocks and the organization's together, and at most 32 definitions of one tool are approved at each level. A **Tools to review** notice about a tool the organization approved goes to the holders of `org-integrations:configure`. A bundle export's `Appstrate-Space-Approved-Tools` header leaves out the tools the organization approved. See [Remote Tool Approvals](docs/site/integrations/remote-tool-approvals.mdx#organization-level).
- An approval pins a tool's definition. A tool that holds at least one approval, in the space or for the organization, runs only in an approved definition, whether it is declared or not and on a closed or an open catalog; an undeclared tool on a closed catalog still needs an approval to run at all. A declared tool, or a tool of an open catalog, can be approved to pin its definition (**Pin this definition** / **Pin for the organization** on the **Tools** tab). When a pinned tool's definition changes it turns `pending`: it is withheld from the tool listing, `tools/call` answers `tool_definition_not_approved`, a run reports it as `definition_not_approved`, saving an agent that selects it is refused with the field code `tool_definition_changed` until the new definition is approved (on an open or a closed catalog), and a **Tools to review** notification is sent on either catalog. With no approval stored, nothing changes. The effective tool catalog gains `approval_level` (`space` | `organization`, the level whose approvals count) on a tool that holds an approval. See [Remote Tool Approvals](docs/site/integrations/remote-tool-approvals.mdx#pin-a-definition).
- A model connection can be suspended (#2470). `PATCH /api/model-provider-credentials/{id}` takes `suspended`; a suspended connection serves no call and the next connection of its configuration does, until it is resumed. `ModelProviderCredential` gains the required `suspended`, and its `serves_model_ids` is `[]` while suspended. `ModelConfig.org_connection` and `own_connection` gain the value `suspended` (every connection of that side is suspended): a client that switches on the three former values must handle it. Migration `0120` adds `model_provider_credentials.suspended` (no data script).
- The chat composer's « Mode création » switch is removed. A chat turn now acts with the caller's own package grants: it creates, imports and edits packages and composes inline runs whenever the caller's role allows it, and it works on the caller's skill drafts whenever the caller holds `skills:write`. **BREAKING**: `POST /api/orgs/{orgId}/chat` no longer accepts `package_authoring` (the body is strict: sending it is a 400), and `GET /api/orgs/{orgId}/chat/commands` no longer accepts the `package_authoring` query parameter and refuses any parameter other than `spaceId` with a 400. The browser preference `appstrate:chat:packageAuthoring:<user>` is no longer read.
- `GET /api/model-provider-credentials` lists a configuration's connections in the order they are tried: subscription first, then oldest (#2470).
- A run names the model connection it was launched on: `Run.model_connection_label`, required, `null` for a built-in or aliased model (#2470). A chat reply's metadata carries it as `connectionLabel`.
- A model of a `members` configuration may now be the organization default (#2464). `PUT /api/models/default` accepts it (`model_org_connection_required` is answered for an `organization` configuration only), and `PATCH /api/model-configs/{id}` no longer refuses `provided_by: members` on the configuration holding the default: `model_config_holds_default_model` is retired. Each member is served the default by their own connection; schedules, API keys and end users relying on it are refused with `409 model_credential_required`. `pinned_schedule_count` now also counts the enabled schedules whose effective model falls back to the organization default.

### MCP clients

- A server that refuses a call with `403 insufficient_scope` now has its scopes recorded on the connection (`requested_scopes`, OAuth2 connections only, shown to the owner on the connection lists), and a run that hit it carries `metadata.scope_requests`. The owner gets a bell notice (`connection_scopes_requested`) and grants them with « Reconnecter avec ces droits »; `upstream_credential_rejected` also carries the refused `connection_id` (#2415). The sidecar reports the scopes as `required_scopes` on a `403` record of the call journal (`POST /internal/integration-calls`): update the platform before the runtime image.
- New audit event `integration.connection.scopes_requested`, written when a connection's recorded step-up demand gains a scope. Its payload carries `packageId`, `authKey`, `scopesAdded`, `requestedScopes` and, when a run hit the refusal, `runId`.

## [1.0.0-beta.72] - 2026-11-29

### Operators

Upgrading from beta.71 applies drizzle `0114` → `0119` and needs four data scripts the boot waits for (`PENDING_DATA_SCRIPTS`), so the platform must stay stopped between the migration and its start. In order, each script as a dry run first, then `--apply` (`scripts/migration/README.md`):

1. Drain the runs, stop the platform, take a `pg_dump` and verify it.
2. Run the migrations alone (`0114`–`0119`). `0116` and `0118` build indexes on `connection_calls` without `CONCURRENTLY`: time them on a restored dump.
3. `0058-model-credential-needs-reconnection-mirror.ts`, `0059-personal-space-audience.ts`, `0060-personal-space-preset-role.ts`, `0062-model-configs.ts`. Read `0062`'s report (`UNSERVED PERSONAL CONNECTION`, `KEPT ORGANIZATION`, `UNREGISTERED PROVIDER`, `UNCHOSEN ENDPOINT`, merges): it names every model whose serving connection changes.
4. Start the platform, then run `0061-chat-tool-part-stamps.ts` (display only; the platform may keep running).
5. Remove `OAUTH_REFRESH_WORKER_ENABLED` from the environment and delete the inert `bull:oauth-model-refresh-scan:*` Redis keys.

### Upgrade and client changes

- **BREAKING** A model belongs to a model configuration (#2455, #2458, migration `0119`, script `0062`). A configuration groups the connections of one provider family (one endpoint, for a gateway) and is provided either by the organization or by each member (`provided_by`: `organization` | `members`), never both. An `organization` configuration's connections serve every caller, a subscription before a key, then the oldest. A `members` configuration is served by the payer's own connection only, so calls without a member (schedules, API keys, end users) are refused with `409 model_credential_required`. Aliases and the organization's default model exist only on the organization side; the default must be served by an organization connection. The organization setting `personal_model_credentials` is removed (script `0062` reads it to choose each configuration's side, then deletes it) and `403 personal_connections_disabled` with it.
- New `/api/model-configs` (`GET` with `models:read`, `POST` and `PATCH` with `models:write`, `DELETE` with `models:delete` and `model-provider-credentials:delete`). Each configuration lists `personal_connection_count`, `pinned_agent_count` and `pinned_schedule_count` (`null` for a caller who cannot read the organization's credentials). A change of side is refused while connections of the side it leaves exist (`409 model_config_has_connections`, `connection_count`), and a switch to `members` while one of its models backs an alias (`409 model_config_holds_aliases`) or is the default (`409 model_config_holds_default_model`). A switch to `members` is not refused for pinned agents or schedules: from then on their schedule, API-key and end-user runs are no longer served.
- **BREAKING** `/api/models` (create, seed, apply), model-provider connections and the pairing mint take `config_id` in place of `base_url_override`. Without it, a connection joins the family's only configuration, else the only one of its side, else answers `409 model_config_ambiguous` (`config_count`); with none, one is created (`models:write`) or `409 model_config_required`. New refusals: `409 model_config_provided_by_organization`, `409 model_config_provided_by_members`, `409 model_org_connection_required`, `400 connection_provider_mismatch`. `credential_in_use` is gone: deleting a connection keeps its models in their configuration.
- **BREAKING** A package share names its space directly (#2437). `POST /api/packages/{scope}/{name}/shares` takes `{ "spaceId": "spc_…" }` in place of `{ "target": { "kind": "space", "spaceId" } }` (the old body is a `400`), a `PackageShare` carries `spaceId` and `space_name` in place of `target`, and the withdrawal path parameter is named `spaceId` (`DELETE …/shares/{spaceId}`, same URL). The audit payloads of `package.shared` and `package.unshared` no longer carry `targetKind`.
- A background sweep now keeps the refresh tokens of idle OAuth2 credentials alive, for integration connections and OAuth model-provider credentials alike (#2411). It runs on every install and needs no setting; mechanics in `docs/architecture/INTEGRATIONS_RUNTIME.md`.
- `OAUTH_REFRESH_WORKER_ENABLED` is removed, together with the optional model-provider refresh worker it switched on. An `.env` that still sets it is ignored and named by the boot's unread-keys warning; remove the line. That warning now covers a fixed list of platform-owned prefixes (`docs/ENV.md`, « Unread keys »), so removing the last variable of a prefix no longer hides a leftover one.
- The default of `INTEGRATION_REFRESH_GRACE_SECONDS` goes from 3600 to 259200 (3 days); see `docs/ENV.md`. An explicitly configured value is kept.
- A token endpoint answering `invalid_scope` or `unsupported_grant_type` (RFC 6749 §5.2) no longer counts as a refresh failure: like `invalid_client`, it answers `oauth_client_rejected`, is never counted toward `refresh_failures_exhausted` and never asks the owner to reconnect, which cannot fix a manifest or client defect. The sweep logs `credential_refresh_oauth_client_refused` once per OAuth client per pass.
- The credential proxy now refreshes an expiring token before sending the request, so the first call outside a run after an expiry no longer fails with a `401`. The OAuth client used for any refresh is now resolved from the connection's own organization and space, not from the caller's space.
- A dead credential keeps the cause and the date of its death (#2437, migration `0118`): `needs_reconnection_cause` (one of the `cause` values of the `credential.needs_reconnection` webhook) and `needs_reconnection_at` are written with the flag and cleared with it, on integration connections and model-provider credentials, and returned next to `needs_reconnection` by the connection reads (`GET /api/integrations/…` connections, `GET /api/me/connections`) and the model-provider credential reads; both are `null` on a live credential and on one flagged before the migration (a model-provider credential whose stored secret cannot be decrypted reads the cause `credentials_undecryptable` with a `null` date: it is derived, not stored). The flip is audited (`integration.connection.needs_reconnection`, `model_provider_credential.needs_reconnection`, system actor, `after.cause`).
- A credential that flips to needing reconnection now emits the module event `onCredentialNeedsReconnection`, the `credential.needs_reconnection` webhook event (payload and routing: `docs/site/features/webhooks.mdx`) and, for an integration connection, a `credential_needs_reconnection` bell notification to its owner.
- After the upgrade, run `scripts/migration/0061-chat-tool-part-stamps.ts` (dry run first, then `--apply`; the app may keep running): it rewrites stored chat tool parts to the form the chat now reads (a call's acted spaces in its `resultProviderMetadata`, the turn-budget note of a tool result marked by `_meta`). Display only, not a boot guard: until it has run, older conversations lose a call's space badge and show the budget note in older results.
- Migrations `0116` and `0118` each build indexes on `connection_calls`, which has no retention, without `CONCURRENTLY`: the journal's writes wait until the batch commits. Time both on a restored production dump and size the deploy window on the total.
- Migration 0114 (`refresh_checked_at` columns, refresh-due index, notification type) applies at boot. Then run `scripts/migration/0058-model-credential-needs-reconnection-mirror.ts` before the platform starts: the column is now the only authority on a model credential's death (the flag inside its encrypted blob is no longer read), and the boot refuses while a credential is flagged in its blob only (see `scripts/migration/README.md`).
- Installs that ran with `OAUTH_REFRESH_WORKER_ENABLED=true` and Redis keep an inert `oauth-model-refresh-scan` scheduler: `redis-cli --scan --pattern 'bull:oauth-model-refresh-scan:*' | xargs redis-cli del`.
- The first sweeps after deploy visit every expired OAuth2 credential (none has a visit stamp yet), so connections that died long ago are flagged and announced (bell and webhook) then, up to 500 per source per hour.
- A role's `shows_studio` (#2393): whether its holders see the Studio's screens in the interface. It is a display attribute of the role, not a permission and not an API guard: every preset shows the Studio, and a custom role does unless its `shows_studio` is `false`. `GET /api/roles` and the role writes carry it (`POST` defaults it to `true`, `PATCH` leaves it unchanged when absent), and each space of `GET /api/spaces` carries `shows_studio`, resolved from the caller's role in that space (`false` with no role; a view-as preview resolves the previewed role). `studio:read` is not a permission: inside `permissions` it is refused like any unknown permission. Every existing custom role keeps the Studio (the column defaults to `true`); no migration step.
- **BREAKING** `personal_space_role` (`PATCH /api/orgs/{orgId}/settings`, and as read) is a role reference, `{ "preset_role": … }` or `{ "custom_role_id": "srl_…" }`, the same shape every space-role write takes; it was the bare string `admin` or `operator`, so a client sending or reading the string must switch to the object. It now takes any preset or a custom space role of the organization (another id answers `404`), not only `admin` or `operator`; an organization that never chose one reads `{ "preset_role": "admin" }`. An owner or admin of the organization is always `admin` in their personal space. A member holds the chosen role plus the four deletes (`agents`, `skills`, `integrations`, `schedules`) whenever it is below `admin`.
- **BREAKING** A role a response resolves is the same reference plus its display `name`: `role` on `GET /api/spaces` items, on space members (`GET /api/spaces/{id}/members`) and on each `spaces[]` entry of an organization member is `{ "preset_role": …, "name": … }` or `{ "custom_role_id": "srl_…", "name": … }` (or `null`), no longer `{ kind, key, name }`. A custom role is named by its id, the value a write takes; its `key` is read from `GET /api/roles`. The role-preview audit payload (`viewAs.space.role`) records `{ presetRole, customRoleId }`, one of them `null`, like every other audit of a role.
- A guest in their personal space holds the chosen role limited to `operator`, plus the four deletes, always: a default of `admin` now gives a guest `operator` with the four deletes (it was `operator` without them), and a custom default with `shows_studio: false` hides the Studio from the guest too. Restricting the default never gives a guest more than `operator`.
- Per-member override: `PUT` / `DELETE /api/orgs/{orgId}/members/{userId}/personal-space-role` (`members:change-role`). It answers `409 redundant_space_role` for an owner or admin. A guest may be given any role; they hold it limited to `operator`, as the default.
- A change of the member's org role keeps the override, except a promotion to owner or admin, which clears it, as leaving the organization does. That clearing is audited in `org.member_role_updated` (`personalSpaceRoleCleared`).
- Each member of `GET /api/orgs/{orgId}` carries `personal_space_role` (the override, a role reference; `null` means only "no override", always `null` for an owner or admin) and the new `personal_space_default_role` (a role reference plus its display `name`, the role the member would hold by the default alone, guest cap applied). Both fields are omitted unless the caller holds `members:change-role`.
- A custom role named by the setting, by an override or by an OIDC client's sign-up policy cannot be deleted: `409 role_in_use`, with `org_default: true` for the setting and `signup_assignment_count` for the policies. `DELETE /api/spaces/{id}/members/{userId}` on a personal space answers `409 personal_space_has_no_members`.
- A personal-space role without `agents:run` (a narrower default or override) disables that space's schedules at their next firing (`disabled_reason: actor_invalid`). Restoring the role does not re-enable them: re-enable each schedule.
- New `GET /api/orgs/{orgId}/personal-space-role/impact?preset_role=<preset>` or `?custom_role_id=<srl_…>` (exactly one, else `400`) (`org:settings`, the guard of the settings write): `{ schedules, members }`, the enabled schedules members and guests following the default would lose at their next firing under that role, and their distinct owners. Read-only; a custom id of another organization answers `404` (`param: custom_role_id`). Settings asks for confirmation before writing a default that would disable any.
- The personal-space default is stored in two typed columns of `organizations`: `personal_space_preset_role` (a preset key) and `personal_space_role_id` (a custom role, under a composite foreign key that keeps it in the same organization); a CHECK keeps a row from holding both, and neither means `admin`. Storage only; the wire value is the role reference above. Upgrade: after migration `0118`, run `scripts/migration/0060-personal-space-preset-role.ts` (dry run first, then `--apply`), which moves a stored `org_settings.personal_space_role` into the column and removes the key; the boot refuses until it has run.
- A package is offered to the organization in one of two modes (#2428): `available` places it in every space of the organization, personal ones included, and leaves it off until each space switches it on; `on_by_default` keeps the earlier behaviour, active everywhere until a space switches it off. Migration `0117` adds `org_package_offers.mode`; existing offers become `on_by_default`.
- A personal space receives only what its owner creates, what the organization offers (either mode) and what the platform activates by default (system packages, `SYSTEM_INTEGRATIONS`, runtime-bound packages). Activating, sharing or importing a bundle into a personal space anything else answers `409 personal_space_takes_offers_only`; switching off stays allowed.
- Sharing a package with a person is removed, and the notification type `package_shared` with it (migration `0117` re-states the type CHECK `NOT VALID`).
- Offering an agent returns `warnings[]` (`integration_not_offered`) naming each declared integration that is neither offered nor active by default; the dashboard proposes « Offrir aussi ». An offer of an agent never offers what it declares.
- Upgrade: after migration `0117`, with the platform stopped and a `pg_dump` taken first, run `scripts/migration/0059-personal-space-audience.ts` (dry run first, then `--apply`; see `scripts/migration/README.md`). An integration an owner had switched on in a personal space without an organization offer is kept by an `available` offer; every other non-home, non-offered package row in a personal space is withdrawn (its schedules disabled `package_removed`, audit `package.unshared` with reason `personal_space`); `package_shared` notifications are deleted and the CHECK is validated. The boot refuses until the script has run.
- `PUT /api/packages/{scope}/{name}/home` out of a personal space always withdraws the package's row there, whatever `keep_in_previous_home` says (its schedules there are disabled `package_removed`): outside its home, a personal space takes the organization's offer only. The audit event's `keptInPreviousHome` reports what the move kept, not what was asked.

### Contributors

- Dependabot groups the `@earendil-works/*` (Pi SDK) bumps in one PR of their own, never mixed with other updates; the inert `renovate.json` is removed (`docs/architecture/SUPPLY_CHAIN.md`). `@better-auth/cimd` moves to the version of the rest of its family (1.7.27), which leaves one `better-call` in the tree, and `typescript-eslint` is pinned to 8.72.0 (later releases run the lint out of memory).

### Dashboard

- The dashboard and the chat store their local preferences (theme, sidebar, last organization and space, column widths, view modes, chat toggles, pending CLI pairings) under one key format, `appstrate:<zone>:<key>`. The previous browser keys are abandoned: those preferences reset once after the upgrade.

### API clients

- The credential proxy's call journal records the chat conversation that issued a call (#2412, migration `0116`, which rewrites nothing). `GET /api/integrations/calls` and `GET /api/me/connections/{connectionId}/calls` return `chat_session_id` next to `runId`: a row names at most one of them, and calls recorded before the migration carry `null`.
- New `GET /api/orgs/{orgId}/chat/sessions/{id}/integrations` lists the integrations a conversation reached, read from the call journal: its own calls and those of the runs it launched, each integration once, in order of first call, as `{ id, display_name, icon }` (#2412). The conversation's author only (404 otherwise); calls recorded before migration `0116` are not counted. The chat's context panel shows them again in its Summary ("Integrations reached").
- The call journal now also holds the upstream calls of platform runs (#2412): the run's sidecar reports each call of `api_call`, each request of a MITM-delivered local integration, each operation of a remote MCP server and each `tools/call` of any other local integration (its `host` is `null`: its upstream requests are not visible), and `GET /api/integrations/calls` and `GET /api/me/connections/{connectionId}/calls` return them with `runId` set and `auth_method` `run_token`. A run's last calls are kept: the agent drains the sidecar's journal before finalizing, and the platform stops the sidecar gracefully (`SIGTERM` + grace) before removing it. Under Firecracker a timeout, a cancel or a stall still loses the calls of the sidecar's last flush interval (up to 2 s). Typed clients: `host` on those two reads is now `string | null`.
- BREAKING: `offered_to_org: boolean` is replaced by `org_offer: "available" | "on_by_default" | null` on the library, the package detail and its availability (#2428). `PUT /api/packages/{scope}/{name}/org-offer` now requires the body `{ "org_offer": "available" | "on_by_default" }` (no body, the retired `mode` field, or another value, is a `400`); it answers `201` when the offer is created and `200` when it is re-asserted or its mode changes, with `org_offer` and the `warnings[]` above. A change of mode on a standing offer is audited `package.offer_mode_changed`.
- Each call-journal row names its call (#2437, migration `0118`): `GET /api/integrations/calls` and `GET /api/me/connections/{connectionId}/calls` return `called_at` (when the upstream call started) and `call_id`, both `null` on rows recorded before the migration; `start_date` / `end_date` keep filtering on `createdAt`, the recording time, which the page order follows. BREAKING for typed clients: `request_id` is now `string | null`, `null` for a call reported by a run's sidecar, whose batch carries no per-call Request-Id. A run's sidecar retries a failed report once, and a call is stored once however often it is reported.
- A tool of the inbound MCP server that fails unexpectedly answers `{ code: "internal_error", error, request_id }` (`isError: true`), as the server's instructions promise, instead of the exception's message; the detail stays in the platform log under that Request-Id.
- Above 12 spaces within reach, the `space_id` argument of an MCP tool no longer describes each space nor lists them in an `enum`: its description gives the count and points to `get_me`, and so does a refusal's text, whose `accepted` still lists every space. The chat reads at most 20 spaces' contents before a turn (the conversation's space first, then the caller's personal space and the spaces the conversation touched) and tells the assistant how many it did not read.
- The `/internal/*` routes a run's sidecar and runner call document their `429` (the per-run-token rate limit).
- The library's activation verdict gains `not_offered`: a personal space cannot switch the package on because it is neither its own, offered, nor on by default.
- BREAKING: each capped list of `GET /api/me/context` (and of the MCP `get_me` result) is one envelope `{ data, truncated, total }`: `space.connectable_integrations`, `space.agents` and `space.skills`. The sibling fields `*_truncated` and `*_total` are removed and the entries move under `data`. A list is still whole or withheld: past 15 entries `data` is `[]`, `truncated` is `true` and `total` counts them.

### MCP clients

- `describe` takes `ids` (1 to 10 items of one `kind`) in place of `id`: the answer is `{ kind, usage?, items }`, one item per id in order, each what a lone describe returns plus its `id`; a refused item carries `isError: true` without failing the others, and a `usage` every described item shares is given once at the top (#2374). The call enters the space a lone describe of each item would; skills of several spaces need a `space_id`. A chat turn may make 30 model calls (was 16).
- Platform tools list `icons` (inline SVG, light and dark theme), and a tool result carries `_meta["dev.appstrate/presentation"]` when the server knows more of the call than its descriptor: a `call` field naming the kind of call (`operation`, `proxied_request`, `remote_tool`, `search`, `caller`), then that kind's own fields (the operation's tag and method, the subject acted on with its `icons` as MCP `Icon`s, a proxied request's batch size, a remote tool's title, and for `search` a count and its items) (#2398, #2405). The `search` and `describe` descriptors declare `readOnlyHint: true` (and `openWorldHint: true` when they may read a remote catalog), so a standard client does not ask approval for them. `GET /api/credential-proxy/tools` lists the tools' `integrations` and a remote tool's sanitised `title`. See [Showing a call](docs/guides/connecting-mcp-clients.md#showing-a-call).

## [1.0.0-beta.71] - 2026-11-24

### Module authors

Before upgrading, declare `x-appstrate-space` on documented operations whose scope cannot be
inferred from their mounted guards. The platform checks these contracts at startup. Modules
that resolve a resource's space from a database row use `withAuthorizedRow` from
`@appstrate/core/permissions`. See the [module authoring guide](apps/api/src/modules/README.md#openapi-contributions).

### Upgrade and client changes

- Follow the [upgrade procedure through migration 0113](https://github.com/appstrate/appstrate/blob/v1.0.0-beta.77/docs/deployment/UPGRADE_0113.md) before migrating the schema and reopening traffic.
- Reconnecting an integration in place requires a matching account identity and instance. A connection without a comparable identity needs a new connection and explicit reassignment of its shares, pins and schedules. Personal connection policies still apply.
- MCP clients can validate both successful `run_and_wait` responses and structured refusals against the tool’s declared output schema. Each run processes remote resource reads one at a time, limited to 48 MiB on the wire and 32 MiB of decoded contents. A concurrent read waits for the previous one to complete.
- Space and organization run lists require timestamps with a time and timezone. Send an RFC 3339 instant for date filters.
- A reporting CLI must use the public origin configured in `APP_URL`. Run events, provisioning and finalization require direct endpoints without redirects. An unavailable resource-metadata service can temporarily interrupt automatic MCP OAuth setup even with a configured issuer; retry after it recovers.

### MCP clients

The platform MCP server replaces `search_operations`, `search_integration_tools` and `describe_operation` with `search` and `describe`, and `read_file` with `read` (#2315). An MCP client re-lists its tools on its next connection; a call to a retired name answers `-32602 Unknown tool`.

| beta.70                                                  | Now                                                                                                   |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `search_operations { query, tag, limit }`                | `search { query, kinds: ["operation"], tag, limit }`, result under `operations`                       |
| `search_integration_tools { query, integration, limit }` | `search { query, kinds: ["integration_tool"], integration, limit }`, result under `integration_tools` |
| `describe_operation { operation_id }`                    | `describe { kind: "operation", id }`                                                                  |
| `read_file { uri }`                                      | `read { uri }`, which also reads `skill://` URIs                                                      |

- `search` also finds the agents the caller can read (`agents`; on the organization endpoint `granted_in` names the spaces where each is listed) and the skills it can read (`skills`). Every item carries the `id` that `describe` takes; an item's `operation_id` and an integration tool's `tool` are now `id`.
- `describe` also details an integration tool (its schemas, `usage` and connections), an agent (its launch contract at the definition a launch with `version` omitted runs, the `space` it was read in and a ready `run_and_wait` call) and a skill (its frontmatter and files, in the space the call enters; `read` of a `skill://` URI of another space answers `space_mismatch`).
- A kind a `search` names and the caller may not read in the space (integration tools in a closed or unauthorised space, the agents route refusing) is refused with an error result; a search that names no kind leaves it out. `tag` and `integration` narrow an omitted `kinds` to operations and integration tools, and are `invalid_argument` beside `kinds` that exclude their kind.
- On the organization endpoint `search` takes `space_id` as optional: without it, it searches every space the connection reaches, and each item carries `granted_in`, the spaces where it is usable (a skill keeps one item per `skill://` URI). The other tools resolve their destination from the operation, its arguments and the connection. Organization-wide operations require no space. A call that needs a destination asks when those inputs leave it undetermined. A connection, `not_ready` or `unlisted` entry of an integration tool listed identically in several spaces is one entry whose `granted_in` names them (entries that differ stay apart, each with its own), a space whose read was refused (a skill archive unavailable included) is named in the section's `unsearched`, and a search without `space_id` that read some space's agents, skills or integration tools lists those spaces in a top-level `searched_spaces`. The chat records, before the result reaches the model, the spaces a call that names none says it read; a result naming a space outside the turn, or one that cannot be recorded, is withheld.
- Where `search` and `describe` declare the `integration_tool` kind they are annotated open-world, not read-only (a listing reaches third-party servers with the connection's credential); otherwise they stay read-only.
- A search whose `kinds` does not list `integration_tool` (an `integration` filter alone included) reads remote MCP catalogs from the cache only, so it contacts no server and sends no credential. A cold catalog's tools are listed by name, and the integration is named in `uncached`. `GET /api/credential-proxy/tools` takes the same choice as `catalogs=live|cached` (default `live`) and answers an `uncached` array.
- `invoke_operation`, `call_integration_tool`, `run_and_wait`, `list_files`, `validate_package_file`, `import_package_file`, `get_runtime_capabilities` and `get_me` keep their names and arguments.

### Chat skills and commands

The three skill modes of a chat conversation (`auto`, `manual`, `strict`) become two settings: the pinned skills, injected in full, and `skill_discovery`, whether the assistant may find other skills. Only the user pins; the server owns the pinned set and reports what each pin does (#2356). The composer's `/` menu lists the skills a message can name and the agents the caller can launch.

- **BREAKING (chat API):** `skill_mode` is replaced by `skill_discovery` (boolean, default `true`), and `pinned_skills` by `pins: [{ id, status, chars }]` (sorted by `id`) on the session objects. `status` is `injected`, `over_budget`, `unavailable` (in no skill listing the turn read) or `unreadable` (its read failed, or the text was not the one listed), written by the turn that claims the conversation and `null` until a turn has evaluated the pin; `chars` is the length of the `SKILL.md` that turn read, `null` when it read none.
- New `PATCH /api/orgs/{orgId}/chat/sessions/{id}/skills`, body `{ pins?, skill_discovery? }` (strict, at least one field; `pins` any number of scoped names, held to the 64 000-character budget each turn): `pins` replaces the whole set (deduped, sorted) and drops the verdicts of the pins it removes. Answers the session object (200) and leaves `updatedAt` alone. Allowed while a turn runs; it applies from the next turn.
- **BREAKING (chat API):** `POST /api/orgs/{orgId}/chat` takes `pins` and `skill_discovery` only on the turn that creates the conversation (or an ephemeral turn); an existing conversation ignores them and changes its pins through the PATCH. The old fields are refused (400). A live turn holding the conversation is a 409 `chat_turn_in_flight`; a limit change between the turn's start and its claim is a 409 `chat_turn_scope_changed`.
- A skill a user message names with a `:skill[…]{name=@scope/name}` directive (the `/` menu's chip) is injected in full on every turn whose history holds that message, discovery on or off: after the pins, within the same budget, most recent message first, a pinned one once. It is read like a pin but gets no `skill_status` entry; one that is not injected gets a notice line. Sending a message pins nothing.
- The assistant pins nothing: a `SKILL.md` it reads serves its turn and its text stays in the history. The thread shows that read as the skill's chip with an « Épingler » toggle that stays, pressed (« Épinglée »), once the skill is pinned, and unpins it from there.
- A turn works on the caller's drafts only with package authoring on and `skills:write`: then the catalogue and the injected pins take a skill's draft when the caller has one; otherwise its published version.
- `skill_discovery: false` is the former `strict`: the turn holds no `skills:*`. With it on, the context lists the other skills of the turn's spaces, never a pinned one (a pin left out says why in a notice). A conversation that was `manual` now sees that catalogue.
- The `list_skills` tool is removed: the catalogue is in the context and `read_resource` loads a skill by its `skill://` URI.
- The skills panel shows each pin as loaded or not loaded with the reason, a footer line for changes pending until the next message, one hint on unchecking, and a gauge of the 64 000-character budget, the only limit on pins: a skill whose listed size would exceed it cannot be pinned (from the panel, the `/` menu or a read chip). The gauge also counts the skills named in the draft. Any pin can be unchecked.
- New `GET /api/orgs/{orgId}/chat/commands` (optional `spaceId`, a space the caller can act in, to read one space alone; `package_authoring`, boolean, absent = on as in the `POST /chat` body: skill drafts are listed only with it on and `skills:write`, as a turn injects them): `{ skills: [{ id, name, description, version, bytes }], agents: [{ name, title, description, packageId, icon, color }] }` (`bytes`: the size of its `SKILL.md` in UTF-8 bytes as listed, `null` when the listing gives none; `icon`/`color`: the agent's chosen appearance, `null` when none, carried by the launch prompts' `_meta["dev.appstrate/agent"]`; an agent prompt without it is left out), read with the caller's own permissions over `skills/list` and `prompts/list` on one connection closed before the answer. A half that cannot be read is empty; an unreachable MCP server is a 502.
- A user message of `POST /api/orgs/{orgId}/chat` may carry one `data-agent-prompt` part, `{ name, title }`, to launch an agent. The turn resolves `name` with `prompts/get` (the message text as `request`) before persisting the message and stores the launch instructions in the part's `data.text`; the model reads that text in place of the typed text. An unknown name, launch instructions over 64 KB, a second part, a malformed one or one carrying its own `text` is a 400 and nothing is written; a platform MCP server that fails to answer is a 502. Later turns replay the stored texts, most recent first, within 64 000 characters; older ones become a short stub.
- Data and schema (migration 0112): `strict` becomes `skill_discovery = false`; `auto` conversations lose their pinned skills, which were kept but unused and would otherwise be injected after the upgrade; `chat_sessions` gains `skill_status`.

### MCP integrations

- An MCP tool whose input and output schemas exceed the shared 8192-byte budget is degraded instead of silently dropped (#2361): its `output_schema` goes first, then the documentation keywords of its input schema, then the input schema itself (`{ "type": "object" }`, the description noting that the server validates the arguments). Tools of servers with large schemas (Google Calendar, Drive, Gmail) reappear. The steps taken are exposed as an optional `schema_reduced` array on `GET /api/credential-proxy/tools` and in MCP `describe` of an `integration_tool` (omitted when empty); in a run the sidecar logs a `tool_descriptor_reduced` warning. A name collision is the only remaining exclusion.

## [1.0.0-beta.70] - 2026-11-19

The Apple Silicon CLI builds on the supported macOS 15 runner. Production upgrades directly from beta.68 using the [maintenance procedure](https://github.com/appstrate/appstrate/blob/v1.0.0-beta.77/docs/deployment/BETA_69.md). The beta.69 tag stopped before CLI signing. Its client and operator changes are described below.

## [1.0.0-beta.69] - 2026-11-18

### Client upgrade from beta.68

Chat now belongs to the organization. Substitute the organization ID in these routes, keeping the same HTTP verb and session ID. Existing conversations migrate with `restricted=false`. Clients that need to limit a conversation to one accessible origin space can set `restricted: true` on the session. Supply `spaceId` when assigning an origin to a session that has none.

| Operation                       | beta.68                                      | beta.69                                                   |
| ------------------------------- | -------------------------------------------- | --------------------------------------------------------- |
| POST turn                       | `/api/chat`                                  | `/api/orgs/{orgId}/chat`                                  |
| GET, POST sessions              | `/api/chat/sessions`                         | `/api/orgs/{orgId}/chat/sessions`                         |
| GET, PATCH, DELETE session      | `/api/chat/sessions/{id}`                    | `/api/orgs/{orgId}/chat/sessions/{id}`                    |
| PUT read, POST stop, GET stream | `/api/chat/sessions/{id}/{read,stop,stream}` | `/api/orgs/{orgId}/chat/sessions/{id}/{read,stop,stream}` |
| GET enforced skills             | `/api/chat/enforced-skills`                  | Removed. Remove this request when opening a conversation. |

The run, schedule, notification, file and agent-persistence list handlers validate their query parameters, including the corresponding organization-wide reads. Undeclared keys now return HTTP 400. Send only the parameters declared for that operation in the assembled OpenAPI spec. For example, filter the file gallery with `runId` and schedules with `packageId`.

If an active skill archive becomes unavailable, the served skill catalogue returns an error. Retry the sync after restoring the archive. A successful listing still removes genuinely withdrawn skills from managed CLI directories.

### Operators

Follow the [beta.68 to beta.69 maintenance procedure](https://github.com/appstrate/appstrate/blob/v1.0.0-beta.77/docs/deployment/BETA_69.md) for the ordering of package publication, database and object backups, signatures and schema migrations.

- **Run `scripts/migration/0052-run-reads.sql` once after deploying** (drizzle
  `0103` creates `run_reads` and renames the stored run notifications to
  `run_failed`). It copies each run's read state out of the
  `run_completed` notifications and removes the notifications of runs that did
  not fail or time out. Until it runs, runs finished before the deploy read as
  read and the bell still lists them. The app may keep running. `0103` makes
  the previous release unable to record a finished run: do not serve both
  releases at once, and roll back by restoring the backup. Detail in
  `scripts/migration/README.md`.

- **BREAKING: run `scripts/migration/0053-migrate-runtime-tools.ts` in the release window**
  (#2197, #2199). Until it runs, every stored agent runs without the `@appstrate/platform` tools
  it had, and nothing reports it. Back up before the schema migrations. Then, with the app stopped,
  after the schema migrations and before the app serves traffic:
  1. Note an instant after the app stopped, in RFC 3339 with `Z` or an offset: it is `--before`,
     the same value on every re-run.
  2. Dry run:
     `set -a && . ./.env && set +a && bun scripts/migration/0053-migrate-runtime-tools.ts --before <instant>`
     (on the embedded database, name it: `PGLITE_DATA_DIR=<dir> bun scripts/migration/…`).
  3. The same with `--apply`. It exits 1 while a malformed manifest remains: fix it by hand, then
     re-run with the same `--before`.

  What it rewrites and what `--before` bounds: the script's header. Verification, the embedded
  database and rollback: its section in `scripts/migration/README.md`. Rehearse it on a restored
  production dump first.

- **Run `scripts/migration/0054-fold-mcp-servers.ts` before the first boot of
  this release** (#2220). A local MCP server is no longer a package of its own:
  the script folds every stored `mcp-server` package into the integration that
  referenced it and removes stored `mcp-servers:*` grants. Run it BEFORE the
  release's migrations: drizzle `0106` rebuilds the `package_type` enum without
  `mcp-server` and fails, with nothing applied, while a row of that type remains.
  **Snapshot object storage first** (buckets `agent-packages` and
  `library-packages`): `--apply` overwrites archives in place and queues server
  archives for deletion, which `pg_dump` cannot roll back. Dry run first; any
  `UNFOLDED` line must be resolved before `--apply`, which refuses (exit 1,
  nothing written) otherwise. Then `--apply` with the app stopped. Procedure
  and rollback (database dump plus storage snapshot) in
  `scripts/migration/README.md`, section "`mcp-server` packages folded into
  their integrations".

- **BREAKING: upgrade the CLI with the platform** (#2199). A CLI older than this release runs
  agents without the `@appstrate/platform` tools and without `output`.

- **Breaking: `@appstrate/module-ee` is now `@appstrate/module-billing`,
  under Apache-2.0** (#1645). The billing module (Stripe billing, credit
  quotas, usage metering, billing managers) leaves the commercial licence and
  `packages/module-ee/` moves to `packages/module-billing/`, so the whole
  repository and the published image are Apache-2.0. **A deployment that sets
  `MODULES` with `@appstrate/module-ee` must replace it with
  `@appstrate/module-billing` before upgrading**: the old specifier no longer
  resolves, and the platform refuses to boot with
  `Module "@appstrate/module-ee" could not be loaded`. Nothing maps the old
  name to the new one. The module's id in logs changes from `ee` to `billing`
  (`Module loaded {"id":"billing"}`). **The four `EE_RECONCILIATION_*`
  variables are now `BILLING_RECONCILIATION_*`** (`_INTERVAL_SECONDS`,
  `_BATCH_SIZE`, `_REPLAY_WINDOW`, `_MAX_GAP_SECONDS`): nothing reads the old
  spelling, so a value left under it is silently ignored and the setting falls
  back to its default. Rename them in the same window as `MODULES`. **The billing operation ids
  and schema names drop their `Ee` prefix** (`getEeBillingAccount` →
  `getBillingAccount`, `EeBillingPlan` → `BillingPlan`: nine operation ids and seven
  schemas):
  a client that calls an operation by id, an MCP `invoke_operation` included,
  must use the new id; paths and payloads are unchanged. Nothing else changes
  for a deployment: the `ee_*` tables, the `drizzle.ee_migrations` journal, the
  `STRIPE_*` variables and the `/api/billing/*` routes keep their names, and no
  migration runs. `verify:license-boundary` is now `verify:license-headers`:
  every source file must declare `Apache-2.0`.

- **Fixed: the runner bootstrap keeps its env across sudo-rs** (#2153).
  `get.appstrate.dev/runner` elevated with `sudo -E`, which sudo-rs (the default
  sudo since Ubuntu 25.10) ignores with only a warning, so `runner install` lost
  `APPSTRATE_RUNNER_TOKEN` and `FIRECRACKER_ARTIFACTS_PUBKEY` when run as a
  non-root user, and its downloads lost the operator's proxy settings. It now
  names them in `sudo --preserve-env=…`, which both sudo implementations honour,
  together with `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (and their lowercase
  forms), `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`. `ALL_PROXY` is not
  forwarded: the runtime ignores it. Nothing changes when the script already
  runs as root.

- **Pi SDK bumped from 1.1.0 to 1.5.2: some models leave the embedded
  registry** (#2149). Pi 1.5.2 now announces Claude Code `2.1.322` on its own,
  which Anthropic requires for recent models such as `claude-fable-5-2`
  (`claude_code_version_too_old` under 1.1.0). Its registry also drops models
  that org models may reference. No automatic remap is done: re-point each
  org model below to another model by hand, otherwise it becomes unavailable.
  - Codex (ChatGPT) subscription: `gpt-5.5` and `gpt-5.3-codex-spark` are gone.
    `PRO_PLAN_MODEL_IDS` is now `["gpt-6-astra"]`.
  - OpenCode Go: `minimax-m2.7` and `deepseek-v4-flash` are gone. They leave the
    featured models; `deepseek-v4.1-flash` replaces `deepseek-v4-flash`.
  - OpenRouter: Pi now serves the plain Claude ids (`anthropic/claude-*`,
    `~anthropic/claude-*-latest`) over `anthropic-messages`, so they leave the
    OpenRouter offer (an `openai-completions` provider). Only the `:batch`
    variants remain. Claude stays available through the Anthropic and Claude
    Code providers.
  - Anthropic and Claude Code feature `claude-fable-5-2` instead of
    `claude-fable-5-1`.
    The live model catalog follows the new Pi version: instances on this release
    read `pi-1.5.2.json`, published by `publish-model-catalog.yml` once `main`
    carries the bump; until then they run on the embedded registry only.

- **Migration `0104` adds `spaces.credential_proxy_open`** (#2204): a
  boolean, `NOT NULL DEFAULT true`, so every existing space keeps direct
  connection access open. Applied at boot, no data rewrite;
  `packages/db/schema-catalog.txt` gains the column.

- **A non-system integration whose authorization server does not support RFC 9207
  issuer identification no longer connects** (#2102). A client the platform
  provisions (DCR or client metadata document) now requires the server to
  advertise `authorization_response_iss_parameter_supported`, unless the
  integration is a system one connecting to the server its manifest fixes. Such
  a connect answers `403 authorization_server_iss_unsupported` before any client
  is registered, and the MCP-URL wizard warns about it before saving. Measured
  on 2026-10-18: Notion, Linear, Sentry, ClickUp and Appstrate advertise it;
  Canva, Atlassian, Asana, Vercel, PayPal and Square do not.

- **Auto-provisioned OAuth clients are bound to their authorization server**
  (#2102). On the first connect after the deploy, each remote MCP integration
  registers one new DCR client per authorization server, at that server's own
  redirect URI (`/api/integrations/callback/<tag>`). Clients registered before
  (issuer NULL, shared `/api/integrations/callback`) keep refreshing the
  connections they minted and are left orphaned once those are reconnected. No
  migration is needed, and none is wanted: back-filling their issuer would serve
  them again on the untagged callback. The DCR connections of a manifest that
  declares neither `issuer` nor `token_endpoint` cannot refresh through an
  unbound client and must be reconnected.

- **Run the read-only pre-flight `scripts/migration/0050-report-narrowing-overrides.ts`
  before deploying the release that carries migration `0102`** (#2043):
  `DATABASE_URL=<platform> bun scripts/migration/0050-report-narrowing-overrides.ts`
  (the image ships it, see "The image ships `scripts/migration/`" below). It
  lists the schedules whose `connection_overrides` are `[]` or a strict subset of
  a set an admin pin or an enforced org default imposes. Until now such an override
  bound just that subset; after the deploy the whole imposed set binds, so each
  listed schedule's bound set widens at its next fire. `[]` entries are expected:
  until now the run and schedule form's locked picker let a user store `[]`
  (« Aucune connexion ») under an admin pin or an enforced default for a
  non-required integration, and those schedules bind the whole imposed set after
  the deploy. Only a non-empty strict subset could not come from the interface.
  Every listed schedule is a decision for its owner before the deploy; the script
  rewrites nothing. Migration `0102` itself
  rewrites no data: every existing admin pin stays closed.
  Member pins masked under an existing admin pin or an enforced default are
  deleted at the next governance write on that (space, integration): no action
  is needed for runs, which already ignored them, but a deleted closed pin will
  no longer revive them.

- After deploying this version, run
  `scripts/migration/0047-connection-personal-shares.sql` (the app may keep
  running; PGlite: app stopped). It removes redundant personal-space shares,
  each audited. See `scripts/migration/README.md`. (#2041)

- Only where `0097` was applied before this release (staging, never production),
  run `scripts/migration/0049-org-icon-images.ts --apply` in the same window as
  `0101`, right after it: it clears the organization icons `0097` left as
  `image:<version>` and empties the `orgs` bucket. See
  `scripts/migration/README.md`. (#2046)

- Existing rows are not rewritten for the reserved package scopes (#2072). Before deploying, check that both
  queries return nothing:
  `SELECT slug FROM organizations WHERE slug IN ('inline', 'appstrate');` and
  `SELECT id, org_id FROM packages WHERE (id LIKE '@inline/%' AND ephemeral = false) OR (id LIKE '@appstrate/%' AND org_id IS NOT NULL);`.
  A row in either is data to handle with a `scripts/migration/` script, never
  left in place: a non-ephemeral `@inline/` agent is no longer served by the
  persistence read.

- **Drizzle `0108` drops `space_packages.chat_enforced`** (space-enforced chat
  skills are removed, see Removed). Whatever a space imposed is discarded with
  the column. The previous release selects the column on every placement read:
  do not serve both releases at once (deploy with the app stopped), and roll back
  by restoring the backup. No script to run.

### Changed

- **BREAKING: a file named by id is read in its own space, under `files:read` there** (#2287).
  The space may differ from the request's; the credential decides which spaces it reaches (a
  session every space where you hold a role, an API key or a token issued for one space that
  space alone). A refusal is indistinguishable from a missing file (`404`).
  - Run inputs (`input`, `context_files`, `rerun_from`): an `appfile://` needs `files:read` in
    its space, the run's own included, so a custom role, API key or OAuth client holding
    `agents:run` without `files:read` gets a `404` where it used to launch. A run may take a
    file of another space it reaches, your personal space included. Each consumed file is
    audited as `file.consumed`. Only a run of the file's own space keeps it from deletion; a
    rerun of a run whose input was deleted answers `404`.
  - MCP file tools (`read_file`, `resources/read`, `validate_package_file`,
    `import_package_file`): a file you cannot read there answers `not_found`, no longer
    `not_granted`. `invoke_operation` answers as the REST route does.
  - REST by id and lists: `GET /api/files/{id}`, `/content`, `DELETE` and `POST …/keep` act on
    the file in its own space, `files:delete` judged there, so the capabilities a read returns
    are what delete and keep do, from any `X-Space-Id`. Reading by id needs `files:read` in
    the file's space (a credential whose scopes omit it still gets `403` on `GET`); `DELETE`
    and `keep` need what they always did, `files:delete` there or being the file's creator.
    A run's file list (`GET /api/files?runId=`) follows the run-container rule of a read by
    id (its launcher, or `runs:read-all`; `runs:read` is not asked): anyone else is listed
    nothing of the run (inputs, launch uploads, outputs), and a reader its inputs each under
    the same rule.
  - The chat's MCP credential acts in one space per request for reads too: a file named by id
    (`read_file`, `invoke_operation getFile`, a run input of `run_and_wait`, `GET /api/files/{id}`)
    is read in the space the call names, never in another space the conversation acts in; its
    own uploads are read from any of them. Sessions and MCP tokens keep reading a file in any
    space where you hold a role. Its package tools (`import_package_file`,
    `validate_package_file`) authorise and place packages in that one space too: a bundle
    naming a package homed in another space of the conversation answers that package
    `not found`, as a credential pinned to the entered space does.
  - Space-pinned MCP endpoint (`/api/mcp/o/{org}/s/{space}`): every tool of the request, its
    dispatched operations included, reaches that space only (file reads, package authorisation
    and placement), so a package homed in another space is out of reach there.

- **Chat attachments are stored in your personal space** (#2287). A file dropped or attached in
  the chat goes to « Mon espace » from every screen, private to you, and adds no space to the
  conversation: a conversation limited to one space stays limited and still reads its
  attachments. They are deleted with the conversation, except one a run of the same space
  consumed: that run keeps it, detached from the conversation.

- **The chat no longer lists your connected integrations and runnable agents in
  its system prompt.** It used to read them from `GET /api/me/context` on every
  turn; the assistant now reads them with the MCP `get_me` tool, for the space
  a request concerns, when the request needs them (and an integration's tools
  with `search_integration_tools`, or its manifest with `getIntegration`). Its
  prompt keeps your identity, the spaces the conversation acts in and your role
  in each, the turn's permissions and the skills. `GET /api/me/context` is
  unchanged, and the chat's MCP connection declares `get_me` like any other
  client's.

- **Breaking (AFPS 0.13, API, CLI): a local MCP server is declared inline on
  its integration; the `mcp-server` package type is gone** (#2220). A
  `source.kind: "local"` integration now carries `source.server = { type,
entry_point, mcp_config, tools? }` and ships the server payload (`server/**`)
  in its own archive, next to `manifest.json`. `mcp_config.env` holds literal
  values merged into the runner env; the auth's `delivery.env` wins on
  conflict.
  - Removed: the `mcp-server` package type, `dependencies.mcp_servers` (the
    engine ignores this key. Use `dependencies.integrations` to declare the integration), `delivery.env.*.user_config_key`, `source.server.{name, version,
vendored}`, the `/api/packages/mcp-servers*` routes, the `mcp-servers:*`
    permissions, the `createMcpServerPackage` chat operation,
    `@appstrate/core/mcp-server-bundle` and the `afps bundle` CLI command.
    `@appstrate/core/mcp-server` stays, now reading the integration manifest
    (`getMcpServerRuntime`, `getMcpServerWorkspaceMount`, `getLocalServerEnv`);
    `@appstrate/core/integration` gains `getLocalServer` and
    `getLocalServerTools`. The `dev.appstrate/mcp-server` and
    `dev.appstrate/workspace` `_meta` keys move to the integration manifest.
  - `resolveIntegrationToolCatalog({ integration, listedTools? })`: a local
    source's catalog is its own `source.server.tools`, so
    `findUnexposedDefaultTools` judges local sources synchronously and
    `findUnexposedLocalDefaultTools` is gone.
  - The sidecar fetches the integration archive from
    `GET /internal/integration-bundle/:scope/:name[?version=]` (replaces
    `/internal/mcp-server-bundle/`): a system integration from the boot
    registry, a version from that exact published archive, no version from the
    draft. The run's agent must declare that local integration, or a connect
    grant `{ integrationId, version }` must name it. The
    `local_server_ref_missing`, `mcp_server_unresolved` and
    `mcp_server_not_runnable` drop reasons become `local_server_not_runnable`.
  - System packages `@appstrate/ssh` and `@appstrate/github-git` 1.1.0 carry
    their servers; the `@appstrate/ssh-mcp` and `@appstrate/github-git-mcp`
    packages are removed.
  - Drizzle migration `0106` rebuilds the PostgreSQL `package_type` enum and removes
    its `mcp-server` label. Run operator script `0054` before applying the DDL.

- **The integrations page lists every integration in one list with a Source
  column and filter** (API, remote MCP, local MCP). On an instance running
  `RUN_ADAPTER=process` (app config `localIntegrations` false), a local
  integration is marked « indisponible ici ».

- **Breaking (API): a run's read state leaves the notifications; the bell
  shows only what needs attention.** Every finished run used to be a bell
  notification, so the bell repeated the unread runs of the runs page, and the
  unread totals and acks lived under `/api/notifications`. Now:
  - A run's read state is its own (`run_reads`): `GET /api/runs?unread=true`
    lists the caller's unread runs (its `total` is the Runs badge),
    `PUT /api/runs/{id}/read` marks one read, `PUT /api/runs/read-all` all;
    `GET /api/agents` items carry `unread_count`, like a schedule.
  - The bell (`/api/notifications`) receives a run only when it ended `failed`
    or `timeout`, plus package shares. Opening the run reads its notification.
    Its notification type is renamed `run_completed` → `run_failed`. Its payload
    carries `agent_name`, the name stamped on the run, so the bell names an
    agent that is switched off or deleted.
  - A scheduled run refused before it starts is now unread and notified like
    any other failed run; it used to be recorded for nobody.
  - Removed: `GET /api/notifications/unread-counts-by-agent` (use
    `unread_count` on `GET /api/agents`) and
    `PUT /api/notifications/read/{runId}` (use `PUT /api/runs/{id}/read`).

- **An org integration cannot carry `_meta["dev.appstrate/platform"]`** (#2199). Only a system
  package may bind an integration to the runtime, whose tools the platform serves with the run's
  authority. Saving, forking or importing an organization integration that carries the key now
  answers `400`.

- **`appstrate run` in local mode serves the platform tools** (#2199). An integration bound
  to the runtime (`@appstrate/platform`) takes the path of the unauthenticated remote MCP
  integrations, with the run's MCP server on the instance (`/api/runs/{id}/mcp`) as its
  target, each request signed with the run's sink secret like its events. A run that reports to no
  instance starts without it (`no connection is bound to this run`).

- **BREAKING: `run_and_wait` inline defaults declare `@appstrate/platform`** (#2199). An
  inline manifest gets the `@appstrate/platform` dependency unless `dependencies.integrations`
  already names it, and its `log` tool selected in `integrations_configuration` unless either
  `dependencies.integrations` or `integrations_configuration` names it (the dependency alone
  keeps its `default_tools`); the caller's own entries are kept, so a caller selects the tools
  it wants there (`{ tools: [] }` gives a run without the platform tools). An inline manifest
  without `output` gets the open object output schema. The
  `runtime_tools` default and the `manifest.runtime_tools` argument are gone. The chat
  prompt and the `run_and_wait` descriptions say so. The default "Hello World"
  agent declares `@appstrate/platform`.

- **BREAKING: `publish_file` is a harness tool** (#2199). The runner registers it whenever its
  host supplies an uploader (`PiRunner` option `fileUploader`): every platform run has it,
  whatever the manifest declares, and a CLI run has none.

- **BREAKING: `output` is injected from `output.schema`** (#2197). A run has the `output` tool
  exactly when its agent declares a non-empty `output.schema`; without a schema there is no
  `output` tool. A run that ends without calling it gets one corrective turn, then is failed at
  finalize unless the schema validates `{}` (it requires no property). The `PiRunner`
  builds the tool in the agent container and in the CLI; the sidecar does not host it
  (`OUTPUT_SCHEMA` is not part of the sidecar env). Inline runs keep their open object output
  schema, so they keep `output`. The runner, the platform prompt's `## Output Format` section
  and the output validation at finalize read the schema the same way: an empty `output.schema`
  (`{}`) declares none.

- **A model test says what it checked** (#2148). A successful model test reads
  « Credential valid — model not tested », and the `testModel` /
  `testModelInline` descriptions state that `ok: true` covers the credential
  (validated offline for a subscription, by one lightweight provider request
  for an API key), never the model itself. The response is unchanged.

- **BREAKING (MCP): `search_integration_tools` and `call_integration_tool` replace
  `list_connections` and `api_call`** (#2205, #2206). `search_integration_tools` lists the
  tools of the integrations the caller holds a connection of in the space, each naming by
  `connection_ids` the connections it reaches, which the result lists once in `connections`
  (every field `list_connections` returned; a typed tool adds `missing_scopes` per
  connection): `{ns}__api_call`, or `{ns}__api_call__{auth}` when several auths
  expose one, for each `api_call` an integration's catalog exposes (every tool less
  `hidden_tools`, not `default_tools`), and the typed tools of a remote MCP server (see
  Added). A search by `query` or `integration` carries the first result's input schema
  and usage in `best_match`. `call_integration_tool` takes the `tool` name, its
  `arguments` and an optional `connection_id`: for `{ns}__api_call`, the `requests` batch,
  `session_id` and `max_response_bytes` of the old `api_call`, without
  `integration_package_id`, so a batch targets one integration. **An integration that
  declares no `api_call` is no longer callable through the MCP** (the old generic
  `api_call` took any integration); `/api/credential-proxy/proxy` is unchanged and still
  serves it. A namespace is the normalised package id, cut at 20 characters without a
  trailing `_`; two integrations active in the space whose namespaces are equal each take
  `_` and a hash of their own id, 6 hex digits, 2 more while one still equals another,
  where a run suffixes `_2`, `_3`, so on such a collision the names differ from a run's. An
  `{ns}__api_call__{auth}` name too long for the 56-character tool-name bound keeps
  `{ns}__api_call__` and ends with its auth part cut to fit and a hash of the tool name.
  Refusal codes: an unknown tool name passed to `call_integration_tool` is the tool result
  `unknown_tool`, a name two tools would share `ambiguous_tool` (neither is called); an
  `{ns}__api_call` batch has 45 s, past which an entry is `not_sent` or
  `no_answer_before_deadline`. The old names answer `-32602 Unknown tool`, with no
  alias: re-list the tools in the client. Each request still re-enters the proxy route
  under its guard, rate limit and access rule.

- **BREAKING (MCP): the `read_skill` tool is removed** (#2175). A skill and its files
  are read through the MCP Skills extension: `skills/list` and `skills/get` for the
  entries, `resources/read` on a file's `skill://` URI for its bytes. The access rule
  is unchanged (`skills:read`, or a skill the chat turn injected, at the definition
  injected); a refusal is `Resource not found` (`-32002`) on `resources/read` and
  `-32602` on `skills/get` instead of a `read_skill` result carrying the REST 403 or
  404, and a changed injected draft is `-32600` with
  `data.code: "injected_draft_changed"`. A client calling `read_skill` gets
  `-32602 Unknown tool`.
  The chat's model reads a skill's files with its `read_resource` tool.

- **The MCP server serves skills through the MCP Skills extension (SEP-2640)** (#2175). It
  declares `io.modelcontextprotocol/skills` in `capabilities.extensions` at `initialize` and
  answers `skills/list` and `skills/get`; `resources/read` returns a skill's files under
  `skill://<spaceId>/<scope>/<package-name>/<name>/<path>` (a draft under
  `<package-name>@draft`, readable by whoever may write the package, listed only on request: see the `dev.appstrate/definition` entry below). Entries
  carry the served `SKILL.md` frontmatter verbatim and every file's `sha256` digest and size.
  The served skill is a valid Agent Skills directory: packaging entries dropped, `SKILL.md`
  `name` set to the served name, `metadata.version` set to the published version (absent from
  a draft). The list covers every space the connection reaches (each space of an
  organization URL), and each read is checked with the caller's permissions in
  the skill's space (`skills:read` under the credential's ceiling, or a skill the chat turn
  injected, at the definition injected). A
  skill with more than 512 files or more than 16 MiB of served bytes is not served; any file
  size within that total is. Only the canonical spelling of a `skill://` URI resolves.
  `GET /api/packages/skills/served` and `GET /api/packages/skills/served/archive` (a ZIP of
  every file of one skill) serve the same entries and bytes through the package API for one
  space (`X-Space-Id`, `skills:read`), for `appstrate code sync` (#2180);
  `GET /api/packages/skills/served?definition=draft` lists the drafts the caller may read. The `skill://` grammar and the entry type live in `@appstrate/core/skill-uri`.

- **`appstrate code sync` reads skills as the MCP Skills extension serves them**
  (#2175, #2180). It lists each space's skills with `GET /api/packages/skills/served`
  (`?definition=draft` for `--source draft`), downloads each changed skill in one
  `GET /api/packages/skills/served/archive` request, checks each file against its served
  `sha256` digest and the received `SKILL.md` frontmatter against the entry's,
  and writes the bytes as served; only the `name` line of a skill renamed after a
  collision is rewritten. An entry with a file path outside its skill directory,
  two paths that are one file on a case- or normalization-insensitive disk, a name
  that is not a valid Agent Skills name (or not the last segment of its URI), a
  size or digest that is not one, or more than 512 files or 16 MiB is reported and
  not written, and the skill already on disk is kept; the other skills sync. The
  sync explains a 404 of its list route (an instance older than the CLI). The ledger compares the served digests, and the plan
  shows the served `metadata.version`. The CLI no longer normalizes skills
  itself: the server does. `--source draft` syncs the drafts the instance lists
  for you, published or not: those of the skills you may write; a draft you may
  not write is absent from the list, so it is not synced.

- **The skills served for published versions are kept in memory** (#2175). A
  published version is immutable, so `skills/list`, `skills/get`, `resources/read`
  on `skill://` and the served-skill routes of the package API read and digest it once per API process,
  then serve it from a least-recently-used cache bounded at 64 MiB of files (four
  skills at the SEP-2640 limit). The access rule runs on every call, before the
  cache. Drafts and system skills are read on every call.

- **A draft the chat turn injected and that changed since is refused explicitly on
  `skill://`** (#2175). `skills/get` and `resources/read` answer JSON-RPC
  `-32600` with the `injected_draft_changed` message (the next turn injects the
  current draft) instead of `Resource not found`. `skills/list` leaves that skill
  out and lists the others.

- **`skills/list` lists drafts on request, and a draft's entry names its
  `lock_version`** (#2175). With `dev.appstrate/definition: "draft"` in the
  request `_meta`, `skills/list` lists the drafts the caller may read at their `@draft`
  URIs, the entries `GET /api/packages/skills/served?definition=draft` serves (one server
  function); without it, the list holds the published skills. A draft's entry
  carries `_meta["dev.appstrate/lock_version"]`, the `lock_version` of the draft its
  files and digests were read from, read under the draft lock.

- **The chat's model reads platform resources with a `read_resource` tool** (#2175).
  It runs `resources/read` on the platform MCP server only, and returns each content
  whole within the bounds of the platform's file reads: its text up to 1 MiB, or a
  binary file's base64 in `blob` up to 700 KiB; a larger content returns its size and
  a note.

- **The chat reads the skills it injects through the MCP Skills extension**
  (#2175). A chosen skill is listed by `skills/list` (the caller's draft when the
  drafts list holds it, else the published version) and its `SKILL.md` read by
  `resources/read`, over a platform MCP connection with the caller's own
  permissions and no injected-skills claim, closed before the turn's connection
  opens; the chat no longer reads `GET /api/packages/skills`. An injected draft is
  pinned by its entry's `dev.appstrate/lock_version`, and a `SKILL.md` whose bytes
  do not match the `sha256` digest its entry lists (a draft saved between the list
  and the read) is not injected: the skill gets its could-not-be-read notice. Each injected `<skill>` tag
  carries its `uri`, and the prompt teaches `read_resource` on that URI for the
  files a skill references. In the `auto` mode, the skills the model may load are
  listed the same way, each with its `skill://` URI, and the model loads one with
  `read_resource`: the list is whole (no `(list truncated)` marker, no `listSkills`
  call) and no longer comes from `GET /api/me/context`. Each line names the skill
  by its id, its published version and its URI, followed by its description (the
  served frontmatter carries no display name). A draft is listed only when the
  turn itself may read it (it keeps the caller's `skills:write`, which the
  authoring switch drops); otherwise the line is the published version's, and a
  skill never published is not listed. A chosen skill the caller reads neither as
  a draft nor published (a never-published skill chosen by someone who may not
  write it) gets its not-available notice. In the `manual` mode, the model lists
  the skills on the user's request with the chat's `list_skills` tool, which
  relays `skills/list` (drafts with `definition: "draft"`) over the turn's own
  MCP connection, so it lists only what the turn's `read_resource` reads, and
  loads one with `read_resource`; `list_skills` is registered on a `manual` turn
  holding `skills:read` alone. The read of a turn's skills is bounded to 10 seconds; a
  failed list or read is logged. `AppstrateMcpClient` gains `listSkills`, which
  follows `nextCursor` and accepts an entry whose `resources` is `"dynamic"`.

- **BREAKING (CLI, MCP): agents are prompts of the MCP server, and `code sync`
  syncs skills only** (#2172). The Claude Code plugin's `/appstrate:run-<agent>`
  commands become MCP prompts of the organization's server: `prompts/list`
  offers one `run-<agent>` prompt per agent you can launch, in every space of
  the connection where you hold what `run_and_wait` needs, and `prompts/get`
  renders its launch instructions at the agent's latest published version,
  with one optional free-text argument, `request`. Claude Code lists them as
  `/mcp__plugin_appstrate_appstrate__run-<agent>`; every MCP client that
  supports prompts (not only the plugin) gets them, and the model cannot
  trigger one on its own. The same agent in a second space is
  `run-<space name>-<agent>`, another agent with the same name
  `run-<scope>-<agent>`. An agent with no published version has no prompt, and
  `--source draft` no longer applies to agents. `appstrate code sync` writes
  and reads no agent: a space is a sync source only where your role holds
  `skills:read`, and the next sync removes the installed `run-<agent>`
  directories through the ordinary removal of entries the catalogue no longer
  lists. `--space` and `syncSpaces` no longer select agents.

- **`run_and_wait` waits within a `wait` budget, with or without a progress token** (#2169).
  A new `wait` argument (integer seconds, counted from the start of the call) sets how long the
  MCP tool waits for the run: 50 s when omitted, `0` for none, clamped to 30 min. When the wait
  ends first, the call returns `done:false` with the run `id`, to be resumed with `getRun`. A
  call carrying a `progressToken` used to wait up to 30 min, past the fixed per-call timeout of
  some clients (the Claude connector cuts a tool call at 230 s, whatever the progress), which
  lost the call; a call without one waited 45 s. Progress notifications are still sent during
  the wait. `wait` takes non-negative integer seconds only; a wait longer than 55 s chains reads
  of `GET /api/runs/{id}?wait=`, whose behaviour does not change (`true`/`false` or integer
  seconds, 55 s ceiling, no wait when omitted).
  The in-app chat is not offered `wait`: its wait still descends from the turn budget.
- **`api_call` returns a redirect off `authorized_uris` instead of failing** (#2154). When an
  allowlisted upstream answers with a 3xx whose `Location` lies outside the auth's
  `authorized_uris`, the call no longer fails with `unauthorized_target`
  (`Redirect blocked (unauthorized): host=…`; `403` on `POST /api/credential-proxy/proxy`,
  status `0` with that code on the sidecar `api_call`, `ApiCallFailureError` in the CLI
  resolver). The 3xx comes back as the upstream sent it (status, `Location`, body), and the
  caller fetches the URL itself if it wants to. Nothing is sent to that host, not even a DNS
  lookup, so the credential never reaches it. Example: GitHub Actions logs
  (`/actions/jobs/{id}/logs`), which redirect to signed blob-storage URLs. A call that
  substitutes a `{{credential_field}}` keeps the refusal, because an upstream often copies the
  query string into `Location`. Redirects to an allowlisted host are followed as before, and the
  SSRF checks do not change.
- **OAuth connect to remote MCP servers is hardened** (#2102, #2078, #2084). Each DCR client
  is registered at, bound to and called back on its own authorization server. A server whose
  metadata does not list PKCE S256 is refused before any client is provisioned, with
  `403 authorization_server_pkce_unsupported` (MCP 2026-07-28). A server whose metadata does
  not answer (network failure, timeout, 5xx) gives a retryable
  `503 authorization_server_unreachable` instead of a "register a client manually" 403.
  A client the platform provisions for an integration other than a system one needs a server
  advertising RFC 9207 `iss`, else `403 authorization_server_iss_unsupported`; discovery warns
  with the same code.
  `offline_access` is requested when the server's `scopes_supported` lists it, and is never
  reported as a denied scope, since issuing a refresh token is the server's decision.
- **Agent persistence: one visibility rule for pinned slots and memories** (#2070). A caller holding
  `persistence:delete` (admin, builder) who names no actor in `GET /api/agents/{scope}/{name}/persistence`
  now sees every actor's memories, as it already did for pinned slots, with or without `runId`. A
  colleague's run page now lists that run's memories. On the agent page, "Mine" now covers only the
  signed-in user's rows; other actors' rows get their own "Other actors" filter and badge.
- **Connection use and sharing are separate** (#2041). “Multi-space use” describes the owner's
  reach; the sharing control grants access to other members. “All spaces” includes current and
  future team spaces and hides the individual list. Any effective withdrawal switches atomically
  to specific-space sharing, preserving pin checks and schedule revocation. Personal spaces are
  excluded from sharing targets and rejected by the API.

- **Organizations, team spaces and agents carry one visual identity,
  `{ icon, color }`** (#2046), both always present on the wire, both nullable.
  `icon` is `lucide:<name>`, `emoji:<one emoji>` or, on an organization only, an
  image held inline as a base64 data URI (`data:image/webp;base64,…` or
  `data:image/png;base64,…`, at most 12 000 bytes and 256×256 px; the audit log
  records it by a hash, never its bytes). A written emoji must be exactly one
  emoji of Unicode's RGI set and is stored in its RGI form, the only rewrite
  being a U+FE0F added or removed (`❤` → `❤️`, `👍️` → `👍`, `1⃣` → `1️⃣`).
  `color` is a palette key (`neutral`, `blue`, `emerald`, `violet`, `amber`,
  `rose`, `cyan`, `pink`, `orange`); `null` means a hue derived from the id,
  never `neutral`. An organization's pair is returned by `GET /api/orgs`,
  `GET /api/me/orgs` and invitation accept and written by `PATCH /api/orgs/{id}`;
  a space's by the space routes and `PATCH /api/spaces/{id}`, which refuses both
  on a personal space (`409 personal_space_immutable`): it has no identity of
  its own. An agent's is its manifest `icon` and `_meta["dev.appstrate/ui"].color`,
  on the list and the detail, `null` when absent or, for the colour, not a
  palette key. Migrations `0097_org_logo` (a nullable `organizations.logo`), then
  `0101_identity_appearance` (renames it `icon`; adds `color` to organizations,
  `icon` and `color` to spaces; caps each `icon` at 16 384 bytes with a CHECK).

- **The dashboard is redesigned** (#1937): settings and preferences open as
  routed overlays, every real dialog has a URL, tables share one component, and
  one connection menu and one model picker serve every screen. SPA routes moved
  without redirects: `/library` is `/catalogue/<type>` (its per-space table
  `/catalogue/<type>?view=spaces`), `/webhooks`, `/end-users` and
  `/org-settings/space/*` live under `/workspace-settings/*`, and
  `/schedules/new` and the `…/edit` routes are gone (editing happens in a
  package's settings). The API changes behind it:
  - **Run lists.** `GET /api/runs`, `GET /api/agents/{scope}/{name}/runs` and
    `GET /api/schedules/{id}/runs` take several comma-separated `status` values
    (an unknown one is a 400 for the whole list) and a `q` search over agent,
    error and run number (400 above 200 characters), applied before pagination.
    In the OpenAPI spec `status` becomes an array of the status enum, serialized
    `style: form, explode: false` (`status=failed,timeout`), so clients generated
    from the spec type it `string[]`.
  - **Runs carry `model_error`** (migration `0098_run_model_error`, three
    nullable columns, no backfill): a run that failed on a model call names its
    `category`, the provider's HTTP `status` and its own sentence, classified
    once at finalize. Also on the `run_update` realtime event (`modelError`) and
    in the MCP `run_and_wait` result.
  - **`POST /api/models/apply`** (new) applies a model-provider choice in one
    transaction: an optional new credential, models enabled or disabled, the
    default. It honours `Idempotency-Key`, which widens the core set of
    idempotent routes to five.
  - **`GET /api/org-roles`** (new, read-only, any member): the four org roles
    and the org-level permissions each grants, modules included, so the SPA no
    longer mirrors the role matrix.
  - **`GET /api/library` is open to every member** (still refused to a
    delegate): it was 403 below admin, and now answers each caller the union of
    the per-space library pages it could open. Each package carries
    `activation[]`, the verdict of the activation routes served in advance:
    `{ spaceId, activate, deactivate }`, each `allowed`, `not_shareable` or
    `forbidden`.
  - **`GET /api/integrations`** takes `q` and `id` (comma-separated), and each
    item carries `source_kind` (`local` | `remote` | `none`) and `server`.
  - **Org members carry `spaces`** (`OrgDetail.members[]`, and the response of
    `PUT /api/orgs/{id}/members/{userId}`): the spaces the caller can see the
    member in.
  - **Model-provider credentials carry `serves_model_ids`**: on a personal
    credential, the organization models left to members' own credentials that
    it pays for; `[]` on an organization or built-in credential.
  - **Files**: `GET /api/files` takes `q` (by name, inside the existing
    visibility filter).
  - **Schedules**: `GET`, `POST` and `PATCH /api/schedules/{id}` return an
    `ETag`, and a `PATCH` carrying `If-Match` answers `412` when the schedule
    moved since it was read. When the caller writes a schedule for itself and
    holds exactly one connection for an integration the set leaves unpicked, the
    server now names it and stores it in `connection_overrides` — on every
    `POST` or `PATCH` of an enabled schedule, a rename included — where it used
    to answer `409 must_choose_connection`.
  - **Manifest validation**: `errors[]` items carry `line`/`column` on a YAML
    syntax error.
- **An integration's `INTEGRATION.md` reaches the agent as a file, not inlined
  in the prompt** (#2005). The run bundle carries each integration the run uses
  at the version the run froze, written to `.pi/integrations/<id>/`; the
  prompt lists them in an `<available_integrations>` catalog (name,
  description, path of the doc) and the agent reads the doc before its first
  call. The doc is no longer cut at 50 KB, and it is the one of the version the
  run executes, not the integration's draft. The prompt's own `### Skills`
  list is removed: Pi already lists the skills from their `SKILL.md`
  frontmatter, so the agent saw each skill twice, with two descriptions.
  - **Agent export** (`GET /api/agents/{scope}/{name}/bundle`) carries the same
    integration members, frozen as a run freezes them: an integration pin no
    version satisfies answers `422 dependency_unresolved`, and an export of an
    agent that declares integrations needs `integrations:read`. An API key
    minted without that scope now gets a 403 on such an export.
    Each integration member must also be readable by the caller in one of its
    spaces: one confined to a space the caller cannot read fails the export
    with `404 not_found`. Under `restrict_package_copy`, each integration
    member also needs `integrations:share` in its home space, as its own
    `download` does (`403 package_copy_restricted`).
    The export applies no dependency override, so
    `appstrate run <agent>@draft --local` on an agent that depends on a
    never-published integration now answers that same 422, as a server-side
    run without `dependency_overrides` does.
  - **`INTEGRATION.md` sent as the JSON `content` field** of
    `POST /api/packages/integrations` or of an editor save is now stored with
    the package's files, so the versions published from it carry the doc.
    Before, it reached only the draft column, and a version published from
    such a draft had no `INTEGRATION.md`: republish one to give runs its doc.
    An empty `content` now removes the stored `INTEGRATION.md`, so the next
    version published carries no doc, instead of the previous one. Saved with
    `operations`, `content` is applied first and they apply on top, as for a
    skill's `SKILL.md`; before, it was ignored.
  - **A run on an integration's draft** whose manifest is saved between the
    freeze and the bundle starts the tools it froze without the doc (a
    warning is logged), rather than with a doc written for other tools.
  - **An integration member is bundled alone**: the dependencies its own
    manifest declares (a `dependencies.skills` entry, say) are not bundled.
  - **Integrity**: a declared integration whose stored archive no longer
    matches its published hash fails the run (`bundle_integrity_mismatch`),
    even when the run does not start that integration, as for a skill. A
    missing archive or a signature-policy refusal only withholds its doc.
  - **System integrations** are served into the bundle from the registry
    loaded at boot, at the version that registry holds.
  - **`AFPS_SIGNATURE_POLICY`** applies to an organization's published
    integration when a run fetches it. Under `required`, an unsigned or
    unverifiable one is left out of the bundle with a warning: its doc is
    withheld from the agent, and the run is not failed for it.
  - **`appstrate run`** on an exported agent wires the integrations'
    `{ns}__api_call` tools, since the bundle now carries their manifests, and
    shows the same catalog for the integrations it wired. With
    `--local --integrations local` it therefore needs credentials for every
    `api_call` integration the exported agent declares, as a local bundle
    read from disk already did.
- **BREAKING: an admin pin or an enforced org default is a floor, and an
  override no longer narrows it** (#2043). Its connections are always bound,
  whatever a run's or a schedule's `connection_overrides` or a member's pin say.
  An override naming only imposed connections, or `[]`, is a no-op (`[]` means
  "no addition", never "no connection"); before, it bound just that subset. Under
  an imposed set the selection is the launch override, else the member's pin when
  the admin pin allows additions, else nothing: a soft org default and the actor
  fallback add nothing. An override naming a connection outside a set that
  allows no additions is still refused (`override_outranked`), at the run, the
  API, the MCP tools and a schedule write. `[]` on an integration the agent marks
  `required` is no longer refused at the write (the `400 validation_failed` item
  `required_integration_unbound` and its entry in `OVERRIDE_REFUSAL_CODES` are
  gone): under an imposed set the floor binds; elsewhere the resolver answers it
  as a `409 missing_integration_connection` item (`source: run_override` at a
  launch, `schedule_override` at a schedule write) and as a `400` item on
  `integrations.<id>` from the inline `/validate`. A floor plus additions above
  20 connections is refused with the new `connection_set_too_large` (in
  `CONNECTION_RESOLUTION_ERROR_CODES`), never truncated. Each bound connection
  carries its `source` in the run's snapshot: `admin_pin` or
  `org_default_enforced` for the floor, `run_override`, `schedule_override` or
  `member_pin` for an addition. Under a closed imposed set of two connections or
  more, a member can no longer narrow it to one: a locally executed run
  (`POST /api/runs/remote`) is refused with `remote_binds_one_connection` until
  an admin changes the pin. Removing an imposed set (deleting an admin pin or an
  enforced org default, or writing the default with `enforce: false`) disables
  (`connection_set_unnamed`), in the same transaction, every enabled schedule it
  governed that nothing governs afterwards and whose `connection_overrides` for
  the integration strictly narrows the removed set (fewer of its connections, `[]`
  included; ids compared case-insensitively): without the set it would bind fewer
  connections than written. The org default `PUT` removes their jobs and audits
  them. A schedule write storing `connection_overrides` while the admin pin or org
  default of one of its integrations changes answers the new
  `409 schedule_governance_changed` and writes nothing. The credential proxy
  outside a run is unchanged.

- **BREAKING: governance writes delete member pins, and a member pin write can
  be refused** (#2043). No member pin survives under a closed imposed set. Every
  admin pin `PUT` or `DELETE` where the pin is, or was, closed, and every org
  default `PUT` or `DELETE` where the default is, or was, enforced, deletes in
  the same transaction the member pins of that space and integration (that
  agent's for a pin, every agent's for a default); the audit records list them as
  `memberPinsCleared: [{ userId, agentPackageId, connectionIds }]`. Migration
  `0102` makes every existing pin closed, so the first admin write to one deletes
  the member pins it was masking, and deleting a closed pin no longer revives
  them. An open pin written where there was none, rewritten, or deleted keeps
  them, except the ones strictly narrowing its connections on a delete and all of
  them where the space enforces a default (it governs once the pin is gone); a
  schedule that relied on a deleted pin is disabled like the others above.
  `PUT /api/me/integration-pins/…` now answers `409 connection_additions_blocked`
  under an admin pin closed to additions, an enforced org default, or an open pin
  under one, and `409 connection_set_too_large` under an open pin when the set
  takes the imposed connections past 20; before, it always succeeded. Nothing is
  stored; `DELETE` is always allowed.

### Removed

- **`log`, `note`, `pin`, `recall_memory` and `run_history` leave the sidecar and the CLI**
  (#2199). They are tools of the `@appstrate/platform` system integration, which an agent gets
  as `appstrate_platform__<tool>` by declaring its dependency, served by the run MCP server.
  `GET /internal/run-history`, `GET /internal/memories`, the sidecar's runtime-event journal,
  `GET /runtime-events` and the `RUNTIME_TOOLS_JSON` env var are removed, and `appstrate run`
  no longer registers them as local tools; `@appstrate/runner-pi` drops
  `RUNTIME_INJECTED_TOOLS`, `buildRuntimeToolFactories`, `buildRuntimeToolExtensions` and its
  `./runtime-tools` export.
- **BREAKING: the finalize contract carries no memories, pinned slots or logs** (#2199).
  `POST /api/runs/{id}/events/finalize` ignores `memories`, `pinned` and `logs`, and
  finalize writes neither `package_persistence`, `runs.checkpoint` nor a run log from them:
  `note`, `pin` and `log` write when the tool is called. `@appstrate/afps-runtime` drops
  `RunResult.memories`, `RunResult.pinned`, `RunResult.logs`, `Memory`, `PinnedSlot`,
  `LogEntry` and `LogLevel`.
- **`memory.added`, `pinned.set` and `log.written` are no longer canonical run events**
  (#2199). Nothing emits them: `note`, `pin` and `log` write server-side. Ingestion writes no
  row for such an envelope; `@appstrate/afps-runtime` removes its canonical-events module (see
  its CHANGELOG) and its reducer reads `output.emitted` only; the L4 conformance script does not
  contain them, and `appstrate run` prints no `+ memory:` line.
- **The `_meta["dev.appstrate/events"]` channel is removed** (#2199). The runner's
  `output` and `publish_file` tools emit their event through the `emit` their
  handler receives, and the sidecar no longer strips the key from third-party tool results.
- **BREAKING: the `runtime_tools` manifest field is removed** (#2199). An agent gets
  `log`, `note`, `pin`, `recall_memory` and `run_history` by declaring the
  `@appstrate/platform` integration (`integrations_configuration` restricts the
  selection); `output` and `publish_file` are harness tools. The field leaves the
  `AgentManifest` OpenAPI schema and the AFPS agent JSON Schema, and the agent editor loses
  its Tools tab. Nothing reads it any more: `scripts/migration/0053` moves the stored agents
  (see Operators). Because it rewrites the jsonb manifest of every agent version, a version
  signed before it exports unsigned (see `SECURITY.md`, package signatures) and is refused on
  import under `AFPS_SIGNATURE_POLICY=required`; the archive a version download serves is
  unchanged, so an agent imported from one still carries `runtime_tools` and has none of the
  platform tools until it declares the integration.

- **BREAKING: `@appstrate/core` removes its runtime-tool exports** (#2197, #2199):
  `@appstrate/core/runtime-tool-defs`, `@appstrate/core/runtime-tools-catalog` and
  `@appstrate/core/runtime-event-drain`, and the `runtime_tools` helpers of
  `@appstrate/core/validation`. The full list is in `packages/core/CHANGELOG.md`.

- **BREAKING: space-enforced chat skills are removed** (#2265). A space can no longer
  impose skills on its chat: a conversation spans several spaces, so a per-space
  imposition has no single space to read from. Removed: the `chat_enforced` field of
  `PATCH /api/spaces/{spaceId}/packages/{scope}/{name}` (now a `400` unknown field, the
  body is strict), `SpacePackage.chat_enforced`, the library placement's
  `chat_enforced` and the library package's `published` (it only told whether a skill could
  be enforced), `GET /api/chat/enforced-skills`, the error codes
  `chat_enforced_not_skill`, `enforced_skills_limit`, `enforced_skills_budget` and
  `enforced_skills_unavailable` (`503`), the audit actions `package.chat_enforced` and
  `package.chat_released`, the catalogue sheet's « Imposé dans le chat » switch and its
  confirmation, the picker badge « Imposée par l'espace » and
  the composer's read-only indicator. The column `space_packages.chat_enforced` is dropped
  by drizzle migration `0108_drop_space_packages_chat_enforced`: whatever a space imposed
  is discarded; the migration is one-way, roll back by restoring the backup. The core
  exports removed with it are listed in `packages/core/CHANGELOG.md`.

### Added

- **Tool events name the integration tool they call** (#2233). The `appstrate.progress` start
  and end events of a call to an integration's tool carry `data.integration`:
  `{ id, tool, title? }`, the integration's package id, the tool's name on its server and its
  title when the server gives one (`tool` and `title` are each sanitised and capped at 512
  bytes). `data.tool` stays the name the model called. The sidecar's host and the CLI stamp it on
  each tool they expose (`_meta["dev.appstrate/integration"]`); the platform's own tools
  (`@appstrate/platform`) and `api_call` / `api_upload` carry it too, the runner's `output` and
  `publish_file` do not. Runs recorded before this release have none.

- **System integration `@appstrate/platform`** (#2199). Runtime-bound
  (`_meta["dev.appstrate/platform"]`), without auths, its catalog is `log`, `note`, `pin`,
  `recall_memory`, `run_history` and `notify`. All but `notify` are selected by default:
  `notify` reaches people, so an agent gets it by selecting it. Its tools exist only inside a
  run: outside one, the credential proxy considers no runtime-bound integration, so
  `GET /api/credential-proxy/tools` (and `search_integration_tools`) never lists it and
  `POST /api/credential-proxy/tools/call` naming it answers `404`, before any request to its
  declared URL.

- **Run MCP server: `POST /internal/mcp` and `POST /api/runs/{id}/mcp`** (#2199).
  One stateless Streamable HTTP MCP server serves the `@appstrate/platform` tools
  for one run, and each tool writes at call time: `log` a run log (message up to 2 000
  characters), `note` an archive memory (up to 2 000 characters, refused beyond rather than
  cut), `pin` a pinned slot (and, for `checkpoint` with an object content, the run's checkpoint
  snapshot `run_history` returns), `notify` a notification. The sidecar authenticates `/internal/mcp` with the run
  token (a run that is not `running` answers 403). The host executing a remote run reaches
  `/api/runs/{id}/mcp` with the Standard Webhooks signature it already puts on the run's
  events, over the exact request body, so the credential lasts as long as the run's sink, not
  a session: a bad signature answers 401, a replayed `webhook-id` 409, a closed sink 410, and a
  platform-origin run 404 (its sidecar serves these tools, restricted to the agent's selection).
  `/internal/mcp` allows 200 requests a minute per run token (429 beyond), every verb counted;
  `/api/runs/{id}/mcp` allows 200 signed POSTs a minute per run. Both refuse a JSON-RPC batch
  with 400 and answer 405 (`Allow: POST`) to every other verb, GET included.

- **`notify`: an agent sends an in-app notification from inside its run** (#2200).
  A tool of `@appstrate/platform`, `notify({ title, message })` (title 1–100
  characters, message 1–500) writes an `agent_message` notification, linked to the
  run, to the run's recipients (those of its read state): the member or end-user
  who triggered it, else the organization's owners and admins. Each recipient gets
  one per run; a second call, a run with no recipient (an inline run) and
  arguments outside the schema are tool errors that write nothing. The bell
  renders it with its title, message and a link to the run. `GET /api/notifications`
  adds the `agent_message` kind (payload `packageId`, `title`, `message`);
  migration `0105` restates the `notifications_type_valid` CHECK. The bell shows it at its
  next refresh — when the run ends, on reconnect, or at its five-minute poll — not instantly.
  Opening the run reads it, like a failure notice. An agent gets it
  by selecting it: it is not in the integration's `default_tools`, and the agents
  `scripts/migration/0053` rewrites keep an explicit selection without it.

- **`appstrate run --local` wires unauthenticated remote MCP integrations**
  (#2198). For an integration with `source.kind: "remote"` and no `auths`, the
  CLI connects to `source.remote.url` itself and exposes each tool the agent
  selects (`integrations_configuration.<id>.tools`, else `default_tools`), minus
  `hidden_tools`, as `{ns}__{tool}`, named as on the platform. Requests go
  through the same SSRF guard as the CLI's `api_call` calls: the declared host
  is reachable, a redirect to a blocked range is refused. A server the CLI
  cannot reach, a connection and `tools/list` that take more than 10 s, a
  failing `tools/list`, an SSE transport or a `{$variable.<name>}` URL template
  leaves the integration unavailable: the agent is told and the run starts
  without it.
  Authenticated remote integrations and `local` sources stay unavailable to a
  local run; `--integrations none` wires none.

- **The typed tools of a remote MCP integration are callable outside a run**
  (#2206). `search_integration_tools` lists, for an integration backed by a
  remote MCP server, the tools its catalog selects (the `tools_policy` keys, or
  everything the server lists under `allow_undeclared_tools`, less
  `hidden_tools` and the connect tool), named `{ns}__{tool}` and described by
  the server's `tools/list`. The name is a function of the upstream name alone,
  whatever the listing order, the connection listed with or the other tools:
  `{ns}__{tool}` when that is a valid tool name (56 characters at most, the body
  in `[A-Za-z0-9_-]`), the tool is not named `api_call`, `api_upload` or a
  `…__{auth}` form of either, and its name does not end in `_` and 8 hex digits
  (nor is 8 hex digits alone); otherwise the upstream name with each other
  character made `_`, `_` runs collapsed, cut to fit, stripped of leading and
  trailing `_` and always followed by `_` and 8 hex digits of its hash, so a
  hashed name holds no `__` and never equals a plain one (two hashed names
  still equal, a hash collision, are both dropped and logged; a run keeps a
  transformed name's plain form while it is free, so there the name differs
  from a run's). The catalog
  is read through the credential proxy with the connection the proxy selects (when several qualify, the first of the caller's
  own connections it accepts, never a colleague's shared one the caller did not
  name; sanitised; cached 5 minutes per connection, integration version and
  rendered server URL, read only after that selection, at most 128 catalogs
  per replica; at most 500 tools of names up to 128 characters and 512 KiB of
  descriptors, a longer catalog reported by a `note` and, on the listing route,
  in `truncated_catalogs` with the number of tools read, `listed_tools`; a
  declared output schema
  relayed as `output_schema`). A server that cannot be listed leaves the names,
  marked `catalog_unreadable`; one the proxy refused to list for the caller, or
  whose server refused the connection's credential, comes back in `unlisted`
  with that refusal. `call_integration_tool` sends one `tools/call` through the proxy, on
  the named `connection_id` or the connection selected for that tool:
  `409 insufficient_scopes` with `missing_scopes`, `required_scopes` and
  `remedy`, or `must_choose_connection` with the candidates, both before
  anything is sent (every auth of the integration serves a typed tool). A
  JSON-RPC error -32602 (Invalid params) the server answers to the `tools/call` is
  `422 upstream_invalid_params`, any other `502 upstream_mcp_error`
  (`mcp_error: { code, message }`, the message bounded), an answer over the
  exchange bound (2 MiB, or the proxy's `max_response_bytes` when lower)
  `502 upstream_response_too_large` (at once, as JSON or as an event stream),
  -32602 answered to anything but the `tools/call` itself (the handshake, which
  MCP uses for an unsupported protocol version) `502 upstream_mcp_error`,
  a 401 or 403 of the server `502 upstream_credential_rejected`
  (`upstream_status`, and the proxy's `credential` verdict when its forced
  refresh judged the rejection), no answer within 45 s `504 upstream_timeout`,
  each with its `Proxy-Status` (`received-status` on a credential rejection and
  on a JSON-RPC error, the status the error came in, with
  `error=http_request_error` on `upstream_invalid_params` and
  `error=http_protocol_error` on `upstream_mcp_error` and on a `bad_gateway`
  that received an answer); the server sync of
  `POST /api/integrations/{packageId}/discover` answers the same codes (its
  timeout 20 s, never `upstream_invalid_params`: it sends no arguments) where it
  answered `bad_gateway`. The result
  keeps no reserved `_meta` key, on the result or on any content block: a key
  whose prefix (before its first `/`, in any case) is `dev.appstrate`, or has
  `modelcontextprotocol` or `mcp` as its first or second label (`mcp/`,
  `io.modelcontextprotocol/`, `dev.mcp/`, `api.modelcontextprotocol.org/`).
  Past 256 KiB the result is cut so that its JSON stays within 256 KiB: a text
  block that does not fit is cut on a character boundary, any other is
  replaced by a note while one fits, a closing note counts what was cut or
  dropped, and `_meta["dev.appstrate/truncated"]` is set.
  The call journal records one row per `tools/call` (that exchange, not a later
  one of its session), a timeout included, and one per listing that reached the
  server, a refused or unanswered handshake
  included (one row for the sync as well), and a listing reaching a server
  goes through the forced refresh on a 401, which can rotate the stored OAuth
  tokens, and can flag the connection on a credential refusal, as a call does:
  a search is annotated neither read-only nor idempotent. A
  listing waits 20 s for all its servers (5 s when `call_integration_tool`
  resolves its tool by name, keeping resolution and call under a client's
  60 s), and no longer than its request: a catalog not read by then is listed
  `catalog_unreadable` and read on for the next listing, and no further server
  is contacted. Resolving a name its catalog is not there to prove — not
  declared, under `allow_undeclared_tools`, and not an upstream name exposed as
  itself (a name ending in `_` and 8 hex digits never is) — answers, in
  `unlisted`, `503 tool_catalog_unavailable` and sends nothing: the catalog
  could not be read, `listing_failure` naming why when known (the proxy's
  problem code, or `timeout`); retryable, a later listing may read it. Tool names are unique in a space: a namespace equal to another
  active integration's after normalisation (cut at 20 characters, without a
  trailing `_`) takes a hash of its package id, and a name never depends on the
  caller's connections. The listing gives the connections the tools reach
  once (`connections`), each tool naming its own (`connection_ids`, a typed
  tool's `missing_scopes` per connection). Both routes answer `Cache-Control: no-store`, like
  `/proxy`. Two routes
  back the tools, `GET /api/credential-proxy/tools` (the tools, `not_ready`
  and `unlisted`) and
  `POST /api/credential-proxy/tools/call`, under the access rule of
  `/api/credential-proxy/proxy` outside a run, each with its own rate-limit
  bucket, and both kept out of the MCP operation catalog like `/proxy`.
  `search_integration_tools` also lists, in `not_ready`, the integrations
  active in the space the caller has no usable connection of and that offer a
  tool outside a run, each with the
  `proxy_connection` verdict of a call naming none (`none`,
  `needs_reconnection`, `not_permitted`, `default_unavailable`, `unusable`) and
  the selection's `refusal` item, whose `connect_url` (run launch's minter and
  policy, `integrations:connect`) connects or reconnects it. The MCP exchange
  of the editor's server sync and of these routes share one proxy adapter;
  `stripForgedRuntimeEvents` moves from the sidecar to
  `@appstrate/mcp-transport`, which both consume, beside the relay's wider
  `stripReservedResultMeta`.

- **A space can close direct access to its connections** (#2204). A space
  admin turns off « Direct connection access » in the space settings
  (`credential_proxy_open: false` on `PATCH /api/spaces/{id}`, a new column
  `spaces.credential_proxy_open`, default `true`, migration `0104`). The
  credential proxy then answers calls that name no run
  (`GET /api/credential-proxy/connections`, `GET /api/credential-proxy/tools`,
  `POST /api/credential-proxy/tools/call`, `/api/credential-proxy/proxy` without
  `X-Run-Id`) and the authenticated `POST /api/integrations/{packageId}/discover`
  with `403 credential_proxy_closed` for every role,
  organization owners and admins included, and the MCP tools
  `search_integration_tools` and `call_integration_tool` are not declared for
  that space; `get_me` stops naming them there. On the organization URL, a
  call whose `space_id` names that space is refused with
  `credential_proxy_closed`. Runs are unaffected: platform runs reach
  their connections through the sidecar, remote runs (`X-Run-Id`) their bound
  ones. The switch does not stop a member allowed to launch inline runs from
  having an agent make the call inside a run. The space object carries
  `credential_proxy_open`; a personal space keeps it open
  (`409 personal_space_immutable`). The integration detail's `proxy_connection`
  verdict (`GET /api/integrations/{packageId}`) is then `proxy_closed`, and the
  editor's connect step says so instead of offering a connection.

- **A model refused for the runtime version says so** (#2148). When a provider
  refuses a model for the client version the agent SDK announces (Anthropic's
  `claude_code_version_too_old` on a Claude Code subscription), the chat shows
  that the runtime must be updated by an Appstrate release and that another
  model is to be chosen meanwhile, instead of the generic rejected-request
  sentence, with neither a retry nor a reconnection link, live and after
  reload. The run trail records it as
  `run_logs.data.error_reason: "runtime_version_too_old"` beside the unchanged
  `error_category`, and a failed run's page reads it there to show the same
  sentence in place of the provider's own advice. It is read from the refusal's
  structured code only.

- **Live-catalog models of a subscription provider carry a warning** (#2148).
  `GET /api/model-provider-credentials/registry` flags them
  `subscription_unverified: true` and the model picker shows « Not verified with
  a subscription »: the catalog proves their request builds offline, not that
  the vendor serves them to a subscription. They stay offered; API-key
  providers are not flagged.

- **`GET /api/agents` rows carry `published`** (#2172): `true` when the agent
  has a published version (or is a system agent), so launching it without a
  version selector resolves; `false` for a draft-only agent. The row's
  `version` is the draft manifest's and does not answer this. The MCP server
  builds its agent prompts from this flag with one listing read per space.

- **`run_and_wait` relays the run's log lines as MCP progress** (#2147). A
  call carrying a `progressToken` keeps its 15 s heartbeat and also receives
  each `info`, `warn` or `error` log line of the run as a
  `notifications/progress` message `Run <id> [<level>] <message>` (one line,
  200 characters at most, without `data`), at most one per second, the latest
  line of a burst winning; a line still held when the wait ends is sent before
  the result. The lines come from the realtime `run_log` stream
  under the same gates as `GET /api/realtime/runs/{id}` (run read, run
  visibility), so they cost no `GET /api/runs/{id}/logs` call. The chat is
  unchanged.

- **A relayed upstream `401` on the credential proxy says what the platform
  tried** (#2155). When the forced refresh after the `401` could not recover the
  credential, `/api/credential-proxy/proxy` adds
  `X-Appstrate-Credential-Status: in_use; cause=…[; failures=…; max-failures=…]`
  or `needs_reconnection; cause=…` (the connection is now flagged so), and the
  MCP `api_call` tool reports it as the entry's `credential` member
  `{ status, cause, detail, failures?, max_failures? }`. The upstream body, the
  refresh behaviour and the failure threshold are unchanged; an upstream's own
  copy of the header is stripped. On a streaming upload, `X-Auth-Refreshed: true`
  is now set only when the forced refresh served a credential to retry with,
  no longer when it could not refresh anything.

- **Integrations from a remote MCP server that needs no authentication**
  (#2075, AFPS §7.2). The MCP-URL wizard no longer refuses a server that answers
  without a Bearer challenge: it proposes an integration without `auths`, its
  `source.remote.url` the address exactly as pasted. The review states that the
  address is saved as package configuration, visible to anyone who can read the
  integration, included in exports and shared by every member. Such an
  integration needs no connection: runs start it without one, `required: true`
  asks nothing of it, readiness reports `connection_required: false`, the
  integration detail `proxy_connection.status: "not_required"`, and the server
  sync reads its tools directly, egress-guarded. A server that asks for a
  credential later leaves it unavailable. Declaring `variables` without `auths`
  is refused (no connection would hold them). The `remote_mcp_auth_not_supported`
  discovery error is gone. Requires `@afps-spec/schema` `^0.12.0`.

- **An admin pin can let members add connections to the imposed ones**
  (#2043). `PUT` of an integration pin takes `allow_additional_connections`
  (default `false`, also when absent on the replacing `PUT`; `true` with
  `connection_ids: []` is a `400`). The pin responses return it with
  `agent_active` (the pin's agent is active in the space; always `true` on a
  write's response), the audit record carries `allowAdditionalConnections`, each
  integration's readiness verdict returns `additional_connections_allowed`, and
  the org default `PUT` returns `schedules_disabled_count`. The dashboard offers
  the pin's mode, « Exactement ces connexions » (default) or « Ces connexions,
  plus celles de l'utilisateur »: in the latter a run binds the imposed
  connections plus those the actor chose among the ones they can use in the space
  (`block_user_connections` still bounds them); nothing is added automatically.
  An open pin and an enforced org default exclude each other on one space and
  integration: opening one while the other exists is the new
  `409 connection_additions_conflict`, on the pin `PUT` and on the org default
  `PUT` with `enforce: true` (an admin pin of an agent not active in the space
  does not count); at resolution an enforced default closes the additions.
  Migration `0102_integration_pin_additions` adds the column and two `CHECK`s: a
  member pin is never open, and an open pin imposes at least one connection.
  Rewriting an open pin with more imposed connections does not judge the member
  pins already stored: where the imposed set plus one of them exceeds 20, that
  member's runs fail with `connection_set_too_large`. The connection picker shows
  the imposed connections locked and edits the additions only.

- **The admin edits an agent's pin from its Connexions** (#2043): the « … » menu
  of each active integration offers « Définir des connexions spécifiques », or
  « Modifier les connexions spécifiques » and « Retirer les connexions
  spécifiques », in the same dialogs as the integration page.

- **« Mes connexions » filters an integration's Connexions** (#2043), replacing
  the « Partage » filter (Partagée / Personnelle).

### Added

- **Garmin LiveTrack — an agent reads where a Garmin device is (#2064).**
  `@appstrate/garmin-livetrack@1.0.0` reads the owner's last known position and
  LiveTrack sessions through `api_call`, from one `custom` auth whose only field
  is the owner's public personal link (`https://livetrack.garmin.com/<name>` or
  `https://live.garmin.com/<name>`); nothing secret is injected. Garmin has no
  public API: the integration reads the undocumented JSON API behind the
  LiveTrack web page, which may break if Garmin changes it, and automated
  reading may fall outside Garmin's terms of use. Its `INTEGRATION.md` gives the
  call sequence: load the page (`{{livetrack_url}}`, spilled to a workspace
  file) for its CSRF token and `garminGuid`, list the sessions, read the latest
  session's track points, each API call sending `Livetrack-Csrf-Token` while the
  run's cookie jar replays the `livetrack_csrf` cookie. A `403` with an empty
  body is retried once from the page; a `403` with a JSON `errors` body is
  reported as is. Only sessions visible to everyone are read; passcode-protected
  links are refused with a clear message.
- **An oauth2 connection can be acquired through `connect.login`** (AFPS §7.7,
  afps-spec/afps-spec#44, #2083). For a provider whose sign-in no redirect flow
  can drive (a mobile-app SSO), an oauth2 auth declares `connect.login` as a token
  request to its `token_endpoint` whose body holds only the grant parameters
  (`grant_type=refresh_token&refresh_token={{refresh_token}}`), and the fields the
  user submits in `credentials.schema`. The fields doors (`connect/fields`, the
  hosted form, which the portal now opens instead of an authorization server) take
  them; the platform renders the grant, adds the client authentication of the
  auth's default client — the client later refreshes use — and the RFC 8707
  `resource` it sends, and posts it through the same token request refreshes run,
  before anything is stored. A grant the server refuses (`invalid_grant`, or a
  400 or 401) is a 400 `login_rejected` on the form, a refused client a 502
  `oauth_client_rejected`, an unreachable, throttled, refusing (any other 4xx)
  or failing server a 502 `login_upstream_unavailable` that says the grant may
  have been redeemed when the request may have reached it (never on a 4xx), an
  auth with no usable OAuth client (none registered, a secret that cannot be
  decrypted) a 403, a chosen client removed before the token request or one
  authenticating with a method the platform does not implement (anything but
  `client_secret_basic`, `client_secret_post` and `none`) a 409
  `connection_not_ready`, and a failure after a successful token request says
  the grant may have been redeemed. Every refusal saying so carries the RFC 9457
  extension member `grant_may_be_redeemed: true`, which the hosted form turns
  into a sentence of its own. When the auth declares an `issuer`, its metadata
  must answer and name the token endpoint the client is presented to before
  anything is sent (400 `invalid_request` on a contradiction, 502
  `login_upstream_unavailable` when unreadable). The answer must carry
  `token_type` `Bearer` (any case), else a 502 that may have redeemed the grant.
  Identity comes from the token response and `userinfo_endpoint` (discovered
  from the `issuer` when not declared), never from an `id_token`, which is not
  validated on this path; a response without `scope` is granted the grant's
  `scope` parameter, if any; a `refresh_token` grant answered without
  `refresh_token` keeps the one it presented. A hosted form submits its grant
  once: the page session is spent before the token request, so a repeated or
  concurrent submission is a 404, and it is handed back only when the refusal
  preceded any request (an invalid field, no usable client, an issuer or egress
  refusal), so the form can be fixed and submitted again. Every refusal that ends
  the page session — on this path or an authorization flow begun from the form —
  carries the RFC 9457 extension member `connect_session_ended: true`, and the
  hosted form then stops on the spent link, telling the user to restart the
  connection from the application (with the redemption sentence when
  `grant_may_be_redeemed` is set) instead of offering a submission that would be
  a 404. A `login_rejected` names what was refused in the extension member
  `login_refusal` — `grant` for an oauth2 token request, `integration` for a
  login tool, whose own text rides `integration_diagnostic` — and the SPA words
  each case in the reader's language: it no longer interpolates the server's
  English detail into its sentence (any `connect.login` or `connect.tool` auth).
  The connection is then an
  ordinary oauth2 one: proactive and on-401 refresh, rotated tokens written back.
  `connect/oauth2` refuses such an auth and connect offers skip it.
  `@afps-spec/schema` enforces the manifest rules (URL equal to `token_endpoint`,
  form body, no `outputs`, no client parameters); Appstrate's own rule that a
  `connect.login` declares `outputs` now applies to `custom` auths only.
- **Garmin Connect — an agent reads the owner's activities.**
  `@appstrate/garmin-connect@1.0.0` lists activities by date and reads their
  summary, dense track and time series (`details`), laps, heart-rate zones,
  weather, GPX and original FIT files through `api_call`, on
  `connectapi.garmin.com`. Its description presents it as advanced: connecting
  needs a refresh token obtained with python-garminconnect (uv/Python). The auth
  requires the `userName` identity claim, so a reconnect whose profile read
  fails is refused (the existing connection keeps its identity and tokens; the
  refusal says the submitted grant may have been redeemed) instead of falling
  back to the `default` account and replacing another account's tokens. It is
  the first oauth2 auth acquired through
  `connect.login`: the user obtains a refresh token once with
  python-garminconnect (Garmin's mobile sign-in, MFA included) and pastes it;
  Garmin rotates it at each refresh and it lapses after 30 days unused. Garmin
  has no public API for individuals: the integration reads the undocumented API
  of the Garmin Connect mobile app, which may break, and automated reading may
  fall outside Garmin's terms of use. It also reads daily health data
  (sleep, body battery, stress, heart rate, HRV, respiration, SpO2, training
  readiness). `authorized_uris` covers all of `connectapi.garmin.com` and
  `INTEGRATION.md` tells the agent to use `GET` only, but nothing enforces a
  method: the token can also edit and delete the owner's data (activities,
  settings, workouts, gear).

  **Operators:** the auth needs a public client. Declare it in
  `SYSTEM_INTEGRATIONS` —
  `{"id":"@appstrate/garmin-connect","clients":[{"id":"garmin-connect-mobile","auth_key":"primary","client_id":"GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2","token_endpoint_auth_method":"none"}]}`
  — or register it as an organization OAuth client. The `client_id` must be the
  one the refresh token was issued to (python-garminconnect stores it as
  `di_client_id`).

### Fixed

- **A draft saved right after a run starts no longer reaches that run** (#2203).
  The run's integration versions were frozen with their manifest reads still
  in flight, so an integration draft saved within that window could be the
  manifest the run spawned with. The freeze now completes before the run
  proceeds.

- **`get_me` lists only the integrations active in the space** (#2146).
  `GET /api/me/context` listed every integration with a connection the caller
  may bind in the space, including an org-scope connection of an integration
  not activated there, which the credential proxy and runs refuse.
  `connections[]` now holds the active integrations only, as the agent and
  skill hints of the same payload do, and the `get_me` tool description points
  to `search_integration_tools` for the tools those connections can call.

- **A remote MCP integration whose credential is rejected at boot is flagged on
  the first run** (#2181). A 401 on the MCP handshake of an API key, basic or
  other unrefreshable credential counted toward `INTEGRATION_REFRESH_MAX_FAILURES`
  like a 401 on a tool call, and every count cost a whole run (the boot gate
  stops it), so the connection reached `needs_reconnection` only after five lost
  runs. The sidecar now sends `rejected_request=handshake` on
  `POST /internal/integration-credentials/{scope}/{name}/refresh` for a 401
  received before the remote client connects; the platform flags the connection
  and answers `410` on that first rejection, and the run fails with an error
  that names the connection and asks to reconnect it. A 401 on a call made for
  the agent still counts toward the threshold; OAuth2 refresh and connect.tool
  re-login are unchanged.

- **`{ns}__api_call` steers request bodies through a workspace file.** An agent
  re-typed a file's base64 into `body` and the upstream accepted the truncated
  value. The `body` description of both api_call surfaces (sidecar and
  in-process) now says to write the complete body to a file and pass
  `{ fromFile }`, and frames `{ fromBytes }` as small payloads only.

- **A schedule saved while the pin or default naming its connections was removed
  no longer stays armed with no connection named.** It is now disabled
  (`connection_set_unnamed`) by the removal, or its write is refused with
  `409 schedule_governance_changed`; the member pin of the schedule's actor counts
  as such a layer, and the check covers every write leaving a schedule enabled.
  Deleting a connection that empties a member pin (`DELETE /api/me/connections/{id}`,
  an OAuth client delete) is covered too, disabling with `connection_deleted`.
  Resolution and disabling commit with the removal: a failure rolls everything
  back, and recreating a pin or default cannot race a later cleanup.

- **The run page of an inline run no longer gets two 404s** (#2068).
  `GET …/persistence` answered `agent_not_found` for the run's shadow agent, so
  the memories and pinned slots an inline run wrote with `note`/`pin` were
  unreachable. The read route now serves them to a caller who may read the
  run in that space; every other agent route is unchanged.
- **The platform's package scopes can no longer be claimed** (#2072). `@appstrate/`
  is the system packages' namespace and `@inline/` the inline runs' shadow
  packages', but an organization could take `inline` or `appstrate` as its slug,
  and any organization could create a package under either scope by naming it
  in a manifest. Creating or renaming an organization to one of these slugs now
  answers `400 slug_reserved`, explicit or derived from the name; the
  bootstrap organization takes `appstrate-2` instead. Every door that writes an
  organization package (JSON create, ZIP and GitHub import, bundle import with
  its carried dependencies, and the MCP `validate_package_file` /
  `import_package_file` pair) answers `400 scope_reserved` for such an id; a
  system package carried by a bundle is still reused.
- **An `api_call` target can carry a `{{field}}` in its path or query**
  (#2063). The target's published JSON schema said `format: "uri"`, which the
  agent's tool-argument validator applies before the call leaves the agent: it
  refused `{` and `}`, so `https://share.garmin.com/feed/share/{{mapshare_id}}`
  (or Twilio's `/Accounts/{{account_sid}}/…`) never reached the sidecar,
  although the sidecar renders such a field as one percent-encoded component.
  The schema is now a pattern on `http(s)://`, shared by `api_upload` (which
  published the same `format: "uri"`); the rendered URL is still parsed and
  matched against the allowlist. The validator also refuses `ftp:` or
  `javascript:` targets it used to let through. A base-URL field may now be
  followed by a query or fragment (`{{base_url}}?d1=…`), not only a path.
- **`responseMode.toFile` writes under a workspace reached through a symlink**
  (#2063). The escape check compared the real path of the target directory to
  the workspace path as given, so under `RUN_ADAPTER=process` on macOS (the
  temp dir is `/var` → `/private/var`) every `toFile` was refused as "escapes
  the workspace via a symlink". The workspace root is now resolved the same
  way; a symlinked subdirectory pointing outside is still refused. A refused
  `toFile` no longer creates directories outside the workspace before refusing.
- **`api_upload` no longer sends back a server-supplied session URL holding
  `{{`** (#2063). A tus or Google `Location`, or a Microsoft `uploadUrl`,
  becomes the target of the next call, and the sidecar would have rendered its
  `{{field}}` as a credential placeholder. A relative tus `Location` under a
  templated target resolves only where rendering cannot change the result,
  otherwise it is refused. A tus `Location` that is not an http(s) URL, or that
  holds `{{` once parsed, is an `UploadError`.

- **A link to a catalogue sheet opens it from the package id alone** (#2013).
  `/catalogue?package=<id>[&version=…]`, or a link naming the wrong kind,
  lands on the package's own kind instead of closing the sheet. Interface only.
- **A link to an object that does not exist is announced** (#2013). A dialog
  address naming an object its list does not hold (deleted, mistyped, out of
  reach) shows « Élément introuvable ou inaccessible » instead of closing in
  silence, on every dialog that has an address. An object that leaves the list
  while its dialog is open (renamed, deleted) still closes silently.

## [1.0.0-beta.68] - 2026-10-15

### Operators

- **Runner daemon variables go in a systemd drop-in** (#1943). beta.67 said to
  add `EGRESS_ALLOW_INTERNAL_HOSTS` to `/etc/appstrate-runner/env`, which
  `appstrate runner install` re-renders: move that line, and any other one added
  by hand, to `systemctl edit appstrate-runner` (`[Service]`, `Environment=`),
  which survives a re-install. Install warns naming each key it drops and keeps
  the previous file as `/etc/appstrate-runner/env.previous`
  (`docs/architecture/FIRECRACKER.md` → Env vars).

### Changed

- **BREAKING (CLI): the Claude Code plugin reaches every space, and its agent
  commands come from every synced space** (#1972). `appstrate code sync` writes
  the plugin's `.mcp.json` with the organization's URL, `/api/mcp/o/<org>`, not
  the pinned space's `/s/<space>`: the plugin reaches every space you hold a
  role in, as the claude.ai connector does. Claude Code keys an MCP login on
  the URL, so the first sync after the upgrade asks for one more `/mcp` login.
  A free-form request in Claude Code has no implicit space any more: the model
  takes `space_id` from the request or asks. Agent commands come from the same
  selection of spaces as skills (`--space` and `syncSpaces` narrow both): a
  selected space supplies skills where your role holds `skills:read`, and
  agents where it holds `agents:run`, `runs:read` and `mcp:invoke`, as the
  `runner` role does without `skills:read`; one stderr line names the spaces
  that supply no agent. Each command names its space in every
  call. The same agent active in two spaces is two commands: the first keeps
  `run-<name>`, the next is `run-<space name>-<name>`, and from the second sync
  on, a command keeps its name when its agent is activated in another space or
  when the space holding `run-<name>` leaves the selection.
  `code sync` no longer reads the pinned space and no longer requires one. The
  pin set by `appstrate space switch` is now only the default space of the
  CLI's REST commands (`appstrate api`, `run --integrations=remote`,
  `packages`) and changes nothing in Claude Code. The first sync after the
  upgrade rewrites every installed agent command once. On that sync an
  installed command does not yet hold its name: an agent active in several
  synced spaces gets `run-<name>` in the first space in selection order, which
  may not be the space it was pinned to, and an agent whose read fails loses
  its command until the next sync. Both settle on the following sync.

### Added

- **Vapi — an agent collects an answer through an outbound phone call
  (#2002).** `@appstrate/vapi@1.0.0` calls Vapi's REST API through `api_call`
  with one `api_key` auth (the Vapi private key, sent as
  `Authorization: Bearer`). Not Vapi's MCP server: its `get_call` returns no
  transcript and no extracted data, and its `create_call` takes no per-call
  assistant. It is the first system package shipping an `INTEGRATION.md`,
  inlined in the prompt of every run that uses it: pick the caller number
  (`GET /phone-number`), place the call with a transient assistant and
  transient `artifactPlan.structuredOutputs` (the JSON schema of the answer),
  poll `GET /call/{id}` until the call ends and the extraction lands, then read
  the answer by name. An agent using it needs a manifest `timeout` of at least
  the call's `maxDurationSeconds` plus 120 s; the 300 s default is too short.
  Calling French numbers needs a Twilio number imported into Vapi: free Vapi
  numbers are US-only.

### Fixed

- **A non-UUID organization id is refused like an unknown org, not with a
  500** (#1969). An org id that is not a UUID in the path
  (`/api/orgs/:orgId/*`), the `X-Org-Id` header or the realtime stream's
  `?orgId=` reached a comparison with a `uuid` column, and Postgres refused
  it as a 500. It now gets the answer of an org the caller does not belong to
  (403; 401 on the realtime stream), without a query.

## [1.0.0-beta.67] - 2026-10-14

### Operators

- **Before the deploy, check `EGRESS_ALLOW_INTERNAL_HOSTS`.** A malformed entry
  fails boot and names itself: a port (`host:8443`), a scheme, a path, a wildcard,
  an IPv6 literal or a non-canonical spelling. List bare hostnames, and review the
  value before upgrading (#1912). The release adds a boot warning that names each
  set environment variable the platform does not read when its namespace is one it
  reads (`docs/ENV.md` § Unread keys). The SSH MCP server is ssh-mcp 1.0.3 (see
  Changed).

- **Under `RUN_ADAPTER=firecracker`, set `EGRESS_ALLOW_INTERNAL_HOSTS` on the
  runner host too** (#1925). Guest sidecars take the list from the
  `appstrate-runner` daemon's own environment, not from the platform's, and the
  daemon now refuses to start on a malformed list, where each run failed in the
  guest before. Add the line to `/etc/appstrate-runner/env` and restart
  `appstrate-runner`. `appstrate runner update` keeps it;
  `appstrate runner install` re-renders the file and drops it.

- **The schema catalog lists migration-installed triggers** (#1925). The
  production comparison of the release runbook (`scripts/schema-catalog.sql`
  run on production and piped to `diff` against
  `packages/db/schema-catalog.txt`; `bun run verify:schema-catalog` is its CI
  form) now covers `oauth_clients_level_immutable` (migration `0003`) and the
  two `0091` triggers. A trigger missing, disabled or with a different body,
  compared modulo whitespace, shows as drift on the first comparison.

- **The unread-keys boot warning covers `GITHUB_*` and `RUNNER_*`** (#1925). A
  misspelled `GITHUB_CLIENT_ID` or `RUNNER_IMAGE_*` is named, and so is a
  `GITHUB_TOKEN` inherited from a shell: the line is a warning and changes
  nothing else.

- **Before the deploy, mark `required: true` on every agent integration a run
  cannot do without** (#1830). After it, a declared integration blocks a run
  only when the agent marks it `required` (below): an agent whose user has no
  connection for it runs without it instead of being refused.
  1. Run the read-only pre-flight
     `bun scripts/migration/0039-report-integration-deps.ts` with the env
     loaded (it writes nothing). Per organization and space it lists the
     agents declaring integrations (draft and latest published version), each
     integration with its `required` flag, and the enabled schedules firing
     those agents, with their `version_override`.
  2. For each agent that means nothing without an integration, set
     `integrations_configuration.<id>.required: true` in its manifest JSON and
     publish a version. Before the deploy, write it only through the
     manifest itself: the agent editor's JSON tab (apply, then save), or
     `PATCH /api/packages/agents/{scope}/{name}` with the whole manifest, then
     `POST /api/packages/agents/{scope}/{name}/versions`. The `PATCH` requires
     an `If-Match` header (`428 precondition_required` without it) carrying
     the `ETag` that `GET /api/packages/agents/{scope}/{name}` (the draft)
     answers; a `412` means the draft moved since, so read it again. Both
     store the key as given; the running release accepts it as an unknown
     key. Do not touch
     those agents' Integrations tab in the editor until the deploy: before
     this release it rewrites `integrations_configuration` and drops
     `required`.
  3. A schedule whose `version_override` pins an older version keeps firing
     that version, without `required`: move its override to the new version,
     or clear it.
  4. An agent the organization cannot publish (it does not own the package)
     stays optional until its owner publishes a version marking `required`.
     To enforce it sooner, fork it (`POST /api/packages/{scope}/{name}/fork`),
     mark the fork and point the schedules at it.

  Migration `0084` only relaxes the `integration_pins` cardinality CHECK to
  `0..20`; it rewrites no data.

- **Webhook consumers relying on `run.connection_missing` should read
  `run.started`'s `integrationsUnbound`** (#1849). `run.connection_missing`
  does not fire for a non-required integration that has no connection: that
  run starts, and its `run.started` delivery carries `integrationsUnbound`.

- **After the deploy, run
  `DATABASE_URL=<platform> bun scripts/migration/0040-token-usage-shape.ts`
  once, then with `--apply` only if it lists a run** (#1846). The release
  stores `token_usage` only through the token-usage rule and its read paths
  project the column through it, so one pass after the swap sees every row
  that will ever need it. `--apply` drops undeclared keys and malformed
  `tiers` bands from stored `token_usage`, so each run matches the strict `TokenUsage` component; no
  counter is changed. A run whose usage is malformed as a whole (not an
  object, or a counter that is not a non-negative integer, e.g. a fraction)
  is listed `MALFORMED` and left as is, and the script exits 1 until an
  operator decides what each such row becomes. Where to run it, an embedded
  database included: "The image ships `scripts/migration/`" below.

- **A connection whose OAuth client registration is broken
  (`invalid_client` / `unauthorized_client`) is never flagged for
  reconnection** (#1853): every refresh answers `502` `oauth_client_rejected`
  and logs an error. Fix the client registration.

- **Upgrade the `appstrate-runner` daemon together with this release, and pin
  its artifacts** (Firecracker only, #1852). The runner protocol goes from 2
  to 3: a daemon left on protocol 2 is refused ("daemon speaks protocol 2,
  platform expects 3"). Upgrade the daemon with `appstrate runner update`
  (CLI beta.67, which needs the `cli@` tag published); it also pins
  `FIRECRACKER_ARTIFACTS_VERSION` to the new release, which an unpinned
  runner host needs since it never refreshes the kernel and rootfs it already
  has. Rolling back the platform needs the runner daemon rolled back too (a
  beta.66 platform refuses protocol 3): run `appstrate runner update` from
  the beta.66 CLI.

- **Rolling back to beta.66 silently binds a connection where "No
  connection" was chosen** (#1830). A beta.66 platform treats an empty
  connection set (`[]`, "No connection" pins and overrides) as absent and
  falls back to automatic resolution.

- **Run `scripts/migration/0044-connection-shares.ts --apply` between the
  migration and the app's start** (#1910). Migration `0089` creates
  `integration_connection_shares` and copies nothing into it: an app serving
  `0089` before 0044 has run sees no share, and every connection shared into
  another space, including those `0086` folded from `shared_with_org`, would be
  visible only to its owner; the release refuses to boot while shares wait
  for it (see Changed). Before the deploy, `SELECT count(*) FROM
integration_connections WHERE shared_with_org;` tells whether the step
  applies; a non-zero result makes it required. The order, app stopped and
  `pg_dump` taken: the migrate service run alone (applies `0089`; where each
  command runs: "The image ships `scripts/migration/`" below), then 0044's dry
  run
  (`set -a && . ./.env && set +a && bun scripts/migration/0044-connection-shares.ts`),
  which writes nothing and lists the shares it will insert and the target
  spaces it will skip (deleted, or owned by another organization), then the
  same with `--apply`, then start the app. It runs in one transaction, empties
  `shared_space_ids` once copied, and audits each share it adds
  (`share_added`, `reason: migrated`, `system` actor): a second `--apply`
  inserts nothing, so a share withdrawn since stays withdrawn. The
  `shared_space_ids` column and its two CHECKs are dropped in beta.68.

- **`pg_dump` the platform database BEFORE deploying, then in the deploy
  window, after `0044` and with the app still stopped, run
  `scripts/migration/0041-widen-connections-to-org-scope.ts`** (#1870).
  Migration `0086` is one-way at boot (`shared_with_org` dropped, `org_id`
  NOT NULL): rolling back means restoring that dump. Drizzle `0086` adds `org_id` to `integration_connections`, makes
  `space_id` nullable and folds `shared_with_org` into `shared_space_ids`,
  leaving every row space-scoped with the reach it had. With the app stopped,
  run the dry run
  (`set -a && . ./.env && set +a && bun scripts/migration/0041-widen-connections-to-org-scope.ts`),
  read the rows it will widen per organization and the labels it will rename
  `<label> (n)`, then run it again with `--apply`. It widens the user-owned
  connections not minted by a space's own OAuth client (`space_id` NULL,
  `origin_space_id` the old space, shares kept), then checks three
  invariants and rolls back with exit 1 if one fails; a second run finds
  nothing. Until it runs, those connections keep working in their space
  only. Details: `scripts/migration/README.md`.

- **Remove `INTEGRATION_RUNTIME_ADAPTER` from the environment** (#1819). It
  is retired and now ignored: each orchestrator pins its sidecar's runtime.
  Local integrations run under `RUN_ADAPTER=docker` or `firecracker`; under
  `RUN_ADAPTER=process` they are refused at spawn, as before.

- **Before the deploy, review `EGRESS_ALLOW_INTERNAL_HOSTS`** (#1819). Every
  listed host that is not loopback becomes reachable by the local
  integration runners of every organization, over raw TCP, on any port a
  declared `authorized_uris` entry names literally: keep only hosts every
  organization may reach. That includes `host.docker.internal`, often listed
  for a local model: it is not loopback, so it now opens the Docker host's
  declared ports to every organization's runners. Loopback (`localhost`,
  `127.0.0.1`) and the sidecar's own addresses, or a listed name resolving to
  one, stay refused to runners;
  listed, it still serves `api_call` and model calls. The rule:
  `docs/architecture/SIDECAR.md`, "Runner egress allowlist".

- **On `RUN_ADAPTER=firecracker`, narrow the runner host's
  `FIRECRACKER_EGRESS_DENY_CIDRS` to reach a listed private host** (#1819).
  Its default drops RFC1918, CGNAT `100.64.0.0/10` (Tailscale included),
  link-local and other reserved ranges, so a run never reaches such a host
  until the list leaves its range out. The cost: the list is the runner
  host's forward chain for every guest, so narrowing a range removes its L3
  backstop for every run on that host, leaving only the sidecar's app-layer
  floor. The exemption ships in this release's Firecracker rootfs: pin the
  runner's artifacts to this release.
- **Self-hosters who build their own images: rebuild on `oven/bun:1.4.2`**
  (#1878). The platform image, `PI_IMAGE`, `SIDECAR_IMAGE` and the
  Firecracker rootfs (built from those two) now start from Bun 1.4.2. They
  are one version contract: ship all of them, and the Firecracker artifacts,
  from this release together. An image built from this tree pulls the new
  base on its own; a builder overriding `BUN_IMAGE` must point it at 1.4.2.

- **Model credentials: `pg_dump` before the deploy** (#1875, #1956). Migration `0087`
  runs at boot (`model_provider_credentials.owner_user_id`,
  `org_models.provider_id` backfilled from each bound credential, a nullable
  `org_models.credential_id`, `uq_org_models_unbound`, `llm_usage.credential_id`);
  rolling back past it means restoring the dump. It leaves every stored
  credential an organization credential (`owner_user_id` NULL), a subscription
  included: each keeps serving the models bound to it. Migration `0095` adds
  `model_provider_pairings.owner_user_id` and `failed_at`. Regenerate after the deploy any
  subscription pairing minted before it (its command is valid 5 minutes): it
  records no owner, which reads as the organization, so one an owner or admin
  minted for a personal subscription would be redeemed as an organization
  credential.

- **In the deploy window, app still stopped, run
  `scripts/migration/0043-promote-auto-clients-to-org.ts`, dry, then with
  `--apply`, once `0044` and `0041` are done** (#1910). It
  promotes the auto-provisioned OAuth clients (RFC 7591 DCR, CIMD) that were
  registered at a space's tier to the organization tier, so one client per
  authorization server serves the organization. Where an organization holds
  several clients for one issuer, the one with the most connections wins
  (an organization-tier client wins a tie) and the others are deleted; their
  connections move to the winner and are flagged `needs_reconnection`, so their
  owners reconnect them in the UI.
  The dry run prints that number. A second `--apply` promotes nothing.
  Details: `scripts/migration/README.md`.

- **In the deploy window, app still stopped, run
  `scripts/migration/0045-pin-connection-made-in-space.ts`, dry, then with
  `--apply`, right after `0041 --apply` and `0043 --apply` and before the app
  starts** (#1929). Those two leave a member who connected one integration
  from two spaces owning two connections in each, where a run now asks (see
  Changed),
  scheduled fires included. `0045` writes a member pin on the connection made
  in the space for each agent whose last run there bound it by default; it
  refuses to run while `0041` or `0043` has work left. Its dry run also lists
  every enabled schedule of those members naming no set, `binds through the
pin` or `no pin: name the set`: the latter's next fire answers
  `must_choose_connection` and disables it (`connection_choice_invalid`, see
  Fixed) until its member names the set (on the schedule, or a member pin on
  the agent) and enables it again; a fire landing between `0041 --apply` and
  `0045 --apply` disables the schedules `0045` would have pinned, which is why
  the app stays stopped. An agent it does not pin asks on its next run. A
  second `--apply` pins nothing. Details: `scripts/migration/README.md`.

- **API clients that write schedules must name their connection sets**
  (#1929): the write of an enabled schedule is refused `409` until they do;
  see Changed.

- **Migration `0092` only creates `connection_calls`, the proxy's call
  journal** (see Added), and rewrites nothing.

- **Before the deploy, list the custom space roles that manage `operator`
  members** (#1963). The `operator` preset gains `credential-proxy:call-own`
  (see Changed), and a caller grants, re-roles or removes only a member whose
  role they hold in full, so a custom role that invites, re-roles or removes
  members, or writes space settings, without any `credential-proxy:*` grant
  can no longer do so for an `operator`. Read-only:

  ```sql
  SELECT r.org_id, r.id, r.key, r.name, count(m.user_id) AS holders
  FROM space_roles r
  LEFT JOIN space_members m ON m.custom_role_id = r.id
  WHERE r.permissions && ARRAY['space-members:invite', 'space-members:remove',
                               'space-members:change-role', 'space-settings:write']
    AND NOT EXISTS (
      SELECT 1 FROM unnest(r.permissions) AS p WHERE p LIKE 'credential-proxy:%'
    )
  GROUP BY r.org_id, r.id, r.key, r.name
  ORDER BY r.org_id, r.key;
  ```

  Add `credential-proxy:call-own` to a listed role that should keep that
  authority (the roles editor, or `PATCH /api/roles/{id}`).

- **The image ships `scripts/migration/`** (#1963). With
  `examples/self-hosting/`, the migrate service is
  `docker compose run --rm migrate` and a data task
  `docker compose run --rm --no-deps appstrate bun scripts/migration/<script>.ts`
  (dry run; `--apply` to commit). With `deploy/`
  under Coolify, run the release image against the resource's database
  container with the application's environment, not `DATABASE_URL` alone, as
  `scripts/migration/README.md` shows; never a bare `docker compose` from a
  checkout of `deploy/`. On an embedded database (no `DATABASE_URL`), name it:
  `PGLITE_DATA_DIR=./data/pglite bun scripts/migration/<script>.ts`, the
  platform stopped; `0040` and the window scripts refuse to run with neither
  variable set. beta.67's window:
  `scripts/migration/README.md`, "Release beta.67", and
  `examples/self-hosting/README.md`, "Upgrading to 1.0.0-beta.67".

- **Set `TRUSTED_ORIGINS` if a browser reaches the platform from, or a
  sign-in redirects to, an origin other than `APP_URL`** (#1963): unset, it trusts no extra origin, where it
  trusted `http://localhost:3000` and `http://localhost:5173`; see Security.

- **Before the deploy, run `scripts/migration/0035-verify-manifest-expressions.ts`
  and read its `[default-tools]` lines** (#1923). It writes nothing. Each
  `[default-tools]` advisory names a stored organization integration, draft
  or published version, whose `default_tools` holds a tool its manifest does
  not expose: one `hidden_tools` lists, a connect tool, the upload companion
  of a hidden `api_call`, one outside the `tools_policy` a `remote`
  integration declares, or, on a `source.kind: "none"` integration with no
  `_meta` key outside `dev.appstrate/`, one outside the manifest's catalog. A
  `remote` or `local` integration so listed keeps loading and running, and
  its next write is refused until the entry is removed or, for a `remote`
  one whose endpoint serves the tool, the tool is declared in `tools_policy`
  (`"<tool>": {}`) (see Changed). A `none` one is a manifest the schema
  already refuses on read, before this release as after it: nothing becomes
  unreadable at the deploy. An advisory never changes the script's exit code.

### Changed

- **The credential proxy gains `credential-proxy:call-own`, a call outside a
  run on the caller's own connections** (#1894, #1957, #1963).
  `credential-proxy:call` keeps its name and its reach: for a run
  (`X-Run-Id`), the connections the run bound, a colleague's shared one
  included; outside a run, the connections usable in the space.
  The proxy's routes guard on `credential-proxy:call-own` alone, and
  `credential-proxy:call` implies it, so an API key or a role storing
  `credential-proxy:call` alone keeps every path, and nothing is rewritten.
  `admin` and `builder` hold both, `operator` holds
  `credential-proxy:call-own` (and so the MCP tools `list_connections` and
  `api_call`), `runner` and `viewer` neither; a custom role can list either,
  an API key carries each from a creator who holds it, and the owner of a
  personal space holds their preset there in full. Handing out the `operator`
  preset now asks for one of the two as well, since a caller only grants or
  manages a role whose permissions they hold: inviting an `operator`, moving a
  member to or from it, removing one, making `operator` a space's
  `default_role` (or opening a space whose default it is), and previewing it
  through `X-View-As` answer `403` naming `credential-proxy:call-own` to a
  caller holding neither. Owners, admins and the `admin` preset hold both; a
  custom role that governs members without a `credential-proxy:*` grant is
  the one affected (see Operators). The run path requires
  `credential-proxy:call` (`403` naming it). What a call outside a run
  reaches:
  - with `credential-proxy:call`, the connections usable in the space, the
    caller's own and those shared into it, through the resolver's cascade
    without pins: the rows a run in the space binds for that caller, under
    the space's org
    defaults, enforced and soft, a named `X-Connection-Id` being the
    override. A shared connection is used when it is named or an org default
    designates it, never by fallback: with nothing named and no org default,
    the caller's single own connection is used, and several own, or none
    while a shared one is usable, answer `409 must_choose_connection` listing
    the candidates. An enforced org default binds its members: one is used,
    several answer `409 must_choose_connection` until `X-Connection-Id` names
    one of them, and a named connection outside it answers
    `400 connection_not_in_org_default`, whatever it names. Where no enforced
    default governs, a named `X-Connection-Id` that is not usable in the
    space (another member's connection not shared into it, or an unknown id)
    answers one and the same `404 credential_not_found`. These are the
    answers a holder of `credential-proxy:call` gets from the release in
    service, but for the `400`: both releases name `X-Connection-Id` in its
    `param`, and its `detail`, which in the release in service named the
    connection and the default's members, names neither;
  - with `credential-proxy:call-own` alone, the caller's own connections
    usable in the space and nothing else. No org default applies, a soft one
    included, and an integration an enforced org default governs answers
    `403 call_permission_required`, whatever is named. A named
    `X-Connection-Id` that is not one of the caller's own (another member's connection, shared into
    the space or not, or an unknown id) answers one and the same
    `404 credential_not_found`. With nothing named: the caller's single own
    connection, `404 credential_not_found` for none,
    `409 must_choose_connection` for several, listing those and no one
    else's.

  The rule: `docs/architecture/INTEGRATIONS_RUNTIME.md`, "AFPS Integrations —
  platform credential proxy (`/api/credential-proxy/*`)".

- **BREAKING (API): the credential proxy refuses an `X-Run-Id` naming a run
  the platform executes** (#1894): `403`. Such a run reaches its connections
  from inside its sandbox, through its sidecar. `X-Run-Id` names the caller's
  own in-flight run that the caller executes itself, a remote run.

- **BREAKING (MCP): the credential proxy is reached through `api_call`, not
  `invoke_operation`** (#1894). The five `credentialProxy*` operations are
  not in the operation catalog (`search_operations`, `describe_operation`,
  `invoke_operation`); `list_connections` and `api_call` are the MCP path
  (see Added).

- **The credential proxy answers `500 session_store_unavailable` when the
  upstream answered but its cookies could not be saved** (#1894), with
  `Proxy-Status` error `proxy_internal_error`, and withholds the response.
  The call took effect upstream, so a retry repeats it; the call journal
  records that code.

- **BREAKING (API): the credential proxy sends upstream no header describing
  the platform's own inbound request** (#1941). One rule,
  `isPlatformRequestHeader` (`@appstrate/connect/platform-request-headers`),
  read by the credential proxy and by the LLM proxies' forwarding policy,
  names them: the caller's platform credential (`Authorization`, `Cookie`),
  its tenancy, run and role preview (`X-Org-Id`, `X-Space-Id`, `X-Run-Id`,
  `X-View-As`), the platform's markers and versioning (`X-Appstrate-*`,
  `Appstrate-*`), the network path an edge adds on the way in (`Forwarded`,
  `Via`, `X-Forwarded-*`, the client-IP headers, `CDN-Loop`, Cloudflare's
  `CF-*`) and the identity an auth proxy asserts (AWS ALB OIDC, Azure App
  Service, Google IAP, oauth2-proxy). A Cloudflare Access service-token pair
  (`CF-Access-Client-Id`, `CF-Access-Client-Secret`) is relayed: it is the
  caller's credential for its upstream. A caller's own `Cookie` header does
  not reach the upstream, the one an agent sets on an `api_call` of a remote
  run included (the sidecar still sends it on a run the platform executes);
  the cookies an upstream sets are kept and replayed from the server-side jar
  of the `X-Session-Id` session.

- **BREAKING (API): an undeclared override key has its own code, on both
  maps.** A key naming an id the agent does not declare answers
  `400 validation_failed` with one `errors[]` item, the shape
  `required_integration_unbound` has there:
  - `connection_overrides` (agent run, inline run and its validation, remote
    run, schedule create and update):
    `{ field: "connection_overrides.<id>", code: "undeclared_connection_override" }`.
  - `dependency_overrides` (agent run, remote run, schedule create and
    update):
    `{ field: "dependency_overrides.<id>", code: "undeclared_dependency_override" }`.

  Before, both answered `400 invalid_request` with `param` naming the map and
  the key only in `detail`. The inline run declares no `dependency_overrides`:
  it stays an unrecognized-key 400 there. (#1914)

- **`token_usage` and `integrations_unbound` of a run are read under one
  policy** by the REST reads, the `run_metric` stream and event ingestion: a
  stored value that does not match its schema reads as not recorded (`null`)
  and is logged. Before, such an `integrations_unbound` made `GET /api/runs`
  and `GET /api/runs/{id}` answer 500, and such a `token_usage` was served as
  stored by REST while the stream dropped the whole metric frame. REST
  `token_usage` carries only the declared counters and `tiers`. (#1914)
- **`llm_usage` and `runs` refuse a payer without a member's own credential,
  and the reverse** (migration `0090`, CHECKs `llm_usage_payer_iff_user_source`
  and `runs_payer_iff_user_source`: `payer_user_id` is set iff the row's
  `credential_source` / `model_source` is `user`). Schema only; each constraint
  validates the existing rows as it is added. (#1925)
- **The database holds the two rules that span a connection and its shares**
  (migration `0091`, triggers `ics_share_invariants` on
  `integration_connection_shares`, before insert or update, and
  `ics_connection_keeps_shares` on `integration_connections`, before an update
  of `space_id` or `user_id`): only a member's connection is shared, and a
  space-scoped connection is shared into its own space only. A violation is a
  `check_violation` (SQLSTATE `23514`) whose constraint is
  `ics_end_user_not_shared` or `ics_space_shares_own`.
  Schema only, no pre-flight: the triggers judge writes, not the existing
  rows. `scripts/migration/0044-connection-shares.ts`, of the same release,
  copies under `ics_share_invariants`, which locks each copied connection
  `FOR SHARE` until the script commits; the CHECKs on the column it copies from
  guarantee every copied row passes. Run it with the app stopped, as
  `scripts/migration/README.md` orders, and include 0044 after `0091` in the
  dump rehearsal. (#1925)
- **The platform refuses to boot while a connection still holds an entry in
  `integration_connections.shared_space_ids`** (#1963), naming the
  `scripts/migration/0044-connection-shares.ts` command for its database:
  until that script copies them, those shares are invisible and each schedule
  naming one would be disabled at its next fire. A local database migrated
  past `0089` that still holds shares refuses too: run the script against it
  (where: Operators, "The image ships `scripts/migration/`").
- **The database states invariants the writers already held** (#1963,
  migration `0096`). `connection_calls` accepts `user` / `end_user` only in
  `actor_type` and `owner_type` (NULL kept for a connection gone at call
  time). An `org_models` alias must be
  bound to a credential, and a bound model's `provider_id` must be its
  credential's: the single-column foreign key on `credential_id` becomes
  `org_models_credential_provider_fk` on `(credential_id, provider_id)`,
  still `ON DELETE RESTRICT`. A subscription pairing is
  owned by the organization or by the member who minted it, and a redeem ends
  with a credential or a failure, never both, a failure only on a consumed
  token. Every constraint is added validated: a row that breaks one fails the
  migration instead of being excused. No data is rewritten. A database created before the
  migrations were squashed into `0000_init.sql` (#481) must have run
  `scripts/migration/0018-prod-schema-realign.sql` before this release:
  migration `0096` drops
  `org_models_credential_id_model_provider_credentials_id_fk` by the name
  `0018` gives it.
- **The connection reuse hint says what it counts**: "N agents de ses espaces
  déclarent l'intégration". (#1925)
- **The starter agent's publication is audited**: a new organization's
  `hello-world` 1.0.0 writes a `package.version_created` line, actor `system`,
  in its default space. (#1914)
- **The launch-warning toast offers "Connecter" exactly when the agent page
  shows its Connexions tab**: both read one rule,
  `agentConnectionsTabVisible`. (#1914)
- **BREAKING (API): connect and scopes** (#1913).
  - **Login refusals carry their own code.** A `connect.login` or
    `connect.tool` login the service refused is `400 login_rejected` on
    `credentials` (was `invalid_request`, told apart by a `detail` starting
    `Login failed:`; that prefix is gone). A value the login request cannot
    carry is `400 login_input_unencodable` on `credentials.<field>`, a
    submitted base URL it may not reach `400 login_url_refused` with one
    `errors[]` entry per field, and a service that is unreachable, throttling
    or failing `502 login_upstream_unavailable` (was `bad_gateway`), relaying
    the service's `Retry-After` as the header and `retry_after`, in whole
    seconds and at most a day.
  - **`insufficient_scopes` names its remedy.** The item carries `remedy`:
    `new_connection`, `upgrade_or_new`, `rebind_by_admin` or
    `rebind_by_schedule_owner`. The MCP instructions and the OpenAPI
    description branch on it instead of restating the decision from `source`
    and `owned_by_actor`.
  - **`must_choose_connection` candidates carry their scopes**:
    `scopes_granted` and `missing_scopes` on every `candidate_connections`
    item.
  - **The picker's least-privilege order is the server's.** Each
    `candidates[]` item of `GET /api/agents/{scope}/{name}/connection-readiness`
    carries `scope_fit` (`exact`, `unjudged`, `broader`, `missing`), and the
    list is served least privilege first. The dashboard lists it as served and
    no longer ranks on its own.
  - **A partial OAuth consent is reported.** The callback page names the
    requested scopes the consent left out, its completion message carries them
    as `scopesDenied`, the dashboard shows them, and the audit records
    `integration.connection.scopes_denied` (`scopesRequested`, `scopesDenied`).
    `integration.connection.created` records `scopesGranted`. A requested
    `offline_access` counts as granted when the token response carries a
    refresh token, and `openid` when it carries an `id_token` (at refresh, the
    stored one counts), at connect and at refresh: an authorization server that leaves them out of `scope`
    (Microsoft) no longer leaves such a connection short of its own defaults.
  - **`scopes` of a connect kickoff are RFC 6749 scope tokens.** A scope
    holding a space, a quote, a backslash or a non-ASCII character, or an empty
    one, is refused with `400 validation_failed` on `scopes[n]`. Writing an
    integration manifest applies the same rule to `default_scopes`,
    `scope_catalog` values and `tools_policy.*.required_scopes`, and writing an
    agent to its `integrations_configuration.<id>.scopes` (`invalid_format`).
  - **A `limit` that is not an integer from 1 to the maximum is
    `400 invalid_request` on `limit`** on every list that takes it (runs, run
    logs, schedule runs, integrations, the provider registry, notifications,
    end-users, files, webhook deliveries, and the sidecar's run history and
    memories): `0`, a negative, a fraction, text or a value above the maximum
    used to fall back to the default page size without saying so. An absent
    `limit` is still the default. `offset` follows the same rule: one that is
    not a non-negative integer is `400` on `offset` (it fell back to 0).
  - **`null` is an absent credential at every door.** A `connect.login` whose
    template names an input submitted as `null` is refused with
    `400 login_input_unencodable` on that field instead of sending the text
    `null`, a `connect.tool` login likewise, and an extracted output that is
    `null` is a missing output.
  - **A token response's `scope` is split on spaces** (RFC 6749 §3.3), and on
    `,` or a literal `%20` only when it holds no space: a scope containing a
    comma is no longer read back as two.
- **The connect form masks what the manifest marks secret** (#1913, #1889): a
  credential field is a password input when its schema says `writeOnly: true`
  or `format: "password"`, the rule the connection label already follows, and
  never because of its name. A `*_key` field such as `api_key` or
  `consumer_key` is a single-line input, no longer a clear-text text area; only
  key material (`*cert*`, `*private_key*`, `*public_key*`, `client_key`, `key`)
  stays multi-line. An integration whose manifest marks nothing shows
  every field in clear: mark each secret. The 24 system integrations that take
  a pasted secret mark it and move one patch version: activecampaign 1.0.4,
  brevo 1.0.3, browser-use 1.0.1, browserless 1.0.1, coolify-mcp 1.0.1, fathom
  1.0.3, firecrawl 1.0.4, freshdesk 1.0.4, freshsales 1.0.3, github-mcp 1.1.4,
  loom 1.0.4, playwright-mcp 1.0.1, shopify 1.0.4, shortcut 1.0.3, ssh 1.0.2,
  stripe 1.0.4, teamwork 1.0.4, telegram 1.0.3, twenty-mcp 1.0.1, twilio 1.1.1,
  webhooks 1.0.4, woocommerce 1.0.5, wordpress 1.0.5, zendesk 1.0.4. The
  same manifests declare their addresses: `api_url` (activecampaign) and
  `site_url` (woocommerce, wordpress) are `format: "uri"`, Shopify's
  `shop_domain` is `format: "hostname"`, so a value that is not one is refused
  at connect; `@appstrate/webhooks` marks `webhook_url` secret. A connection
  with no identity is labelled by the masked value of its one required field
  that is neither a secret nor an address (a Twilio Account SID, a Freshdesk
  subdomain), else by the masked key of an auth with a single secret
  (ActiveCampaign, Shopify, Firecrawl), else `Connexion N`; a
  `format: "password"` field is never used.

- **Every system integration backed by an MCP server declares its
  `default_tools`** (#1923). An agent that declares one of them and selects no
  tool inherits that list, where its selection was empty: publish and import
  refused it with `no_tools_selected`, and an inline or draft run aborted at
  container boot once it bound a connection to the integration. github-mcp
  and github-git have no mandatory auth, so a bare dependency on either was
  inert and the run started without the integration: it now carries the
  default (93 tools for github-mcp, 7 for github-git) and is resolved like any
  selection, bound to a usable connection or reported in the launch's
  `warnings`. The 14 that declared none move one patch version: browser-use
  1.0.2, browserless 1.0.2, canva-mcp 1.0.3, clickup-mcp 1.2.4, coolify-mcp
  1.0.2, expo-mcp 1.0.1, github-git 1.0.4, github-mcp 1.1.5, gitlab-mcp 1.0.1,
  gmail-mcp 2.3.7, mcpemails 1.0.2, notion-mcp 1.0.3, ssh 1.0.3, twenty-mcp
  1.0.2. Each list names its tools, never `"*"`, and is built as the
  integration's exposed surface within the auth's default scopes: every tool
  that is not hidden, less any whose `required_scopes` the auth's
  `default_scopes` do not cover. So gmail-mcp, canva-mcp and mcpemails default
  to the tools their default scopes (identity and read scopes) cover, fewer
  than their catalog, and an agent that needs another selects it. The other
  eleven default to their whole exposed surface, write tools included
  (`ssh_exec`, `push`): narrowing one to what a task needs is the agent
  author's selection. The platform supplies no fallback: an integration that
  declares no `default_tools` still requires an explicit selection
  (`docs/architecture/INTEGRATIONS_RUNTIME.md`, "Least-privilege selection").
  An inherited `"*"` is the wildcard form for scopes, like a written one: the
  auth's `default_scopes`, unioned with the agent's `scopes`.
  The MCP server's instructions and the chat's tell the model to select only
  the tools an agent needs and to inherit a default only when it needs all of
  it; the chat's context lists a default of up to 12 tools by name and gives a
  longer one as a count.

- **BREAKING (API): a write of an integration manifest refuses a
  `default_tools` entry the platform judges unexposed** (#1923). The
  refusal is `400` `validation_failed` with one `errors[]` item per entry,
  `{ field: "manifest.default_tools", code: "invalid_manifest" }`, whose
  `message` names the tool (`findUnexposedDefaultTools`,
  `@appstrate/core/integration`). What is refused depends on the source:
  - every source, on create, draft save, file write, import (of a bundle, its
    root package only), publish, restore and fork: a name `hidden_tools`
    lists, the name of a connect tool, or the upload companion of a hidden
    `api_call`;
  - `source.kind: "none"`, by the manifest schema, so on read too: a name
    outside the manifest's catalog (the tools `_meta["dev.appstrate/api"]`
    supplies, plus any `tools_policy` key), when every `_meta` key of the
    manifest is in the `dev.appstrate/` namespace (a manifest with no `_meta`
    counts). This is the schema's existing refusal, with one exemption added:
    a manifest carrying another vendor's `_meta` key is not judged on
    membership;
  - `local`, on create, draft save, import (of a bundle, its root package
    only, before anything is written) and publish: a name outside the
    `tools[]` of the referenced mcp-server, at the version a run would spawn
    (on a bundle import, resolved over the versions the bundle carries and
    the stored ones), and outside the integration's `api_call` tools. Any
    save of the integration, even one that does not touch the manifest, is
    judged against the mcp-server version a run would spawn at that moment.
    When the mcp-server does not resolve, or declares no `tools[]`, nothing
    more is judged;
  - `remote` that declares a `tools_policy`, on the doors of the first item:
    a name outside the manifest's catalog (the table's keys, plus the
    `api_call` tools). The table already bounds what an agent can select by
    name (`unknown_tool`), so a default cannot name a tool no agent could
    pick. A `remote` source that declares no `tools_policy` is judged no
    further: its catalog is the endpoint's, a name it does not serve selects
    nothing at run time, and a run left with no callable tool still aborts.

  A stored `remote` or `local` manifest that names a refused tool still loads;
  its next write is refused. Remedies: remove the entry from `default_tools`;
  for `local`, have the mcp-server declare the tool; for `remote`, declare it
  in `tools_policy` (`{}` for one that needs no scope) when the endpoint
  serves it.

- **BREAKING (API): MCP refusals, space identity and per-space audience**
  (#1911).
  - A refused tool call is a tool result with `isError: true` and JSON text
    `{ code, error, … }` (`missing_argument`, `unknown_argument`,
    `invalid_argument`, `unknown_operation`, `unknown_space`, `space_mismatch`,
    `not_granted`, `not_found`, `too_large`; `arguments` names the faulty
    arguments where one is known), where argument errors were JSON-RPC
    `-32602`. Only an unknown tool name remains a `-32602`. An operation the
    route answered with an HTTP error (`invoke_operation`, a `run_and_wait`
    launch the route rejected) is an outcome, not a refusal: `{ status, body }`
    with `isError: true`, except an `invoke_operation` `403` the caller's
    permissions explain, which is a `not_granted` refusal.
  - `resources/read` of an `appfile://` file that does not resolve is the
    JSON-RPC error `-32002` (resource not found); a malformed URI stays `-32602`.
  - Spaces are identified by `spc_…` id in every machine field: `granted_in`
    and the operation index's `[…]` tags carried names. Names appear in prose
    only.
  - Each space endpoint, `/api/mcp/o/:org/s/:space`, is its own RFC 8707
    resource: its RFC 9728 metadata's `resource` is the space endpoint URL,
    where it was the organization's URI. It accepts a token bound to that space
    or to its organization. The authorization server mints a space's resource
    on first request, and removing a member revokes their space-bound tokens.
  - A space-bound token is pinned to its space on the REST API and capped like
    a space API key: organization-level permissions (member management,
    organization settings) are out of its reach whatever the user's
    organization role. Use an organization-bound token for that work.
  - `run_and_wait`'s `connection_overrides` shares the connection-set schema of
    the REST routes (UUIDs, no duplicates).
- **BREAKING (operators): `EGRESS_ALLOW_INTERNAL_HOSTS` takes bare hostnames
  only** (#1912). An IPv6 literal, a port, a scheme, a path, a wildcard or a
  non-canonical spelling now refuses boot; see Operators.
- **ssh-mcp 1.0.3: hand-rolled JSON-RPC server.** Protocol versions `2025-11-25`,
  `2025-06-18` and `2024-11-05` (no JSON-RPC batches, so not `2025-03-26`);
  malformed input answers `-32700`, an invalid request `-32600`. stdin is read
  continuously and tool calls run one at a time. A caller that asks for progress
  gets a notification every 15 s. A cancelled `ssh_exec` (client timeout or
  abort) stops the command on the target, as a timed-out one is, and so do the
  client leaving (stdin closed) and SIGTERM, SIGINT or SIGHUP. The stop sends
  SIGTERM and returns; SIGKILL follows 5 s later from a detached process on the
  target, so `remote_process` is now `stopping`, `already_exited` or `unknown`
  (no more `terminated` or `still_running`). A cancelled `ssh_write_file` or
  `ssh_edit_file` writes nothing unless its upload had started.
- **Progress-reporting MCP calls are capped at 1 h** (`MCP_PROGRESS_CALL_MAX_TOTAL_MS`,
  `packages/mcp-transport`), in addition to the run deadline. `MAX_WAIT_SECONDS`
  stays 55, below the MCP SDK's 60 s request timeout (a unit test holds it there).
- **API: one payer vocabulary, the member payer recorded in the ledger**
  (#1909, #1963). Wire changes on the model and credential endpoints:
  - `billed_to` gains `system` (a built-in model, paid by the platform); it
    takes the values of `MODEL_PAYERS` (`system`, `org`, `user`) or `null`.
  - `binding` (`MODEL_BINDINGS`: `system` | `org` | `user` | `managed`) is
    required on every model, in the vocabulary of `billed_to`: `system` a
    built-in model served by the platform's key, `org` bound to an organization
    credential, `user` unbound (each member serves it with their own
    credential), `managed` an alias. `credentialId` is `null` for `user` and
    `managed`. `owner_type` on the credential endpoints takes
    `MODEL_CREDENTIAL_OWNERS` (`org`, `user`).
  - Credential DTO: `allowed_actions` (`edit`, `delete`, `test`, `reconnect`),
    `bindable`. `bindable` is true for an organization credential, API key or
    subscription. `reconnect` is listed on an OAuth credential the caller may
    edit, flagged or not: an organization one for a
    `model-provider-credentials:write` holder, a personal one for its owner
    holding `connect` or `write`, while the organization allows personal
    credentials. A pairing naming a `credentialId` the caller may not reconnect
    is a 404. The registry gains `personal_allowed`.
  - `model_source` takes `user` (a member's own credential), with `org` and
    `system` (`credential_source` is `MODEL_PAYERS`).
  - `personal_model_credentials` is always served in the organization settings.
  - `PATCH /api/models/{id}` refuses an unbinding with `409 model_scheduled`
    carrying `schedule_ids` when enabled schedules run the model (through their
    override, their agent's model in their space or the organization default).
    `model_credential_required` on a schedule write is judged on its effective
    model.
  - `llm_usage.payer_user_id` and `runs.payer_user_id` record the member whose
    credential paid; a run's OAuth door compares a personal credential's owner
    against `runs.payer_user_id`.

- **BREAKING (API): members bring their own model credentials for the models
  the organization leaves to them** (#1875, #1956). A model bound to an organization
  credential is paid by the organization, and a built-in model by the platform,
  whoever calls. A model with no organization credential (`credentialId: null`,
  "each member uses their own credential") is served only by the payer's own
  applicable credential (a subscription first, then the oldest API key on a
  fixed endpoint), else refused with `409 model_credential_required`. Only a
  user principal pays (session, CLI, MCP instance token, chat loopback): an API
  key, a third-party OAuth token, an end user and a schedule never spend a
  personal credential. One ownership rule covers an API key and a subscription
  (OAuth): `owner_user_id` NULL is an organization credential, bindable to a
  model and serving every caller of it; set, it is that member's personal
  credential. The rules: `docs/architecture/MODEL_ALIASES.md`, "Who pays".
  - Model DTO: `credentialId` is nullable, and `billed_to` (`user` | `org` |
    `null`, for the caller) is added. `POST /api/models` takes `providerId`, which a `null`
    `credentialId` requires; binding a personal credential is refused with
    `400 personal_credential_not_bindable`. One unbound model per provider and
    model id.
  - Credential DTO: `owner_type` (`org` | `user`), `owner_id`, `owner_name`.
    `POST /api/model-provider-credentials` takes `owner_type` (default `org`);
    `user` needs the new `model-provider-credentials:connect` action (granted to
    member and guest) and refuses a custom endpoint
    (`400 personal_credential_custom_endpoint`). `read` lists every organization
    credential; without it a caller lists only its own. Deleting an
    organization credential, or a member's (break-glass), takes `delete`. An
    administrator sees no `oauth_email` on a member's subscription, and labels
    are deduplicated within their owner's scope.
  - `POST /api/model-providers-oauth/pairing` takes
    `{ providerId, owner_type? }` to create a subscription, with the same
    `owner_type` (default `org`) under the same permissions:
    `model-provider-credentials:write` for `org`, `connect` for `user`. It takes
    `{ providerId, credentialId }` to reconnect one: the owner is the
    credential's, and `owner_type` beside `credentialId` is a 400. The redeem
    judges the pairing's minter again, under the membership lock and with their
    current role, by the predicates of the mint: a minter demoted or removed in
    between is refused.
  - `GET /api/model-providers-oauth/pairing/{id}` answers one of four statuses:
    `pending`, `connected`, `failed`, `expired`. `connected` replaces `consumed`
    and always carries a `credentialId`; `failed` is a redeem that spent the
    token and ended without a credential; a redeem in flight reads `pending`.
  - The onboarding quick-connect pairs an organization subscription and seeds
    the models bound to it; a failed seed is shown.
  - Org setting `personal_model_credentials` (default on). Off, personal
    credentials can be neither created, reconnected, probed nor spent, and a run
    pinned to one is refused at its next call.
  - A run's proxy calls on a member-paid model serve the personal credential
    frozen at launch; one deleted mid-run is never replaced by another payer's.
    The public LLM proxy never serves a subscription. The sidecar's token door
    serves an organization subscription to any run of the organization pinned
    to it, and a personal one only to a run its owner pays.
  - Schedules spend organization credentials only: a member-paid model cannot be
    a schedule's `model_id_override` (`409 model_credential_required`), a model
    a schedule overrides with cannot be unbound (`409 model_scheduled`), and a
    schedule firing one through an agent's or the organization's default fails.
  - A subscription is reconnected by whoever may edit it: an organization one
    by a `model-provider-credentials:write` holder, a personal one by its owner
    holding `connect` or `write`, while the organization allows personal
    credentials.
  - A member who leaves the organization takes their personal credentials with
    them. Organization credentials stay, a subscription that member connected
    included.
  - `llm_usage.credential_id` (uuid, no foreign key) records the credential that
    served a call (NULL for a platform key or an alias).
  - `needs_reconnection` is read for the caller on an unbound model: true when
    nothing of theirs serves it and one of their own credentials for it is dead.
- **BREAKING (modules): the chat platform services take the session user**
  (#1875). `resolveChatModel(orgId, presetId, userId)` and
  `checkUsageAllowed({ ..., userId })`. See `packages/core/CHANGELOG.md`.

- **`@appstrate/twilio` 1.1.0 reaches Twilio's product API hosts** (#1904):
  `messaging`, `conversations`, `studio`, `serverless`, `numbers`, `voice`
  and every other host in Twilio's OpenAPI specs: 38 hosts, the former
  `api`, `lookups` and `verify` among them. Calls to Messaging Services,
  Conversations, Studio or Serverless were refused before. The list names
  each host, not a `*.twilio.com` wildcard: some `twilio.com` subdomains are
  run by third parties (`status`, `support`, `community`) and must never
  receive the credential. The connect form is in French. An agent with a
  version range resolves to 1.1.0 and gets the wider allowlist; one pinned
  to 1.0.3 keeps the old one.
- **BREAKING (API): a connection may serve the whole organization, and is
  shared with a set of spaces** (#1870).
  - `shared_with_org` is gone from the connection DTOs (connection list,
    accessible connections, pin candidates). Shares are rows of
    `integration_connection_shares` (#1910), one per connection and space.
    The DTOs add `scope` (`"org"` | `"space"`), `spaceId`, `shared_here`
    (the connection is shared into the current space), `allowed_actions` and
    `origin_space_id` (owner only). The owner also gets `shared_space_ids`
    (the full target set) and `shareable_spaces` (`{id, name}`, the shape
    `/me` uses); a delegated owner sees both filtered to its bound space.
  - A share is changed with `PUT` (`204`, idempotent) and `DELETE` (`204`) on
    `/api/integrations/{packageId}/connections/{connectionId}/shares/{spaceId}`
    and `/api/me/connections/{connectionId}/shares/{spaceId}`. `PATCH` on the
    connection takes the label only: `shared_space_ids` in its body answers
    `400 validation_failed`. New refusals: `400 invalid_share_target`, `403`
    on a share into a space where the owner lacks `integrations:connect`,
    `403 connection_blocked_by_admin` on one into a space blocking user
    connections without `integrations:configure` there, `403` on renaming an
    org-scoped connection one does not own, `403` on reconnecting one with an
    API key or a third-party token, and `409 connection_pinned` on a removal
    an admin pin or an org default still names.
  - `PATCH /api/me/connections/{connectionId}` (owner,
    `integrations:connect` ceiling): label; answers the connection resource.
    A malformed share `spaceId` answers `400 invalid_request`.
  - `GET /api/me/connections`: `space` is `null` for an org-scoped
    connection; new `scope`, `origin_space`, `shared_spaces`,
    `shareable_spaces` and `allowed_actions`.
  - The realtime `connection_update` event adds `orgId`, and `spaceId` is
    `null` for an org-scoped connection, delivered to its owner in every
    space of the org.
  - An org-scoped connection reconnects through an org or system OAuth
    client, never a space's own: `409 connection_scope_narrowing` when
    neither exists;
    `409 auto_client_exists_at_org` on promoting a DCR client to an org that
    already holds one for that server.

- **A connection is reusable across the spaces of its organization**
  (#1870, #1908). Its scope is the tier of the OAuth client that minted it: the
  system client, an org client or none (API key, basic, fields) makes it
  usable by its owner in every space of the org; a space's own OAuth client,
  an end user, or a delegated credential (API key, third-party token)
  keeps it in that space. Registering a space's own OAuth client changes
  which client mints its new connections, never which existing ones serve
  it. The owner shares a connection with chosen spaces; losing access to a space
  withdraws that share only, and deleting a space withdraws it from every
  share. Promoting a space OAuth client to the org widens its connections.
- **Remote MCP clients registered by DCR/CIMD live at the org tier**
  (#1870): one client per organization, integration, auth and authorization
  server, reused by every space. A client registered in a space before this
  release keeps refreshing its connections, which move to the org client at
  their next reconnect.
- **A token refresh that narrows the granted scopes no longer flags the
  connection for reconnection** (#1870): `scopes_granted` is updated, and an
  agent needing a dropped scope gets `insufficient_scopes` when it binds.
- **`block_user_connections` applies when a run binds, not only when a
  connection is created** (#1870): in a space blocking user connections for
  an integration, a member's own connection binds only when shared into that
  space or made in it.
- **Connection labels are unique per owner** (#1622, #1870): a label no
  longer collides with another member's private connection. Two members'
  equal labels in one pin or default are suffixed ` (2)` in the run.
- **BREAKING (MCP): a connection reaches every space the caller holds a role
  in, and each call names its space; a space is pinned by the URL, never by
  `X-Space-Id`** (#1825). Every tool that acts in a space requires a
  `space_id` argument, reads and writes alike; without it the call is a
  `-32602` listing the caller's spaces. To confine a connection to one space,
  use `/api/mcp/o/<org>/s/<space>` (same OAuth token): the endpoint answers a
  request carrying `X-Space-Id` with a `400` naming that URL. API keys and
  end-user tokens stay pinned to their own space. A caller who reaches no space
  is a `403`; no request lands on the default space any more. The CLI's Claude
  Code plugin now pins by URL, so its first sync after the upgrade asks for the
  plugin's OAuth login once. Details: `docs/guides/connecting-mcp-clients.md`.
- **The repository requires Bun 1.4.2 or later** (#1878): `packageManager`
  moves to `bun@1.4.2` and the root `engines.bun` to `>=1.4.2`, which the root
  test preload enforces. CI reads the version from `packageManager` (setup-bun
  `bun-version-file`), and the Dockerfiles and the devcontainer pin the same
  `oven/bun:1.4.2` base, held to it by `scripts/test/bun-version-pins.test.ts`.
  Every install, in CI and in the images, runs `bun install --frozen-lockfile`,
  which replaces CI's `git diff --exit-code bun.lock` check. Published packages
  keep their own `>=1.3.9`.
- **A local integration runner can reach a host listed in
  `EGRESS_ALLOW_INTERNAL_HOSTS`** (#1819). The sidecar's CONNECT, MITM and
  transparent listeners refused every private, loopback or link-local
  address whatever the list said. They now exempt a listed host on a port a
  declared, untemplated `authorized_uris` entry names (a known scheme's
  default port when it names none), with `allow_all_uris` off. Never
  loopback nor the sidecar's own addresses, literal or resolved, on every
  path; a host from a connection value or a wildcard is never exempt; the
  runner's allowlist still applies. An `api_call` keeps its per-host rule. The rule:
  `docs/architecture/SIDECAR.md`, "Runner egress allowlist".
- **BREAKING (operators): `INTEGRATION_RUNTIME_ADAPTER` is retired and
  ignored** (#1819); see Operators.
- **BREAKING (agents): a Gmail connection no longer gets write access by
  default** (#1871). `@appstrate/gmail` 1.1.7 drops `gmail.send` and
  `@appstrate/gmail-mcp` 2.3.6 drops `gmail.compose` from `default_scopes`,
  which every connection of the auth requests: a connection made for a
  read-only agent is read-only. `@appstrate/gmail` has no `tools_policy`, so an
  agent that sends mail without declaring the scope now gets a read-only
  connection and fails at run time. Migration: declare it,
  `integrations_configuration["@appstrate/gmail"].scopes:
["https://www.googleapis.com/auth/gmail.send"]`. A `@appstrate/gmail-mcp`
  agent selecting `create_draft` gets `gmail.compose` from its tool; one with
  `tools: "*"` declares it the same way. Existing connections keep what they
  were granted.
- **With no pin, default or override, a run binds its actor's one own
  connection and asks among several** (#1871, #1929). The cascade's last
  layer binds the actor's one own connection on an auth serving the agent's
  selection (`source: fallback_auto`); several answer
  `must_choose_connection`, whatever their accounts, their scopes and the
  space each was made in. A member's connection is usable in every space of
  its organization (#1870), so a member who connected one integration from
  two spaces owns two in each: their agents there ask until an admin pin, an
  org default, a member pin or `connection_overrides` names the set, and a
  second connection made later opens the same choice for every agent no layer
  names a set for. Health never changes the answer: an only own connection
  that is dead is bound and reported `needs_reconnection`. A connection
  another member shares is never bound without an explicit pick. The item's
  `title` is `Connection Choice Required` and, at a launch over the actor's
  own connections, its message is
  `Integration '<id>' needs a connection choice — pick one.` Its
  `candidate_connections` list every serving connection, own and shared,
  least privilege first: the order of readiness `candidates[]` (#1913). The
  credential proxy outside a run binds by the same rule: the caller's one own
  connection, and among several the one `X-Connection-Id` names.

- **BREAKING (API): the write of an enabled schedule names its connection
  sets** (#1929). For a schedule running as its caller or as an end user,
  creating it, or updating one it leaves enabled (a rename included), answers
  `409 missing_integration_connection` with one `must_choose_connection` item
  per integration whose set nothing names (no admin pin, org default, member
  pin of the schedule's actor or `connection_overrides` entry) while the
  actor owns a connection serving it, a single one included: that write takes
  no default. Nobody answers at a fire the choice a second connection made
  later would open, so the set is named at the write. Remedy: name one of the
  item's `candidate_connections` in the schedule's `connection_overrides`, or
  pin one for the agent (an end-user actor holds no pin). A caller writing a
  schedule that runs as another member cannot name that member's own
  connections and is not asked: the write takes the actor's one own
  connection by default, and with several it answers `must_choose_connection`
  listing only the connections shared in the space. The rule is on writes only:
  a fire resolves like any run (above), and a write that leaves the schedule
  disabled is not refused. The dashboard's schedule form names
  the caller's own default connection when it saves a schedule running as
  them.
- **BREAKING (API): removing a pin or an org default answers `200` with the
  number of schedules it disabled** (#1933).
  `DELETE /api/me/integration-pins/{agentPackageId}/integrations/{integrationPackageId}`,
  `DELETE /api/integrations/{packageId}/pins/{agentPackageId}` and
  `DELETE /api/integrations/{packageId}/default` answer
  `200 { "schedules_disabled_count": <integer> }` where they answered `204`.
  The count is that of the schedules the removal disabled (see Fixed), 0 when
  it disabled none, nothing to remove included.
- **Google integrations request `userinfo.email` by default** (#1871):
  `@appstrate/gmail` 1.1.7, `@appstrate/gmail-mcp` 2.3.6 and
  `@appstrate/google-{calendar,contacts,drive,forms,sheets}` 1.0.6 list it in
  `default_scopes` next to `email`, the form Google grants in its place, so a
  connection no longer reads as granting more than its baseline.
- **BREAKING (API): a declared integration blocks a run only when the agent
  marks it `required`** (#1830, #1848, afps-spec#28). A non-required
  integration binds 0..N connections and never blocks for lack of one; the
  run starts without it and the launch (run, inline run, remote run, schedule
  write) answers a `warnings[]` item naming it (`field` `integrations.<id>`)
  with the code the same state raises as a `409` item on a `required`
  integration, and the same fields:
  - `not_connected` (`auth_key`, `required_scopes`, plus a `connect_url` on
    an agent-run or inline-run launch that sent `X-Appstrate-Connect-Offers`;
    never stored with an idempotent `201`, so a replay carries none; MCP
    `run_and_wait` warnings carry no connect link, so an MCP client gets the
    warning and can call
    `initiateIntegrationConnect`, and the in-app chat gets them through its
    own launcher);
  - `must_choose_connection` when only connections other members share
    serve (`candidate_connections`);
  - `auth_key_mismatch`: when the agent's `auth_key` is a declared auth that
    serves its selection, the item (`409` or warning) carries `auth_key` and
    `required_scopes` and, when connect offers are requested, a
    `connect_url` to connect the agent's required auth;
  - `integration_not_active` when the integration is switched off in the
    space; the run's `integrations_unbound` lists it too;
  - `integration_unbound` only when a cascade layer holds `[]` (below),
    named by the item's new `source` field, with no connect target since the
    choice was deliberate.

  An inert integration (selecting no tool or scope, needing no auth) is
  skipped first and yields nothing, as the run would not start it anyway.

  A `required` integration keeps the old behaviour: a
  `409 missing_integration_connection` with `not_connected`,
  `auth_key_mismatch` or `integration_not_active`, and `required` also makes an integration that
  selects no tool or scope count, where it used to be skipped as inert.
  Breakage and ambiguity refuse for every integration, `required` or not: a
  missing or invalid integration package, `must_choose_connection` over
  several own connections, and a bound connection that is dead, outranked,
  unavailable, under-scoped or on an auth serving none of the selected tools.
  The `run.connection_missing` webhook still fires for blocking refusals only.

- **BREAKING (API): success responses gain `warnings`** (#1830, #1850),
  always present, possibly empty: `POST /api/agents/{scope}/{name}/run` (201),
  `POST /api/runs/inline` (201), `POST /api/runs/inline/validate` (200, now
  `{ valid: true, warnings }`), `POST /api/runs/remote` (201), schedule
  create (201) and update (200), where `warnings` is nullable: `null` when the
  write judged nothing to report (the schedule is disabled, the update moves
  nothing a fire resolves with — actor, `connection_overrides`,
  `version_override`, `dependency_overrides`, switching it on — or the actor
  is another member, whose connections the caller must not learn of), `[]`
  when it was judged and the fires lack nothing. A schedule written for
  another member keeps the shared-only filtering on its errors. The MCP and
  chat `run_and_wait` results always carry the launch's `warnings` (`[]` when
  none).
- **BREAKING (API): connection sets accept `[]`, "use none"** (#1830): admin
  pins, member pins, run and schedule `connection_overrides`, and MCP
  `run_and_wait`'s `connection_overrides`. A layer holding `[]` wins and stops
  the cascade: the integration starts with no connection, with an
  `integration_unbound` warning whose `source` names that layer, and the
  agent is told it runs without it whatever its tool selection. `[]` in
  `connection_overrides` for an integration the launched manifest marks
  `required` is refused at a run launch and at a schedule write:
  `400 validation_failed` with an item
  `{ field: "connection_overrides.<id>", code: "required_integration_unbound" }`
  (#1848). A pin accepts `[]` whatever the manifest says; a run
  whose version marks the integration `required` then fails with a new `409`
  item `required_integration_unbound`. Org defaults stay `1..20`. A layer
  with no row or no key is still absent and passes to the next, as is a
  schedule update's `connection_overrides: null`, which clears them all; a
  `null` set for one integration is refused (`400`).
- **BREAKING (API): the connection readiness DTO**
  (`GET /api/agents/{scope}/{name}/connection-readiness`) gains `required`
  per integration, and `admin_pinned_connection_ids` /
  `member_pinned_connection_ids` become `string[] | null` (`null` = no pin,
  `[]` = pinned to none), and `org_default_connection_ids` is `null` when no
  org default exists. Per integration, `resolution.warning` is the launch's
  `warnings[]` item itself, replacing `required_auth_key` and
  `available_auth_keys`; `null` when the run binds the integration, is
  refused over it, or never needed it. A non-required integration the run
  starts without reads `run_blocking: false`, `error_code: null`,
  `resolved_connection_ids: []` and a non-null `resolution.warning` (#1830,
  #1848).
- **BREAKING (API): integration status reads an auth's
  `_meta["dev.appstrate/auth"].required` as absent = `false`** (#1830), like
  the rest of the platform, instead of absent = `true`: `auths[].required` on
  the integration status no longer reports an auth as required when its
  manifest does not say so.
- **BREAKING (MCP): `run_and_wait`'s result changes shape and its unstreamed
  wait is bounded** (#1844, #1851).
  - A call without a `progressToken` returns `done:false` with the run `id`
    after ~45 s, launch included, instead of waiting to the end: nothing keeps
    such a request alive past the 60 s timeout of MCP clients. The run keeps
    going: continue with `getRun` (`query: { wait: true }`), never with a
    second `run_and_wait`.
  - `done:false` carries no `error`; the next step comes as a second text
    block.
  - The tool declares a strict `outputSchema` (`RunAndWaitResult`, pending or
    terminal), and the server validates every `structuredContent` against
    it. `warnings` is always present.

  The result is truncated on the MCP path too, and files are fetched only once
  `done`. The 15 s heartbeat and the 45 s unstreamed wait derive from the
  SDK's 60 s request timeout.

- **BREAKING (API): one `token_usage` contract** (#1846). OpenAPI publishes a
  `TokenUsage` component (integer counters, `tiers`, no other key) used by
  `Run.token_usage` (a closed `TokenUsage | null`) and the finalize body's
  `usage`. A fractional counter makes the usage invalid — a `success`
  finalize answers `400` — and unknown keys inside `usage` and malformed
  bands are dropped, never stored. `TokenUsageTier` documents that `input_tokens_above` is
  compared to the whole prompt while its counters stay net of cache.
- **`@afps-spec/schema` `^0.9.0`** (was `^0.8.0`; root, `@appstrate/core`,
  `@appstrate/afps-runtime`), which declares
  `integrations_configuration.<id>.required` as a boolean (afps-spec#28): an
  agent manifest whose `required` is not a boolean is now refused at publish,
  import and inline launch (#1830).
- **The launch and schedule `409`s type `errors[].code`**
  (`MissingIntegrationConnectionProblem`), and connection-id sets declare
  `uniqueItems` in OpenAPI (#1848).

- **A subscription run or chat turn prices each model call at its price tier**
  (#1552). The runner's cumulative usage and a subscription chat turn's usage
  now carry per-tier token bands (`token_usage.tiers`, documented in OpenAPI),
  and the `runner` / chat ledger rows price each band at its tier instead of
  the whole sum at the base rate. The agent container keeps the `MODEL_COST`
  tiers, so its reported cost still matches the server's. A subscription
  provider is therefore offered tiered models too: Claude Haiku 5.5 becomes
  selectable on `claude-code`, and `verify:system-models` no longer fails on a
  reachable subscription price tier. Ship the runtime-pi image and the
  Firecracker rootfs with this release: an older runner strips the
  `MODEL_COST` tiers and emits no bands, so its runs price at the base rate.
  Malformed bands are dropped (and logged); the counters are kept.

- **The chat holds back a `run_and_wait` call's connect offers only while its
  live (preliminary) updates stream** (#1851).

- **Firecracker guest artifacts join the version contract** (#1852). The
  runner daemon reports the release of its installed kernel and rootfs on
  `/v1/health` (`artifactsVersion`). A released platform refuses at the
  handshake a daemon whose artifacts come from another release, and names the
  fix: `FIRECRACKER_ARTIFACTS_VERSION=<APP_VERSION>` on the runner host. Until
  the handshake passes, the agent runtime stays not ready and the platform
  keeps retrying. A `dev` platform or locally built artifacts
  (`FIRECRACKER_ARTIFACTS_LOCAL`) are exempt.

- **The `integration_dropped` run log is `warn`** unless a layer chose no
  connection (`info`), and names the code; the agent prompt's reason for a
  switched-off integration reads "it is switched off" (#1849).
- **Credential refresh failures speak one vocabulary** (#1853; sidecar
  protocol: the platform and the images ship together). The
  integration-credentials `410` code `INTEGRATION_CONNECTION_NEEDS_RECONNECTION`
  becomes `integration_connection_needs_reconnection`; the OAuth model-token
  codes `OAUTH_REFRESH_REVOKED`, `OAUTH_REFRESH_TOKEN_MISSING` and
  `OAUTH_CONNECTION_NEEDS_RECONNECTION` become one
  `oauth_connection_needs_reconnection`; every `410`/`502` carries a `cause`.
  The sidecar reads only the status.
- **A failed model-token refresh answers `502`** with a `cause` (was `500`)
  (#1853). A model credential whose transient refresh failures pass the
  threshold answers `410` with cause `refresh_failures_exhausted` right away,
  like integrations.
- **"No connection" works the same way on every screen** (#1855): a schedule
  run by another member, agent pins, the connection picker. Unticking the
  last connection clears the choice; only the explicit "No connection" box
  records "no connection".
- **The dashboard shows a schedule's "will start without" toast only when the
  server reports `warnings`** (#1850), with no client-side guess.
- **`Idempotency-Key` stores only a request that executed (a 2xx)** (#1856).
  A refusal (4xx) is no longer replayed for 24 h: the key is released and a
  retry is judged again, so a launch retried after connecting the missing
  integration runs. The `Idempotency-Key` and `Idempotent-Replayed` docs say
  a replay re-serves the stored 2xx under current permissions, without the
  bearer connect links of its `warnings`.

- **`@appstrate/connect` `parseTokenResponse` returns
  `scopesReturned: string[] | null`** instead of `scopesGranted`, and no
  longer takes the requested scopes (#1854): `null` means the response omitted
  `scope` (RFC 6749 §5.1), and an echoed `scope` with no token (`""`, `" "`)
  is treated as omitted. `exchangeAuthorizationCode` drops its
  `scopesRequested` input; the integration callback applies the
  requested-scopes fallback itself.

- **An internal error during an integration credential refresh is no longer
  reported as a transient upstream failure** (#1847). A database fault or an
  incoherent OAuth client configuration makes the sidecar refresh endpoint
  answer `500`, and the credential proxy logs it as an error while relaying
  the upstream `401`.
- **One refresh decision for every credential path** (#1829). A
  2xx token response carrying `error: invalid_grant` is classified revoked,
  on a refresh and on a code exchange; the `410` problem's `detail` wording
  changed.
- **A run's Configuration tab says why each integration started without a
  connection** (#1849): not connected, a pick needed, another auth method,
  switched off, or no connection chosen and by whom.

### Added

- **`GET /api/credential-proxy/connections`** (#1894, #1957): what a call
  through the credential proxy outside a run would accept for the caller,
  read with the rule the proxy applies. A holder of
  `credential-proxy:call-own` alone gets their own connections; a holder of
  `credential-proxy:call` gets the connections usable in the space, and under
  an enforced org default only its members. Per connection:
  the `integration_package_id` and `connection_id` to send, its label,
  `owned_by_actor` (`false` for another member's connection shared into the
  space) and auth, `scopes_granted`, the auth's `authorized_uris`,
  `allow_all_uris`, and the two flags a call would still be refused on,
  `needs_reconnection` and `call_permission_required`. It decrypts nothing: an
  `authorized_uris` entry templated on a credential field is given as the
  manifest declares it (`{$credential.<field>}`), and a caller targets it by
  writing `{{<field>}}` at that place in the target. Requires
  `credential-proxy:call-own`, which `credential-proxy:call` implies.

- **A journal of the credential proxy's calls** (#1894). Every call that may
  have sent a connection's credential writes one row once its outcome is
  known: who acted and through which API key, the connection and its owner,
  the integration, the run it named, the method, the target's host, the
  outcome, the duration and the `Request-Id`. The outcome is the
  upstream's status for a response relayed, the proxy's own code for a
  failure after dispatch, a buffered body that breaks off after its headers
  included. A refusal decided before anything was sent writes none. Two
  reads, newest first, paginated by the `Link` header:
  - `GET /api/me/connections/{connectionId}/calls`: the connection's owner
    reads every call made with it, whoever made it and from whichever space;
  - `GET /api/integrations/calls`: a holder of `integrations:configure` reads
    every call made in the space.

  It covers the platform proxy only, keeps the target's host and not its
  path, and nothing prunes it; its limits in full:
  `docs/architecture/INTEGRATIONS_RUNTIME.md`, "AFPS Integrations — platform
  credential proxy (`/api/credential-proxy/*`)". BREAKING: the audit action
  `integration.connection.proxied`, which recorded the first use per session
  of a connection the caller did not own, no longer exists; an alert or a
  report that matches it reads the journal instead.

- **MCP: `list_connections` and `api_call`** (#1894, #1957), declared to a
  bearer caller holding `mcp:invoke` and `credential-proxy:call-own` (which
  `credential-proxy:call` implies).
  `list_connections` is the listing above. `api_call` sends 1 to 50 requests
  through the credential proxy in one call, each with typed arguments
  (integration, method, target, headers, body, connection) in place of the
  route's control headers, and returns one entry per request, in order: the
  upstream's status, a few headers and a text body cut at
  `max_response_bytes`, or the platform's refusal of that request, which does
  not stop the others. One result carries a bounded total of body bytes. The
  tool generates the proxy session and returns its `session_id`, to pass back
  to keep the upstream's cookies. It names no run: its calls reach what a
  call outside a run reaches for the caller (see Changed), a connection
  another member shared included when the caller holds
  `credential-proxy:call`. Guide:
  `docs/guides/connecting-mcp-clients.md`.

- **Boot warning for environment keys this version does not read.** One `warn`
  line lists each set key whose namespace is one the platform reads and that no
  current setting consumes, so a renamed, retired or misspelled variable is
  visible. Namespace rule and limits: `docs/ENV.md` § Unread keys.

- **Personal model credentials** (#1875). A member brings their own model
  credential (an API key for a fixed-endpoint provider, or a subscription where
  a subscription module is enabled) from Préférences → Identifiants de modèle,
  for the models the organization sets to « Chaque membre utilise son propre
  identifiant ». Every other model stays paid by the organization. The run and
  chat pickers say « Votre identifiant » or « Identifiant requis », the chat
  links to the fix, and an organization setting can switch the feature off.
  Leaving the organization deletes the member's personal credentials.

- **`integrations_configuration.<id>.required`** (AFPS §4.4, afps-spec#28):
  the agent needs at least one connection of that integration to run (#1830).
  The agent editor has a "required" toggle per integration, and the
  connection pickers a « Aucune connexion » ("No connection") option that
  pins no connection.
- **The agent is told which declared integrations it runs without** (#1830):
  its system prompt lists each integration unavailable in the run and why,
  and tells it not to claim results from them. A run started without one
  shows it on the run page; the chat renders a connect card from a warning
  that carries a `connect_url`, the CLI prints one `⚠` line per warning with
  `(code via source)` (refusal lines too), and the MCP server instructions
  explain both. The launch toast and the agent's Connections tab say who
  chose "no connection": you, an admin, the space default, this run or the
  schedule (#1848).
- **A run records why it started without an integration** (#1830, #1849):
  the run resource's `integrations_unbound` is
  `[{ integration_package_id, code, source }] | null`, one item per declared
  integration the run bound to no connection, those switched off in the space
  included. `code` is the launch warning code, `source` the layer that chose
  none on `integration_unbound` (else `null`). It is stored at creation for
  manual, scheduled, inline and remote runs (new nullable column
  `runs.integrations_unbound`, migration `0085`); runs created before read
  `null`. The codes are visible to the run's actor and to `runs:read-all`
  holders (`SECURITY.md`).
- **The `run.started` webhook and module event carry
  `integrationsUnbound: [{ integrationPackageId, code, source? }]`** (#1849).
- **`appstrate run --report --json` announces the run** with an
  `appstrate.report.started` line (`runId`, `instance`, and `warnings` when the
  registration reported some), as `--remote --json` does with
  `appstrate.remote.triggered` (#1830). A refused launch prints its items one
  per line. The locally executed agent is told which integrations the
  platform bound to none, and their tools are not exposed to it.
- **The agent detail's integrations carry `required` and `auth_key`** (#1830),
  as the manifest's `integrations_configuration.<id>` declares them.
- **A run launch's `409 missing_integration_connection` carries
  `version_ref`** (#1856), the definition it judged (`draft` or a semver, as
  on `Run.version_ref`): an omitted `version` launches the latest published
  version while readiness reads the draft for a writer, so re-check readiness
  with `version=<version_ref>`. The dashboard's recovery modal reads it
  instead of remembering the version itself.
- **`POST /api/runs/remote` takes `connection_overrides`** (#1929), the
  per-run connection sets of the other launch routes, for both source shapes:
  applied to the readiness check and to the run's binding, and stored on the
  run. It is how a remote launch answers `must_choose_connection`. A set of
  several is refused with `409 missing_integration_connection` and a
  `remote_binds_one_connection` item, since a remote run binds one connection
  per integration.
- **`appstrate run --connection <integration>=<connection-id>`** (#1929),
  repeatable; several values for one integration form its set under
  `--remote`, a run executed locally binding one connection per integration.
  The picks are sent as the launch's `connection_overrides`, by `--remote` and
  by a local run reporting to the instance. The flag is refused whenever no
  run ends up registered on the instance: reporting off, no profile or API
  key, `--integrations none` or `local`, or a registration that failed under
  `--report-fallback console`. A `must_choose_connection` refusal or launch
  warning prints each candidate on its own line with the flag naming it.
- **A connection added from an agent joins that agent's pin** (#1929). In the
  dashboard, a connection created from an agent's Connections tab or from the
  launch recovery modal is added to the set the agent binds for the member and
  written to their pin at once; one created from the integration page or the
  settings binds nothing. The recovery modal pins like the tab: a choice made
  there is the member's pin, and Re-run waits until every row is answered,
  then replays the launch without its own connection pick for each refused
  integration, so what the row shows is what runs. With no connection to bind, the picker reads "Connect" or
  "Choose" instead of "Inherit", and the refusal shows whole.
- **An unset connection pick shows what the agent would bind** (#1929). In the
  dashboard's schedule form and "Run with options" modal, an integration with
  no pick shows the connection the usual resolution binds, marked as the
  default, where it read "Inherit"; the entry that reset to "Inherit" is
  offered only for an explicit pick. "Run with options" keeps the connection
  picks of a launch sent before the version's integrations loaded, where it
  dropped them all.
- **Connection readiness says which integrations are inert** (#1929): each
  integration of `GET /api/agents/{scope}/{name}/connection-readiness`
  carries a required boolean `inert`, true when the agent declares it with
  nothing a run would start, so a run resolves no connection for it whatever
  `resolution` reports for the picker.

- **Expo — EAS builds, submissions, Workflows and store feedback over Expo's
  hosted MCP server (#1834).** `@appstrate/expo-mcp@1.0.0` joins the fixed-host
  DCR remote-MCP family (`notion-mcp`, `canva-mcp`, `clickup-mcp`,
  `mcpemails`): `streamable-http` against `https://mcp.expo.dev/mcp`, DCR as a
  public client with PKCE (S256) under the single `mcp:access` scope. Its 38
  tools come from the live server's `tools/list` (Expo's documentation lags
  it). A read-only agent selects only `build_list`/`_info`/`_logs`,
  `workflow_list`/`_info`/`_logs`/`_validate`, `workflow_create` (returns
  YAML), `testflight_crashes`/`_feedback`, `playstore_crashes`, the store
  reviews, the seven `observe_*` EAS Observe reads, `sandbox_list`,
  `sandbox_wait` (polls status) and the two documentation tools; the rest
  change state: builds, workflow runs, cancellations, store submissions and
  review replies, `learn` memory, `usage_budget_create`, and sandboxes
  (`sandbox_create` is billable, `sandbox_exec`, `sandbox_write_stdin`,
  `sandbox_stop`). Expo's local capabilities act on a member's own dev server
  and are not declared, so the sidecar filters them out. Expo has no userinfo
  endpoint: unless the token response names the account, connections to
  different Expo accounts share one account key and a reconnect is unchecked.

- **Browser Use — delegate web tasks to Browser Use Cloud's browser agent
  (#1880).** `@appstrate/browser-use@1.0.0` targets the hosted v3 MCP server,
  `streamable-http` against `https://api.browser-use.com/v3/mcp`, with an API
  key sent as `X-Browser-Use-API-Key` with no prefix: the first remote
  integration delivering its credential outside `Authorization`. Not OAuth:
  Browser Use's RFC 9728 protected-resource metadata names only the v1 `/mcp`
  resource (`/.well-known/oauth-protected-resource/v3/mcp` is 404), and its
  authorization server issues no refresh token, so an OAuth connection would die
  when its access token expires. `run_session` and `send_task` consume credits,
  `stop_session` changes state; `get_session`, `get_session_messages`,
  `list_sessions` and `list_browser_profiles` read. Tasks can run for minutes,
  so the agent polls `get_session`. Cloud only: the open-source `browser-use`
  library is not a self-hostable copy of this API (its MCP server is stdio-only,
  with other tools); a self-hosted browser is #1827. `tools/list` is public, so
  the weekly conformance monitor checks tool parity without a credential.

- **Browserless — headless browsers over Browserless's MCP server, Cloud or
  self-hosted (#1893).** `@appstrate/browserless@1.0.0` speaks `streamable-http`
  to a `base_url` connection variable defaulting to the Cloud
  (`https://mcp.browserless.io/mcp`), as `twenty-mcp` and `gitlab-mcp` do.
  Self-hosted is `@browserless.io/mcp` (SSPL-1.0, for operators who run it)
  started with `TRANSPORT=httpStream` and pointed at the operator's Browserless
  by `BROWSERLESS_API_URL`. One `api_key` auth, sent as `Authorization: Bearer`,
  valid on both. Not OAuth: Browserless Cloud's dynamic client registration
  accepts only a fixed allowlist of redirect URIs and refuses Appstrate's
  callback (`invalid_redirect_uri`, observed live). Tools mirror the Cloud's
  live `tools/list`. `hidden_tools` holds `browserless_link_connect` and
  `browserless_link_checkout` (Stripe Link wallet, payment checkout), and
  `browserless_agent`, whose input schema exceeds the sidecar's 8 KB
  tool-schema cap, so it could never reach an agent. No
  `allow_undeclared_tools`: a new upstream tool is reviewed first. On the
  open-source image, `browserless_function` (Puppeteer code) and
  `browserless_skill` (local recipes) work; the Cloud account tools are not
  served; scraping, export, map, search and crawl need Cloud/Enterprise routes.
  `tools/list` requires a token: the weekly conformance monitor checks parity
  once a Cloud token for `@appstrate/browserless` is in `CONFORMANCE_TOKENS`.
  Cloud calls consume units.

- **Playwright MCP — a self-hosted Chromium driven through Microsoft's
  Playwright MCP server (#1917).** `@appstrate/playwright-mcp@1.0.0` speaks
  `streamable-http` to a `base_url` connection variable with no default, as
  `coolify-mcp` does. The operator runs `mcr.microsoft.com/playwright/mcp`
  (Apache-2.0) with
  `node /app/cli.js --headless --browser chromium --no-sandbox --isolated --no-webmcp --port 8931 --host 0.0.0.0 --allowed-hosts <Host:port>`.
  `--isolated` is required, `--cdp-endpoint` included: without it every MCP
  session shares one persistent profile, so concurrent runs fail and a run
  inherits the cookies and logins of earlier runs, across users; with it each
  run gets a fresh in-memory browser context. `--allowed-hosts` compares the
  raw `Host` header the server receives, port included (behind a reverse
  proxy, the one it forwards). `--no-webmcp` keeps pages from publishing their
  own tools: they are filtered, but their listings would reach the snapshot as
  untrusted text. The browser reaches whatever its container reaches, internal
  services and cloud metadata (169.254.169.254) included, while
  `authorized_uris` and the SSRF guard cover only the sidecar's call to
  `base_url`: run it on a network with restricted egress (for example
  `--proxy-server` to an egress proxy), never next to internal services. A
  private `base_url` must be listed in `EGRESS_ALLOW_INTERNAL_HOSTS`. The
  agent drives the page through accessibility snapshots (navigate, click,
  type, forms, dialogs, tabs, console, network, JavaScript evaluation,
  screenshots). The six `browser_mouse_*` tools exist only with
  `--caps vision`, so a live conformance instance runs with it.
  `browser_pdf_save` (`--caps pdf`) is not declared: it writes the PDF to the
  server's disk, where the agent never reads it. With `--cdp-endpoint` the
  server drives an existing Chromium instead, for example a headful one whose
  live view lets a person watch or take over. Playwright MCP has no
  authentication of its own, so the one `api_key` auth, sent as
  `Authorization: Bearer`, is for a token-checking reverse proxy the operator
  puts in front of it; anyone who reaches the port directly drives the
  browser. `hidden_tools` holds `browser_run_code_unsafe`, which runs
  arbitrary JavaScript in the server process, and `browser_file_upload` and
  `browser_drop`, which read files from the server's disk, never the agent's.
  No `allow_undeclared_tools`: a new upstream tool is reviewed first.
  `default_tools` lists every declared tool that is not hidden, so an agent
  that selects no tools (the chat's default) gets the browser rather than a run
  that fails at boot with zero tools registered.

- **Model capabilities say what reasoning level `off` puts on the wire**
  (#1774). `OrgModel.generation` and the provider registry's models carry
  `reasoning.off`: `disables` when Pi sends an explicit reasoning-off
  parameter, `unsent` when it sends none and the server keeps its own default
  (some models still reason). The server derives it from the model a run
  builds; it is absent when the model does not reason or does not take `off`.
  An alias never reports it: it would identify the backing model. The live
  model catalog drops a record whose `off` cannot be derived or differs from
  the payload Pi builds.

### Fixed

- **The sidecar's `/mcp` no longer waits for the integration boot, and the
  agent's boot report has one deadline** (#1963). `/mcp` held the agent's MCP
  handshake for up to 30 s while integrations booted, although the agent
  reads `GET /integrations/boot-report` (which waits for the boot) before it
  lists its tools (#1936); the handshake, and `mcpConnectMs`, complete as
  soon as the sidecar listens, and the `integration boot wait exceeded` log
  line is gone. The boot report fetch retried a timed-out request as a
  transient race, so a hung boot failed the run after about 180 s instead of
  the documented 60 s: it has one 120 s deadline for every attempt together,
  retries any failed request other than the deadline's own abort, and takes
  an HTTP error or an unreadable body as final. The agent container starts its heartbeat
  as soon as its sink is built, before its first event, so workspace
  provisioning, the MCP connect and the boot report wait are covered and the
  stall watchdog no longer reaps a run waiting on a slow integration boot as
  "Runner stopped reporting".
- **An integration's connection list keeps its order** (#1963).
  `GET /api/integrations/{packageId}/connections` returned its rows in
  physical storage order, so renaming or refreshing a connection moved it in
  the settings list. It lists them oldest first, the order the resolver and
  the connection picker already used; all three read one loader.
- **An API key can carry a permission its creator holds by implication**
  (#1963). `credential-proxy:call` implies `credential-proxy:call-own`, and
  `runs:read-all` implies `runs:read`, but minting and the request-time
  ceiling compared literal strings. A creator whose custom role named only
  the wider grant could not mint a key scoped to the narrower one, and such a
  key resolved to nothing. Both sides of the ceiling, and the creator's set
  at mint, are closed under these implications. The same applies to granting
  or previewing a custom space role naming the narrower grant. An effective
  permission set lists the implied permission next to the grant that implies
  it.
- **A subscription pairing's redeem is audited** (#1956).
  `oauth_model_provider.imported` and `oauth_model_provider.reconnected` were
  dropped: the redeem route carries no organization context. They are recorded
  with the pairing's organization, and its minter as actor.
- **A JSON object or array is no longer rendered as `[object Object]`**
  (#1898). An agent's `object` or `array` input reached the model as
  `[object Object]` in the prompt's `## User Input` section, and in a
  `{{placeholder}}`; it is rendered as JSON text, as are an OAuth
  `authorization_params` value (an OIDC `claims` object) and a `context_files`
  error. The MCP `invoke_operation` tool refuses a non-scalar `path_params` or
  `query` value with a tool error naming it, instead of sending
  `?filter=[object Object]`.
- **The agent editor saves an input or output schema as it loaded it**
  (#1898). Any edit rebuilt every property from a flat, string-typed form,
  dropping nested `properties` and `required`, `items`, `$defs`,
  `additionalProperties` and every keyword it did not manage, writing object
  defaults as `"[object Object]"` and numeric enums as strings. An edit now
  changes only the keyword it touches; a value the form cannot edit as text is
  shown read-only as JSON (the JSON tab edits it). The run form no longer
  crashes on a property that `$ref`s the root `$defs`.
- **A non-string credential value is sent as JSON text on every read**
  (#1903, #1897). A credential that `credentials.schema` types as a number,
  boolean, array or object (`port: 5432`) was dropped from the sidecar's
  delivery, the token refresh and the run-start re-bootstrap, so
  `{$credential.port}` rendered empty, while the first login received it
  JSON-encoded. Every reader now JSON-encodes it (`5432` → `"5432"`), and a
  `null` value is left out rather than sent as `"null"`. Stored values keep
  their type; no system integration declares a non-string credential.
- **The dashboard no longer loses the outcome of a subscription pairing**
  (#1961, #1960). A transient error (5xx, 408, 429, network) stopped the poll,
  leaving the modal on its spinner; a tab left hidden past the command's
  expiry dropped a redeem that had succeeded, with no toast and no refresh of
  the lists; and reopening the modal minted a second command. The poll keeps
  going through transient errors, ends only on the server's own answer, and a
  reopened modal shows the pairing in flight. Signing out empties the pending
  pairings, whose commands carry a bearer token.
- **A process-mode run leaves nothing in the host's temp directory** (#1962,
  #1948). With `RUN_ADAPTER=process`, the sidecar and the agent wrote
  extracted integration bundles, run CA material (the cert minter's staged CA
  key included) and Pi's spilled bash output under the platform's `TMPDIR`,
  and nothing removed them. Each workload now gets its own
  `appstrate-tmp-<hash>` directory under the platform's `TMPDIR` (0700 for the
  agent, 0711 for the sidecar), removed at run end and, after a platform crash,
  reclaimed at the next boot. Docker and Firecracker runs are unchanged.
- **A fire refused over the schedule's own connection choice disables the
  schedule** (#1954). It recorded a failed run and stayed armed, failing at
  every tick, on the verdicts the schedule write refuses
  (`must_choose_connection`, `override_connection_unavailable`,
  `override_outranked`, and `auth_serves_no_selected_tool` or
  `required_integration_unbound` decided by its own `connection_overrides`).
  A fire whose refusal carries any of them disables the schedule, removes its
  job and records one failed run naming those verdicts
  (`Schedule disabled: …`). `disabled_reason` is the new
  `connection_choice_invalid` (migration `0094`, no operator step). The
  schedule stays disabled until it is re-enabled, which goes through the
  schedule write rule, even when the cause is reverted elsewhere (the
  connection shared again, the pin removed, the extra connection deleted).
  The disable applies only to the row the fire read: a schedule written while
  its fire ran is left as written, with a failed run and no disable, and the
  next tick judges it; the invalid-actor disable follows the same rule. Every
  other refusal (not connected, needs reconnection, an inactive integration,
  a pin naming an unavailable connection) records a failed run and leaves the
  schedule armed, as before.
- **Removing the pin or org default that named a schedule's connection set
  disables the schedule** (#1933). It stayed armed: its next fire failed at
  every tick (`must_choose_connection`), bound the actor's one own connection
  (another account) or ran without the integration. The removal disables, in
  its transaction, every enabled schedule whose fired version uses the
  integration (declared, not inert) and whose set nothing names afterwards (no
  `connection_overrides` key, admin pin, pin of its actor or org default),
  however many connections its actor holds. `disabled_reason` is the new
  `connection_set_unnamed` (migration `0093`, no operator step); the audit
  entry lists `disabledScheduleIds` and the route answers the count (see
  Changed). A connection delete that empties a member pin disables the same
  schedules with `connection_deleted`, counted per `pins[]` item by
  `delete-impact` (`schedules_disabled_count`). Re-enabling goes through the
  schedule write rule. The dashboard says how many schedules each removal
  disables. Not re-judged: a schedule whose fired version does not resolve, a
  layer added above its set, a new version declaring an integration no layer
  names.
- **`integration.connection.scope_widened` is recorded once, by the write that
  moved the row.** A reconnect completing while a client promotion widened the
  same row recorded it twice. (#1925)
- **MCP: a `run_and_wait` refusal carries a code true of every argument it
  lists**, and `space_id: null` is a `missing_argument`. The
  `/oauth2/authorize` gate attempts no write when the space's resource row
  exists. (#1925)
- **An `Idempotency-Key` sent to the credential proxy reaches the upstream**
  (#1940).
  On `/api/credential-proxy/proxy` the header is the upstream's
  (Stripe's, for one): it is relayed with the caller's other headers,
  whatever the verb, where a mutating call carrying one was refused
  `400 idempotency_not_supported`. The platform de-duplicates nothing on it.

- **A session is refused for a user with no user row.** The session hook throws
  instead of creating a session without a realm.
- **The Pi resource loader guard throws when Pi no longer exposes
  `packageManager.resolve` or `resolveExtensionSources`.** Without the host-isolation
  shim Pi would scan the host's skill and extension directories.

- **The connect form lists credential fields in the schema's `required`
  order, required fields first** (#1904). jsonb storage reorders a schema's
  `properties` keys, so the form followed that order, not the author's. This
  puts Twilio's Account SID before its Auth Token, and reorders the
  `@appstrate/zendesk` and `@appstrate/activecampaign` forms.

- **The OAuth consent and device-activation pages introduce the scope list
  with "Accès demandé :"** instead of "Cette space aura accès à :", a leftover
  of the application → space rename (#1825).

- **Runner egress tunnels relay a half-close, and the http relay cancels an
  abandoned upstream request** (#1878). On the egress CONNECT listener, the
  transparent plane and the agent's forward proxy, a client's FIN reaches the
  upstream as a FIN, so a reply sent after it now arrives instead of being cut;
  a half-open tunnel stays bounded by the idle timeout, and a FIN before the
  tunnel's first bytes closes it at once. A client that leaves before the whole
  answer cancels the upstream request instead of letting it run to the upstream
  timeout. Pipelined `http://` requests are vetted one by one and answered in
  order, and one pipelined behind a refusal is dropped, never relayed.

- **A proxy-aware local runner reaches `http://` targets through its egress
  listener** (#1819). The listener of a runner with nothing to inject
  answered 405 to the absolute-form `http://` request such a client sends to
  `HTTP_PROXY`. It now vets each one like a `CONNECT` and forwards it with
  the URL authority as `Host` and hop-by-hop headers stripped both ways, on
  upstream connections no other runner shares; an upstream `101` answers
  `502`. Origin-form and `https://` absolute-form requests answer 405; the
  listener that injects credentials still refuses plain HTTP. The listener
  now parses the `CONNECT` head with Bun's HTTP parser: an HTTP/1.1
  `CONNECT` must carry `Host` (the SSH `ProxyCommand` does).
- **Sidecar tunnels and proxies close cleanly** (#1819). On every tunnel
  (runner egress `CONNECT`, transparent plane, the agent's forward proxy) a
  clean close flushes what is queued for the other side first, a client
  gone during the dial takes the upstream down, and the idle timeout closes
  both sides. On the runner egress listener and the forward proxy, a
  `CONNECT` port outside 1–65535 answers `400` instead of crashing the
  sidecar, and a relayed `http://` request whose upstream times out answers
  `502` instead of leaving the client waiting. A header value the sidecar's
  HTTP client refuses (a `0x7f` byte) answers `502` and can no longer crash
  the sidecar through the forward proxy. The forward proxy also strips
  response hop-by-hop headers.
- **A login connection that reports no identity is no longer just
  `Connexion N`** (#1818, #1869): a `connect.login` or `connect.tool` connection is
  named, as a pasted credential already is, after its one non-secret required
  credential field, masked (`al****.com`).
- **A new organization's starter agent runs from the CLI, the chat and the
  Claude Code plugin on its first try** (#1789). It was created as a draft
  only, so `appstrate run @<scope>/hello-world`, which runs the latest
  published version, answered `404 no_published_version`. Its version 1.0.0
  is now published when the organization is created. An organization created
  before this release publishes it from the agent's page (**Create version**).
- **A run or a chat turn no longer picks up resources from the machine it
  runs on** (#1820). With `RUN_ADAPTER=process`, and in `appstrate run`, a
  run's prompt carried the skills of the host user's `~/.agents/skills`, of
  the Pi agent directory and of `.agents/skills` in the workspace's parent
  directories, the `AGENTS.md` / `CLAUDE.md` of the agent directory and of
  those parent directories, and the `APPEND_SYSTEM.md` of the agent directory
  or of the workspace's `.pi/`. A chat turn appended an `APPEND_SYSTEM.md`
  found in `/tmp/.pi/` or `/tmp/pi-chat/`. A run now sees only the skills its
  bundle provides, the platform's prompt and its own tools; a chat turn, only
  its prompt and tools.
- **`@appstrate/ssh-mcp` 1.0.2 no longer opens an SSH connection per tool
  call** (#1802). The ssh and sftp calls of a run are channels on one SSH
  ControlMaster, kept up to 5 minutes after the last call and closed when the
  server ends: calls less than 5 minutes apart authenticate once, so a target
  behind `ufw limit 22/tcp`, fail2ban or a tight `MaxStartups` no longer bans
  the runner's egress IP after a handful of calls.
- **`ssh_exec` stops a command that outlives `timeout_seconds` on the target**
  (#1799): its process group (the command alone under a wrapping forced
  command) gets SIGTERM, then SIGKILL 5 s later, and the
  result carries `remote_pid` and `remote_process` (`terminated`,
  `already_exited`, `still_running` or `unknown`). The command used to run on
  after the call returned.
- **`ssh_read`, `ssh_write_file` and `ssh_edit_file` accept `~` and `~/…`**
  (#1798), from the account's home directory; `~user` is refused.
- **A login input is encoded for the place it takes** (#1818, #1864), in a declarative
  `connect.login` and in a `connect.tool` login tool's requests: a password with
  `&` or `=` no longer breaks a form login, and no value adds a parameter,
  member or header line. A declarative login now validates the submitted
  credentials against `credentials.schema` and types them by it. Rules and
  refusals: `docs/guides/writing-an-integration-with-connect.md`.
- **A refused declarative login answers `400 invalid_request`**, not `500`, on
  `connect/fields` and the hosted form (#1818, #1864), as a refused `connect.tool`
  login does; an unreachable or failing service is `502`, a slow one `504`.
  Importing a form login without `success_criteria` warns.
- **The guide's `connect.tool` examples send the session cookie as a `Cookie`
  header** (#1818, #1864): `delivery.http.in: "cookie"` is refused at import.
- **Saving an agent in the editor no longer drops the
  `integrations_configuration` keys it does not edit**, such as `_meta` or a
  setting it does not model (AFPS §4.4) (#1830, #1855): the editor passes each
  integration's configuration through whole, and `writeManifestIntegrations`
  merges onto the stored configuration.
- **Screen readers announce the connection picker's "No connection" option as
  a radio item**, checked or not (#1855).
- **The agent's system prompt carries one `## Integration` section per
  integration** instead of one per bound connection (#1830).
- **MCP `run_and_wait` no longer times out client-side on long runs**
  (#1844). The endpoint answered every POST as one JSON body, so a call sent
  no byte until the run ended and clients and proxies cut it after 60-100 s.
  A request carrying `params._meta.progressToken` is now answered over SSE:
  headers at once, `notifications/progress` every 15 s while the run is
  waited on, then the result. Other requests keep the JSON response. The
  sidecar relays progress the same way, and agents' calls to it now ask for
  it.

- **`appstrate api` no longer cuts a response piped into a slower reader**
  (#1824, #1858). Piped into `jq` or a script's `capture_output`, the body
  stopped at the pipe capacity (64 KiB on macOS) because the CLI exited with
  bytes still queued; `-o <file>` was unaffected. The CLI no longer calls
  `process.exit` at the end of a command: it sets the exit code and lets the
  process end on its own, so stdout and stderr are drained first — for every
  command and exit code, including clack's error banners and the
  `appstrate code sync` failure report. A reader that stops reading now makes
  the CLI wait, as curl does, instead of losing the tail.

- **The model settings and the chat model picker name `off` from the
  server's `reasoning.off`** (#1774). They used to guess it from the API shape
  and the Pi dialect, and called `off` an explicit disable on models where Pi
  sends no reasoning parameter (e.g. `opencode-go/kimi-k2.7-code`,
  `mistral/magistral-medium-latest`).

- **`client_secret_basic` form-urlencodes the client id and secret before
  base64** (#1854, RFC 6749 §2.3.1): a space becomes `+` and `!'()~` are
  percent-encoded, the same encoding `client_secret_post` uses. This changes
  the bytes sent for a secret containing `~ ! ' ( )` or a space: an IdP that
  does not form-decode Basic credentials (non-compliant) now rejects such a
  secret.

- **A rejected credential on a connection already flagged for reconnection
  ends the run's credential refresh with `410`** (#1847), the run marked
  degraded, instead of `502` in a loop, and no longer spends (on rotating
  identity providers, burns) the stored refresh token. A proactive refresh of
  such a connection keeps serving the stored token.
- **A transient refresh failure that pushes the failure streak past
  `INTEGRATION_REFRESH_MAX_FAILURES`** (token expired past the grace window)
  now answers `410` at once instead of one more `502` (#1847).
- **The platform credential proxy (`/api/credential-proxy/proxy`) no longer
  refreshes, or counts a rejection against, a credential replaced during the
  call** (#1847): a refresh by a peer, a reconnect or an API-key rotation. It
  replays the call once with the connection's current credential.
- **The model refresh worker no longer logs a missing refresh token as a
  failure** (#1853).
- **`invalid_client` / `unauthorized_client` on a token refresh no longer
  counts toward the failure streak** (#1853), so a broken client registration
  no longer ends with the connection flagged for reconnection: it answers
  `502` with cause `oauth_client_rejected`, and for an integration the
  connect popup names it.
- **`appstrate run` no longer stays open after a failure while the platform
  is unreachable** (#1858): unanswered report requests are cancelled.
- **`appstrate run` prints and keeps launch warnings whose code or source it
  does not know yet** (#1848).

### Security

- **`Idempotency-Key` is scoped to the caller** (#1963). A stored response
  was keyed by organization, space, key, method, URL and body only, so
  another member of the same space (or another API key) replaying the same
  key and body was served the first caller's response: on
  `POST /api/runs/remote` that included the one-time sink `secret` (letting
  them post events to and finalize someone else's run), and on agent
  launches the first caller's run. The cache namespace includes the
  authenticated principal (auth method, API key id or OAuth client id,
  member or end-user): a key reused by another principal (another member,
  another API key, another OAuth client acting for the same user) is a new
  request, as at Stripe. A retry by the same caller still replays the
  identical response. Responses cached before the upgrade are not replayed
  after it.

- **An unset or empty `TRUSTED_ORIGINS` trusts no extra origin** (#1963). The
  schema default was `http://localhost:3000,http://localhost:5173`, and the
  self-hosting composes pass `${TRUSTED_ORIGINS:-}` (empty, which counts as
  unset), so every install that never set it trusted those localhost origins
  in its three uses: CORS with credentials, Better Auth's trusted origins and
  the SPA's post-login `?redirect=` allowlist. Each takes the app's own origin
  (`APP_URL`) without an entry: same-origin calls need no CORS grant, Better
  Auth always trusts its `baseURL`, and the allowlist the SPA reads holds
  `APP_URL` ahead of `TRUSTED_ORIGINS`. An install that relied on the
  implicit localhost origins (for example, a Vite dev server on `:5173`)
  sets `TRUSTED_ORIGINS` explicitly (see Operators). `appstrate install` no
  longer writes `TRUSTED_ORIGINS=<APP_URL>` into a new `.env`, which was
  redundant; `appstrate doctor` reports a compose line
  `- TRUSTED_ORIGINS=${TRUSTED_ORIGINS:-}` as a duplicated default, and
  `appstrate install --upgrade-compose` rewrites it to a bare passthrough.
  `POST /api/auth/sign-out` declares its `403` (`INVALID_ORIGIN`) in the
  OpenAPI.

- **Connecting reads the integration's published version, not its draft**
  (#1947). Every connect flow (OAuth kickoff and callback, the hosted form,
  the fields and login flows) took the `auth` declaration from the draft, so
  an edit nobody had published changed where an authorization code, a PKCE
  verifier and the OAuth client secret were sent. The connect flows, the
  auths `GET /api/integrations/{id}` lists as connectable and the
  registration of OAuth clients now read the `latest` published version, as
  the credential proxy does; the draft serves only while the integration has
  no published version. An auth the draft adds is listed and connectable
  once a version declaring it is published.

- **BREAKING (API): a schedule running as an end user takes the authority to
  borrow one** (#1947). `schedules:write` alone let a member (the `builder`
  preset, a custom role) name any end user of the space as `actor`, and each
  fire then ran with that end user's own connections. Naming an end user
  other than the caller, and any `PATCH` or `DELETE` of a schedule whose
  stored actor is an end user, now answers `403 forbidden` (`param: actor` on
  the naming) unless the caller is an API key, which already borrows an end
  user with `Appstrate-User`, or holds `api-keys:create` in the space and
  could mint one. The `builder` preset holds no `api-keys:*`. The rule for
  another member is unchanged (org owner or admin only). Existing schedules
  keep firing; a builder who created one for an end user no longer edits or
  deletes it. The dashboard's actor picker lists end users to holders of
  `api-keys:create` only.

- **BREAKING: an `api_call` encodes each `{{field}}` for the place it takes**
  (#1915), on the three paths (platform credential proxy, sidecar, CLI), through
  one request preparation shared with `connect.login`. A credential value was
  inserted raw: one holding `&`, `#`, `/`, `?`, `"` or a line break added a
  query parameter, a path segment, a JSON member or a header line to the call.
  - Target: a `{{field}}` that starts it is a base URL, inserted as is
    (`{{site_url}}/wp-json/…`); every other one is percent-encoded as one
    component. A path segment its placeholders render empty, `.` or `..` is
    refused (an unset optional field in `/x/{{field}}` included). A field holding several path segments, a whole query string or a
    `host:port` no longer spreads over the URL: write the `/`, `?`, `&` and
    `:` in the target.
  - Text body (`substituteBody`): by the call's `Content-Type`.
    JSON (`+json` and `application/x-ndjson` included) escapes a value inside
    a string literal and renders a bare `{{field}}` as a JSON string; form
    bodies get a form component; XML gets entities; `text/plain` takes the
    value as is. A multipart value holding a line break or the boundary
    delimiter is refused. In a multipart part header a placeholder must sit
    inside a quoted string (`filename="{{field}}"`), where a value holding
    `"` or `\` is refused; outside one (`name={{field}}`) the call is
    refused whatever the value. Under any other `Content-Type`, under none,
    or under one that holds a placeholder, a body holding a placeholder is
    refused as `invalid_request` (400 on `/api/credential-proxy/proxy`):
    declare the media type. A body with no placeholder is sent untouched.
  - Headers: the value as is; a line break, another control character or a
    character above U+00FF is refused, and in a `Cookie` header any character
    outside RFC 6265 `cookie-octet` is refused too, never encoded. Headers
    holding one name twice in different case are an `invalid_request`.
  - A refused value is a `credential_unusable` (502 on
    `/api/credential-proxy/proxy`) naming the placeholder (`{{field}}`), never
    its value; nothing is sent. The three paths word it the same way. The
    sidecar now codes the calls its preparation refuses
    (`[api_call status=0 code=…]`: `unresolved_placeholder`,
    `invalid_header`, `invalid_body`), which carried no code. The CLI resolver answers `credential_unusable`
    too for a line break a credential puts in a header
    (`RESOLVER_HEADER_INVALID` stays the agent's own header value). The
    rendered URL is what `authorized_uris` and the egress checks judge.
  - The CLI resolver (`appstrate run --integrations=local`) substitutes a
    string body only under `substituteBody: true`, as the two other paths do;
    it substituted every string body.
  - On a 401, the platform proxy renders the caller's headers and text body
    again from the refreshed credentials before the replay, as the sidecar
    does; a refreshed set that no longer fits them is not replayed, and
    both log it.
  - The same rules reach `connect.login` and the requests of a `connect.tool`
    login tool: the empty, `.` or `..` path segment, the multipart rules, and
    the media type. **BREAKING for manifest authors:** a `connect.login`
    request `body` holding a `{{name}}` needs a `content_type` (or
    `Content-Type` header) among the above. A manifest without one is
    refused when it is written (create, save, publish, import; a dependency
    imported in a bundle gets a warning), and an already published one fails
    at connect start as `invalid_config`: declare the media type and
    republish. A `Content-Type` holding a `{{name}}` beside such a body,
    and a header name written twice in different case, are refused the same
    way. The sidecar answers such a request of a login tool 400.
  - `@appstrate/connect` and `@appstrate/connect/proxy-primitives` no longer
    export `substituteVars`: import it from
    `@appstrate/afps-runtime/resolvers`.

- **A self-registered OAuth client no longer names the platform's pages and
  emails** (#1825). An `instance`-level client took its own `name` as the
  brand of the login, consent and account pages and as the sender name of the
  account emails; a client registered through DCR or CIMD chooses that name
  itself, so it could present the platform as whatever it claimed to be. Only
  an operator-declared client (`OIDC_INSTANCE_CLIENTS`) names the brand now; a
  self-registered one gets the platform's.

- **A run never loads Pi extensions from its agent directory** (#1820). In
  process mode that directory is `/tmp/pi-agent`, under the world-writable
  `/tmp`, and Pi loaded the extensions it found there whenever the run had
  extension factories of its own, as a platform run does. Any local user
  could drop `/tmp/pi-agent/extensions/x.ts` and have it executed inside every
  run, with the run's environment and workspace.
- **The sidecar relays an integration MCP server's progress notifications only
  when the value increases** (#1857), as the MCP spec requires, and at most
  once per second per call: an untrusted upstream can no longer flood the
  agent or keep a call open with repeated values. With progress,
  `APPSTRATE_MCP_TOOL_TIMEOUT_MS` is an idle timeout; the run deadline bounds
  the call's total duration.
- **An `insufficient_scopes` item no longer carries a `connect_url`** (#1871).
  The link upgraded the existing connection in place, which widens every agent
  that uses it. MCP clients are pointed at a new connection with the item's
  `required_scopes`, which the retry names in `connection_overrides` or a
  pin: a retry naming none answers `must_choose_connection` when the item's
  `source` is `fallback_auto` (#1929). The OpenAPI descriptions of the connect
  kickoffs, `connection_id`, pins and space defaults state the same rule, and
  an `integration.connection.reconnected` audit event that changed a
  connection's granted scopes carries them before and after
  (`scopesGranted`).
- **A reconnect no longer adds the current agent's scopes** (#1871): a
  `needs_reconnection` item carries no `required_scopes`, and its link
  re-consents what the connection holds plus the auth's `default_scopes`. It
  used to request the current agent's scopes, which then reached every agent
  bound to the connection.

- **Only a platform-realm account joins an organization or reads it over a
  cookie** (#1949). An `end_user:<space>` account holding an address could
  accept an invitation sent to that address, be auto-joined by an org-level
  OAuth client, open the realtime streams' cookie branch once a member, and
  reach the OAuth client administration, which the realm guard exempted with
  every `/api/oauth/` path. The membership door (`provisionMember`) answers
  `403 not_a_platform_account`, the stream branch `401`, and the guard `403` on
  `/api/oauth/clients*` and `/api/oauth/scopes`; the hosted OIDC pages are
  public paths and unchanged. A social sign-in callback neither signs in nor
  links an identity to an account outside its transaction's realm.

- **An agent's tool call cannot name a login input's placeholder** (#1949).
  While a `connect.tool` login runs, the runner's proxy substitutes `{{key}}`
  with the login secret in every request the runner sends to the auth's
  authorized URIs, a parallel tool call's included. The sidecar refuses a call
  whose arguments name a `{{key}}` of the connection's login inputs, at any
  time in the run. On such a connection an argument that legitimately
  contains that text (a mail-merge `{{email}}`) is refused too.

- **Under `RUN_ADAPTER=firecracker`, a `delivery.files` credential belongs to
  its runner** (#1949). The sidecar wrote it on its own uid with the
  manifest's mode: `0600` locked the runner out (the SSH integration did not
  start), `0644` opened it to the agent sharing the guest. The file is written
  owner-only and the guest's exec wrapper gives it to the runner's uid
  (`--own`). The fix is in the guest rootfs: it ships with this release's
  Firecracker artifacts.

- **Hardening** (#1949).
  - **BREAKING (OIDC): `GET /api/oauth/logout` redirects only to a
    `postLogoutRedirectUris` entry of an enabled client.** A `redirect_uris`
    entry is no longer accepted as a fallback, and a client that registered
    itself (DCR, CIMD) is never redirected to. Before the deploy, list the
    clients whose logout relied on the fallback
    (`SELECT client_id, name FROM oauth_clients WHERE post_logout_redirect_uris IS NULL OR post_logout_redirect_uris = '{}'`,
    column names as in `packages/db/src/schema/oidc.ts`) and register their
    post-logout URI; until then their logout lands on `/`.
  - The magic-link confirmation page names no account: it knew the address
    only from the link's query string.
  - A remote MCP credential that is not an HTTP header value is refused
    without quoting it in the boot report.
  - An integration manifest is refused on write when an `authorized_uris`
    entry of an auth that injects a credential is plain `http://`, unless its
    host is listed in `EGRESS_ALLOW_INTERNAL_HOSTS`. Published versions still
    load.
  - The transparent egress plane refuses a plain-HTTP request naming two
    hosts (a repeated `Host`, an absolute-form target for another one).

## [1.0.0-beta.66] - 2026-10-08

### Operators

- **The boot refuses while the database holds a ciphertext under a kid absent
  from `CONNECTION_ENCRYPTION_KEY_ID` / `CONNECTION_ENCRYPTION_KEYS`** (#1768),
  naming each kid and column; a configured kid none of whose sampled
  ciphertexts opens is only logged as a warning. Before the deploy, with the
  production env loaded:
  1. run `bun scripts/rekey-encrypted-columns.ts` (without `--apply`; it writes
     nothing): no line may read `UNKNOWN`, and every configured kid's line must
     read `sample opens`. `SAMPLE DOES NOT OPEN` means a key replaced under the
     same id, or a group whose sampled rows are corrupted. Fix
     `CONNECTION_ENCRYPTION_KEYS` (or the rows) first;
  2. this query must return 0 — the inventory counts only open sinks with an
     expiry:
     `SELECT count(*) FROM runs WHERE sink_secret_encrypted IS NOT NULL AND sink_expires_at IS NULL AND sink_closed_at IS NULL`.
- **`BETTER_AUTH_SECRETS` takes Better Auth's `<version>:<secret>[,…]` format;
  a JSON value refuses boot, and `BETTER_AUTH_ACTIVE_KID` is no longer read**
  (#1769). After a non-default active kid, set `BETTER_AUTH_SECRET` to the
  secret that was active. Rotation procedure: `docs/ENV.md`.
- **Before the deploy, run the pre-flight in the header of
  `scripts/migration/0036-unshare-end-user-connections.sql`** (#1775). The
  database must be at `0078` (beta.65 deployed); on an older one, deploy
  beta.65 first. With its first three counts at 0 there is nothing to do.
  Otherwise stop the app
  container (`docker stop`), `pg_dump`, run
  `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0036-unshare-end-user-connections.sql`,
  deploy: it removes end users' connections from admin pins and org defaults,
  unshares them and lists them. Migration `0080` refuses the boot, naming the
  script, while an end user's connection is shared or named by an admin pin
  or an org default. The pre-flight also counts admin pins and org defaults
  naming an id left dangling by earlier deletions; they are not rewritten and
  fail with `pinned_connection_unavailable` until an admin edits them.
- **Before the deploy, run
  `scripts/migration/0037-verify-authorized-uri-host-bounds.ts`** with the
  env loaded (it decrypts Shopify connections; it writes nothing) (#1656). It
  lists the org integration drafts and published versions whose
  `authorized_uris` the release no longer accepts (below), on any auth; the
  `@appstrate/shopify` connections whose `shop_domain` is not a
  `<store>.myshopify.com` host, by id, never a value, and exits 1 while one
  remains. What each line means and how to fix it:
  `scripts/migration/README.md`.
- **Migration `0083` refuses the boot while a connection label is empty,
  starts or ends with whitespace, holds a control, invisible or bidirectional
  character, or exceeds 80 UTF-16 units** (#1786) — the rule the API already
  enforces, now a database CHECK. Only a database that applied `0077` without
  running `0032` can hold one; production is expected at 0. Count them first
  with the read-only pre-flight in the header of
  `scripts/migration/0038-normalize-connection-labels.sql`; at 0 there is
  nothing to do. Otherwise stop the app container (`docker stop`), `pg_dump`,
  run
  `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0038-normalize-connection-labels.sql`,
  deploy: it normalizes those labels, renames the duplicates it creates, turns
  a label left empty into `Connexion N`, and lists every label it rewrites,
  for their owners.
- **Before the deploy, run `scripts/migration/0035-verify-manifest-expressions.ts`
  again** (#1773). It writes nothing and now also lists the `connect.login`
  success criteria and selectors this release refuses (below); it exits 1
  while one remains. How to fix one: `scripts/migration/README.md`.

### Changed

- **A credential encrypted under a key id missing from the keyring answers
  `503 encryption_key_unavailable`, logging the missing kid, and is no longer
  treated as dead or absent** (#1768, #1814). Before: a `410` and a permanent
  reconnect prompt on the sidecar path, `404 credential_not_found` on the
  credential proxy, an integration dropped or a proxy skipped at run start, a
  `403` asking to re-register an OAuth client, and "not configured" for OIDC
  per-space SMTP and social sign-ins (social falling back to the instance
  credentials). Listings show such a row as it is. Only an unreadable blob
  (corrupted, failed integrity check) stays terminal.
- **Changing or resetting a password ends the account's other sessions and
  sign-in tokens.** A change ends the account's other sessions and invalidates
  its stored password-reset links, magic links, in-progress social-account links
  and unredeemed model-provider pairing tokens; with the OIDC module, also its
  OAuth refresh and access tokens (`offline_access` included), CLI sessions
  (`revoked_reason: password_changed`) and device codes. The session that made
  the change stays signed in; a reset (`/api/auth/reset-password` or the hosted
  `/api/oauth/reset-password` page) ends every session. If revoking fails once
  the password is written, the request answers
  `500 credential_change_revocation_failed`. What is deliberately not ended
  (API keys, linked accounts, …) is listed in `SECURITY.md`.
- **BREAKING (manifest authors): an `authorized_uris` wildcard is bounded
  only under a literal registrable domain, judged with the Public Suffix
  List** (ICANN and private sections) (#1656). On an auth whose credential
  the proxy injects, a wildcard right under a public suffix is refused when
  the manifest is written: `https://*.co.uk/**`, `https://*.github.io/**`,
  and the likeliest cases in organization integrations,
  `https://*.googleapis.com/**`, `https://*.supabase.co/**`,
  `https://*.workers.dev/**`, `https://*.vercel.app/**`. List the hosts
  literally instead (`https://sheets.googleapis.com/**`), or render a
  per-connection host (`https://{$credential.host}/**`). At run time a call
  carrying a credential under such an entry is refused (sidecar, CLI
  resolver, platform proxy, MITM listener), as under `https://*.com/**`
  already, and the target is judged too: a host `*` spans dots, so a
  credential goes to a host a wildcard matched only when that host's own
  registrable domain lies inside the literal part of the entry.
  `https://*.amazonaws.com/**` still passes, but it no longer carries a
  credential to any host of a whole region whose suffix the list names
  (every `*.us-east-1.amazonaws.com`: `dynamodb.us-east-1…`, `ec2.us-east-1…`,
  `sqs.us-east-1…`) nor to any S3 host (`s3.amazonaws.com`,
  `bucket.s3.eu-west-1.amazonaws.com`); `sts.amazonaws.com` and
  `iam.amazonaws.com` still receive it. Such a call is refused as
  `credential_exfiltration_refused`, with a message naming the host to list, and
  such a redirect hop is followed without the credential. The list bounds
  only the suffixes their operators declare there: the same wildcard still
  reaches customer-named endpoints AWS has not listed
  (`search-<domain>.eu-west-1.es.amazonaws.com`), so list hosts literally
  where that matters. `https://*.zendesk.com/**` and `https://*.example.co.uk/**` still pass, and
  so does a literal host or a host rendered from the connection. A stored
  manifest that passed keeps loading but is refused on its next write; no
  stored version is grandfathered. The cookie jar is unchanged.
- **BREAKING (manifest authors): a `connect.login` the login engine cannot
  evaluate is refused** (#1773), when the manifest is written and, for a stored
  one, when a connection starts (`invalid_config`, before the login request is
  sent). The accepted forms are the AFPS §7.7 evaluation profile, stated in
  `docs/guides/writing-an-integration-with-connect.md`. Refused: a `simple`
  criterion other than one `<expr> == <operand>` comparison; `xpath`; an output
  carrying both `from` and Selector fields (`context`, `selector`, `type`); a
  regex that does not compile (`(?i)…`) or does not capture the extracted
  `group`; a JSON pointer that is not RFC 6901 (in a body expression, a
  jsonpointer selector or a jwt `path`); an output named `__proto__`; a jsonpath
  outside the supported subset, now checked at connect start too. Most such manifests never connected: a compound or grouped
  condition or an uncompilable regex criterion always failed as `bad_status`
  ("unexpected status 200"), and the other forms failed only after the user's
  login inputs had been sent. These forms worked and are refused too:
  - a number literal that is not a JSON number (`+200`, `200.`, `0x10`, `01`);
  - an unquoted string literal (`$response.body#/status == ok`): quote it
    (`'ok'`);
  - a comparison of two literals (`1 == 1`);
  - a JSON pointer key or header name holding an operator character or a quote
    (`$response.body#/a=b == 1`): check such a key with a `regex` criterion;
  - an extractor carrying Selector fields: drop them;
  - a JSON pointer with a `~` not followed by `0` or `1`
    (`$response.body#/a~x`, in a criterion, an output, a jsonpointer selector
    or a jwt `path`), which used to be read literally: write `~0` for `~`.

  In a bundle, the root is refused; a dependency integration the import
  inserts imports with a warning naming each such form (a dependency version
  already present is reused without one). A dependency whose jsonpath is
  outside the subset, which the manifest schema refused before, now imports
  the same way, with a warning.

- **A `simple` success criterion compares as Arazzo does** (#1815, #1773).
  Strings ignore case: `$response.body#/status == 'ok'` now passes on `"OK"`.
  A number equals a string only when the string is the same JSON number, so
  `' 200'` and `''` no longer equal `200` and `0`. An absent value (a missing
  header or body key) equals nothing, not even another absent value.
- **JSON pointers are read per RFC 6901** (#1773), in criteria, outputs,
  jsonpointer selectors and jwt `path`s: an array takes only a canonical index
  and an object only its own members. `#/items/01` and `#/items/length` now
  yield nothing (an output fails `extract_failed`) where they read index 1 and
  the array length; an object key `"01"` is read as such.
- **`@appstrate/shopify` 1.0.3 allows only the connection's own store**:
  `authorized_uris` is `https://{$credential.shop_domain}/**` instead of
  `https://*.myshopify.com/**`, and `shop_domain` must be
  `<store>.myshopify.com` (no scheme) when a connection is created or
  updated. A connection holding anything else no longer reaches its store
  until its owner fixes the field (`0037` lists them). (#1656)
- **`@appstrate/github` 1.0.6 names its `githubusercontent.com` hosts**:
  `raw`, `gist`, `objects`, `media` (Git LFS files), `release-assets` and
  `pipelines.actions` instead of `https://*.githubusercontent.com/**`. A call
  or redirect hop to another `githubusercontent.com` host (`avatars`, user
  attachments, `results-receiver.actions`) is refused. Actions
  logs and artifacts that GitHub serves from Azure blob storage
  (`*.blob.core.windows.net` signed URLs) stay out of reach, as before:
  that redirect hop was never in the list. (#1656)
- **A run binds up to 20 connections per integration** (was 10). The cap
  holds on every connection set: admin and member pins, space defaults, launch
  and schedule overrides. Migration `0079` widens the two `connection_ids`
  CHECKs; the sidecar's `connection` argument description grows to match.

- **BREAKING (API): `POST /api/runs/remote` no longer answers
  `409 agent_not_ready`** (#1783). A connection cascade that changed between
  the readiness check and the run's creation answers
  `409 missing_integration_connection` with its `errors[]`, like the readiness
  check. A cascade binding several connections to one integration answers the
  same 409 with one `remote_binds_one_connection` item per integration
  (`field: integrations.<id>`). A client matching on the `agent_not_ready`
  code breaks; no known consumer reads it (the CLI prints the status and body).
- **BREAKING (API): an end user's connection cannot be shared** (#1775):
  `shared_with_org: true` on one answers
  `409 end_user_connection_not_shareable`. Deleting an end user can no longer
  leave an admin pin or an org default naming a deleted connection. On
  existing data, `0036` unshares the end users' connections already shared and
  removes them from admin pins and org defaults, which shrink or disappear; a
  member pin, a schedule or a run override of another actor naming one fails
  (`pinned_connection_unavailable` / `override_connection_unavailable`) until
  a new pick.
- **A schedule naming another member's connection that is deleted or stops
  being shared is disabled instead of failing at every fire** (#1767). In the
  same transaction as the delete or the unshare (by the owner or an
  `integrations:configure` holder, or when the owner loses access to the
  space), every enabled schedule of another actor whose `connection_overrides`
  name the connection gets `enabled: false` and a `disabled_reason`,
  `connection_deleted` or the new `connection_unshared`; its overrides are
  kept, and while the connection stays unreachable, re-enabling it requires a
  new choice. Neither act is refused because of these schedules, and the owner's
  own schedules and other members' pins behave as before. A schedule already
  broken this way before the upgrade stays as it is.
  `GET /api/me/connections/{id}/delete-impact` gains the required
  `other_schedules_disabled_count`, which the delete dialog shows without
  names. Not a breaking API change: one enum value and one response field are
  added.
- **One vocabulary of `api_call` failure codes on the platform proxy, the
  sidecar and the CLI** (#1761). An agent sees a refused or failed call as
  `[api_call status=0 code=<code>]` with
  `_meta["dev.appstrate/api-call-error"]`, whichever path served it.
  `appstrate run --integrations=local` reports the same codes; its retired
  codes are listed in `packages/afps-runtime/CHANGELOG.md`.
- **Remote MCP OAuth checks the protected-resource metadata and the
  authorization response more strictly.** The RFC 9728 document's `resource`
  must now be identical (modulo trailing `/`) to the identifier its location
  was derived from — the MCP URL for a `WWW-Authenticate` challenge or the
  path-inserted location, its origin for the root location — instead of
  merely sharing its origin; a document that does not match is skipped for the
  next location. For every integration OAuth flow, an `iss` authorization
  response parameter (RFC 9207) must equal the `issuer` of the validated
  metadata of the server the request was sent to, and a response without one
  is refused when that server advertises
  `authorization_response_iss_parameter_supported`.

### Added

- **Connection variables (AFPS §7.12)**: an integration may declare
  `variables.schema` and use `{$variable.<name>}` in `source.remote.url`, an
  oauth2 `issuer`, `authorized_uris` and delivery templates, so one package serves every self-hosted instance. The user enters
  the values when connecting (`variables` on `POST …/connect/fields`,
  `…/connect/oauth2` and the hosted portal's `/connect/submit`); they are
  stored in plaintext with the connection (`variables` on the connection DTO)
  and change only through a reconnect. A URL rendered from them is
  egress-checked per connection. When the authorization server is chosen per
  connection, the platform registers one public client per server, integration
  and space by
  Dynamic Client Registration (new `integration_oauth_clients.issuer`) and
  sends each server's responses to a redirect URI of its own
  (`GET /api/integrations/callback/{tag}`). Migration `0082` adds the two
  columns; existing rows keep `NULL`. Authoring guide:
  `docs/guides/writing-an-integration-with-connect.md` → "Connection
  variables".
- **System integrations `@appstrate/gitlab-mcp`, `@appstrate/twenty-mcp` and
  `@appstrate/coolify-mcp`**, backed by each product's own MCP server:
  GitLab.com or any self-managed instance over OAuth (dynamic client
  registration, scope `mcp`); Twenty Cloud or a self-hosted server over OAuth
  or an API key; a Coolify instance over a team API token, after an
  administrator enables its MCP server.

### Fixed

- **The CLI no longer loses its login when two `appstrate` processes refresh
  the token at once** (#1806). Refresh now runs under one cross-process
  `credentials.lock` beside `credentials.json`, re-reads the token pair under
  the lock, and login writes the pair and the profile in one hold of it; a
  background `appstrate code sync` racing another command no longer redeems
  the same single-use refresh token and gets the session revoked as reuse.
- **A Claude Code session says when `appstrate code sync` failed at its
  start** (#1805), instead of silently keeping the cached plugin.
- **`get.appstrate.dev` no longer passes its release tag to
  `appstrate install`** (#1788). `bootstrap.sh` read `APPSTRATE_VERSION` as a
  tag (`v1.0.0-beta.65` or `latest`) and exported it to the installer, which
  read it as an image tag that GHCR does not publish.

- **A `400 validation_failed` response reports a missing body field with
  `errors[].code: "required"`** (#1790), as documented, instead of
  `invalid_type`, `invalid_value` or `invalid_union`. The dashboard now shows
  its "field is required" message for it. A missing coerced numeric field,
  such as `size` on `POST /api/uploads`, still reports `invalid_type`.
- **A cookie is no longer sent once its `Max-Age` or `Expires` has passed**
  (#1778). The sidecar and the platform credential proxy kept sending a
  cookie set with a positive `Max-Age` or a future `Expires` after it
  expired, so a short-lived cookie could keep masking the connection's
  credential; it is now dropped and the call falls back to the credential.
  On deploy, in-flight platform proxy sessions lose their upstream cookies
  once.
- **A JWT can still be signed after an auth-secret rotation** (#1769): CLI
  token issuance and OIDC tokens no longer fail once the secret changes.
- **A session stays alive while it is used** instead of expiring 7 days after
  sign-in.
- **Auth e-mails follow the account's language, and a send failure is
  logged** (#1764). Sign-in links, verification, password reset and change,
  address change and sign-up on an existing account are written in the
  account's profile language, French when there is no account yet (a
  magic-link sign-up). A mail the transport refuses now logs a warning,
  `auth: auth e-mail not sent`, naming the template; so does a sign-in link
  the OIDC binding refuses, or a template that fails to render. The flow
  still answers as before.

## [1.0.0-beta.65] - 2026-10-07

### Operators

- **An account named by `AUTH_BOOTSTRAP_OWNER_EMAIL` or
  `AUTH_PLATFORM_ADMIN_EMAILS` that does not exist yet is no longer created
  by the sign-up form** (#1707). On an instance with no organization yet, set
  `AUTH_BOOTSTRAP_TOKEN`, restart and claim it at `<APP_URL>/claim`; remove
  the token from `.env` once claimed. Once an organization exists the token
  is dead (`/claim` answers 410): a newly named address then gets its account
  only through a magic link (SMTP) or a Google/GitHub sign-in whose provider
  asserts the address verified, and without either it cannot get one while
  it is named (recovery under Pitfalls in the doc below). Check that you can
  sign in to the account of every named address: an existing one is not
  re-examined. Recipes and known limits: `examples/self-hosting/AUTH_MODES.md`.
- **The API reads a live model catalog from `get.appstrate.dev`** (#1717,
  #1732, #1735). A new variable, `MODEL_CATALOG_URL` (default
  `https://get.appstrate.dev/model-catalog`), names a signed file listing the
  models a later Pi registry records and this build can serve, so a new model
  becomes selectable without a release. Each API process reads it in the
  background when it starts and every hour (two anonymous GETs) and holds it in
  memory; nothing about the instance is sent, nothing is stored and boot never
  waits on it. Set the variable to `off` to run on the bundled registry alone;
  an empty value is the default channel, not a switch.
  On a Docker install the variable reaches the container only when the
  `appstrate` service lists it under `environment:`. The shipped compose files
  now do; an install that keeps an older compose file adds
  `- MODEL_CATALOG_URL` there before setting it.
  Until a file is published for a Pi version the read answers 404 and nothing
  changes. Reference: `docs/architecture/MODEL_CATALOG.md`.
- **The Pi SDK moves to 1.0.4 and the model offer moves with it** (#1705).
  Run `bun run verify:system-models` with the platform env before the deploy:
  a `SYSTEM_PROVIDER_KEYS` model the new registry no longer records refuses
  boot. Removed from the offer: OpenCode Go `glm-5.1`, `kimi-k2.6`,
  `qwen3.6-plus`, `qwen3.7-max`, `qwen3.7-plus`, `qwen3.8-max`; Together AI
  `deepseek-ai/DeepSeek-V4-Pro`, `google/gemma-4-31B-it`,
  `moonshotai/Kimi-K2.6`, `moonshotai/Kimi-K2.7-Code`, `openai/gpt-oss-20b`;
  Fireworks `accounts/fireworks/models/glm-5p2` and
  `accounts/fireworks/routers/glm-5p2-fast`; Mistral `magistral-small`;
  OpenRouter `inclusionai/ling-3.0-flash-fin:free`,
  `inclusionai/ling-3.0-flash-vl:free`, `nex-agi/nex-n2.5-mini:free`,
  `nex-agi/nex-n2.5-pro:free`, `qwen/qwen3.8-27b:free`. An
  existing `org_models` row on one of them keeps its stored values and loses
  the catalog defaults (label, limits, capabilities, price); it can no longer
  be created.
- **Log levels and messages changed; update any alert that matches them**
  (#1679). `LOG_LEVEL=debug` now writes one `request` line per request
  (method, matched route pattern, status, duration, `Request-Id`). No longer at
  `error`: a refused organization delete (no line), a subprocess the platform
  stopped itself (`Subprocess stopped`, info), a chat turn the model failed
  (`chat turn failed on a model error`, warn; it used to be logged as
  `chat ui stream processing failed`), and an LLM upstream timeout
  (`llm-proxy: upstream fetch failed`, warn). The three draft-lookup lines
  about a referenced mcp-server are now `debug`.
- **An integration calling an internal API needs its host in
  `EGRESS_ALLOW_INTERNAL_HOSTS`** (#1657). In a run, an `api_call` used to
  reach a private, loopback or link-local address as soon as the
  integration's `authorized_uris` named the host literally. It is now refused
  (403 `URL targets a blocked network range`; the sidecar logs
  `Target refused (SSRF)` with the host) until the operator lists that host.
  Before the deploy, add the internal hosts your integrations name; a listed
  host is trusted by every egress site that reads the variable and by every
  organization's integrations that name it. Through the platform credential
  proxy the reverse tightening applies: a listed host is reached only when
  `authorized_uris` names it literally, no longer through `allow_all_uris`,
  a wildcard entry or a host taken from a connection value. A run's sidecar
  now resolves an `api_call` host itself (a literal host used to skip the
  lookup), so it needs working DNS even when it sends through `PROXY_URL`:
  without it the call is a 502 `Target host could not be resolved`. An
  exempt internal host (listed in `EGRESS_ALLOW_INTERNAL_HOSTS` and named
  literally in `authorized_uris`) is the exception: it is not looked up. The
  local resolver of `appstrate run` is unchanged.
- **Pre-flight the stored integration manifests before the deploy**:
  `DATABASE_URL=… bun scripts/migration/0035-verify-manifest-expressions.ts`
  lists every draft or version holding a template or runtime expression the
  platform does not evaluate, or a `{{field}}` in a delivery template
  (`[expression]`: its connect or its delivery fails, or the placeholder is
  sent as literal text) and every auth whose injected credential runs will now refuse as exfiltration
  (`[exfiltration]`: no `authorized_uris`, with or without `allow_all_uris`,
  or an entry that does not bound the host); it exits 1 while any draft or
  published version of an org integration has one, not only `latest`: a range
  such as `^1.0.0` still runs an older version. Replace a broken version by a
  fixed one every range reaching it accepts, then delete it
  (`scripts/migration/README.md` § 0035). `allow_all_uris` beside a bounded
  list is not listed (a run drops it and serves the list), but the next draft
  save refuses it: fix it when convenient. System packages are skipped: the
  image ships them (#1641).
- **Magic links and OAuth sign-ins in flight at the deploy cannot finish**
  (Better Auth 1.7.7, GHSA-965c-763c-88jm). Their stored identifiers now carry
  a purpose prefix: a link mailed before the restart is refused, and a Google
  or GitHub sign-in or account link started before it has to be started again.
  No data is rewritten. Upgrade every replica in the same cutover.
- **Migration `0078` rewrites `runs` under an exclusive lock** (the
  `model_source` column becomes the `credential_source` enum) and adds three
  CHECKs and the nullable `package_schedules.disabled_reason`. It writes no
  row. Before the deploy each of these must return no row, else the migration
  fails and the release does not boot:
  `SELECT type FROM notifications WHERE type NOT IN ('run_completed', 'package_shared') LIMIT 1;`
  `SELECT 1 FROM runs WHERE model_source IS NOT NULL AND model_source NOT IN ('system', 'org') LIMIT 1;`
  `SELECT 1 FROM runs WHERE run_origin = 'remote' AND (model_source IS NOT NULL OR model_id IS NOT NULL OR inference_route IS NOT NULL) LIMIT 1;`
  (#1641).
- **A run's connection snapshot is parsed on read** (#1641): every element of
  `runs.resolved_connections` must carry a string `label` and `accountId`,
  which the platform has written since connections are labelled at creation.
  This must return no row before the deploy; a run it names fails to load
  until its snapshot elements are given both strings:
  `SELECT r.id FROM runs r, jsonb_each(r.resolved_connections) e(k, v), jsonb_array_elements(CASE WHEN jsonb_typeof(v) = 'array' THEN v ELSE jsonb_build_array(v) END) el WHERE jsonb_typeof(el->'label') IS DISTINCT FROM 'string' OR jsonb_typeof(el->'accountId') IS DISTINCT FROM 'string' LIMIT 1;`
- **Rotating `CONNECTION_ENCRYPTION_KEY` can now finish**:
  `scripts/rekey-encrypted-columns.ts` re-encrypts, under the active key,
  every live ciphertext a retired kid wrote in the seven encrypted columns (a
  closed or expired run sink's secret is never read again and is skipped); its
  dry run is the per-kid inventory and exits 0 only when nothing live is left
  outside the active kid. Procedure: `docs/ENV.md` § "Rotating
  `CONNECTION_ENCRYPTION_KEY`" (#1641).
- **Billing pins the Stripe API version `2026-09-30.endive`** (stripe-node 23,
  #1738). A webhook endpoint renders its payloads at the version it was
  created with and that version cannot be changed: before the deploy, the
  billing endpoint (`<APP_URL>/api/billing/webhooks`) must be one created at
  `2026-09-30.endive`, with its signing secret in `STRIPE_WEBHOOK_SECRET`. Never
  leave two endpoints active on the same URL: the module does not deduplicate
  events. Only instances that load `@appstrate/module-ee` are concerned.

### Changed

- **BREAKING (CLI): `appstrate run` with an API key reads the org and space
  only from `APPSTRATE_ORG_ID` / `APPSTRATE_SPACE_ID`** (#1752), never from
  the active profile, whose pins could contradict the key's and answer 403. A
  remote run needs neither; a local run still requires `APPSTRATE_SPACE_ID`,
  and one with a preset model now also requires `APPSTRATE_ORG_ID`.
- **BREAKING (CLI): `appstrate api` uses an API key when one is set** (#1720):
  `--api-key` or `APPSTRATE_API_KEY`, the pair `appstrate run` already reads,
  with `APPSTRATE_INSTANCE` (else the profile's instance). **This changes
  behaviour for a shell that already exports `APPSTRATE_API_KEY` for
  `appstrate run`**: every `appstrate api` call there now goes out as the key
  instead of the logged-in user — another principal, no `X-Org-Id` /
  `X-Space-Id` (the key's own org and space apply), and the instance
  `APPSTRATE_INSTANCE` names. Unset the variable to keep the login. The keyring
  is not read and no profile is required. `--api-key ""` and a key with
  whitespace or non-ASCII characters are refused, for `run` as well, and `run`
  now treats an empty `APPSTRATE_INSTANCE` / `_SPACE_ID` / `_ORG_ID` as unset.
- **`appstrate install` with a named owner writes `AUTH_BOOTSTRAP_TOKEN` and
  sends the operator to `/claim`** (#1707), instead of opening a `/register`
  form pre-filled and locked to the owner's address. Every fresh closed
  install now writes the token, and with `AUTH_BOOTSTRAP_OWNER_EMAIL` set the
  claim accepts that address only (403 `bootstrap_owner_email_mismatch`); an
  upgrade mints no token. `bootstrapOwnerEmail` is gone from
  `window.__APP_CONFIG__`.
- **In a run, `api_call` forwards a header named like a credential proxy
  control header instead of refusing the call** (#1670). `X-Integration-Id`,
  `X-Target`, `X-Substitute-Body`, `X-Stream-Response`,
  `X-Max-Response-Size`, `X-Truncated`, `X-Truncated-Size` and
  `X-Auth-Refreshed` were the request controls and response markers of the
  sidecar's HTTP proxy route. That route is retired and nothing in the sidecar
  reads them: they now reach the upstream like any other header, and the tool
  description no longer mentions them. The platform credential proxy, which
  still reads some of them, is unchanged. The sidecar also stops re-checking
  the type of `target` and the case of `method`: the agent runtime validates
  a model's arguments against the tool's schema before it calls.
- **BREAKING (API): models, proxies and endpoint URLs refuse three states they
  used to accept** (#1681). A disabled model cannot be the organization default:
  `PUT /api/models/default` naming one, and `PATCH /api/models/{id}` with
  `enabled: false` on the current default, answer 409 `model_disabled` (move or
  clear the default first). `base_url_override` / `base_url` on
  `POST /api/model-provider-credentials`, `/discover` and `/test` must be
  http(s), else 400. A proxy's `urlPrefix` masks the username as well as the
  password. Deleting a model or a proxy now also clears the per-space agent
  settings naming it; settings left dangling by earlier deletions are not
  rewritten.
- **Changing a verified email address is approved from the current address
  first** (#1673). With SMTP configured, `change-email` used to send its one
  link to the new address. It now emails the current address; once approved
  there, the verification link goes to the new one, and the address changes
  when that second link is opened. An account whose current mailbox is no
  longer reachable cannot change its address on its own any more.
- **Three account e-mails are new** (#1673, SMTP only): a notice after every
  password change or reset, a notice to the owner when a sign-up is attempted
  on an address that already has an account (the sign-up screen announced an
  e-mail that was never sent), and the approval e-mail above. The
  verification, magic-link and password-reset e-mails state how long their
  link stays valid (1 hour, 15 minutes, 1 hour). `@appstrate/module-ee` has no
  branded version of the three new ones: they go out in the plain template.
  On a hosted (OIDC) password reset the notice leaves through the space's own
  SMTP transport, as does the verification e-mail re-sent at hosted sign-in.
- **`POST /api/webhooks/{id}/test` sends a real request** (#1683): one signed
  `test.ping` to the webhook URL, single attempt, listed in its deliveries and
  recorded as a `webhook.test_sent` audit event. A delivery whose hostname does
  not resolve is retried up to its third attempt
  (`Delivery target hostname could not be resolved`) instead of failing for
  good on the first. Without Redis, cron schedules now fire on the minute
  rather than up to 30 s late.
- **BREAKING (API): deleting the default space answers
  `409 default_space_not_deletable`** (#1680), was `400 invalid_request`.
  Every refusal of `DELETE /api/spaces/{id}` that is about the space's state
  is now a named 409.
- **`GET /api/orgs` and `GET /api/spaces` have a defined order** (#1680).
  Organizations are listed oldest membership first (there was no order: a
  rename moved an organization). Spaces are listed default first, then
  personal spaces, then team spaces, each oldest first (a personal space was
  ranked by its creation date, a different place for each member).
- **BREAKING (API): six refusals answer with their own problem `code`, and a
  taken package identifier is always a 409** (#1677). A client that branches on the old
  value must follow; `detail`, `param` and the other statuses are unchanged.
  - `POST /api/orgs` with `AUTH_DISABLE_ORG_CREATION` set, for a caller who
    is not a platform admin: 403 `forbidden` → 403 `org_creation_disabled`.
  - Schedule create/update with an invalid cron expression: 400
    `invalid_request` → 400 `invalid_cron_expression`; with a timezone that
    cannot be scheduled against: → 400 `invalid_timezone`; with an actor who
    cannot fire it: → 400 `schedule_actor_invalid`.
  - Model create/update/seed with a model outside its provider's catalog
    offer: 400 `invalid_request` → 400 `model_not_offered`.
  - Webhook create/update with a target on a private or reserved network:
    400 `invalid_request` → 400 `blocked_url` (the code `/api/proxies`
    already used).
  - `name_collision` was a 400 or a 409 depending on which check met the
    taken identifier. It is now **409** everywhere: package create
    (`POST /api/packages/{type}`), fork, and the import routes (a system
    package's identifier, or one owned by another organization).
  - A model or proxy connection test that is refused at the TCP level
    answers `TestResult.error: "CONNECTION_REFUSED"` (was `NETWORK_ERROR`).
- **BREAKING (CLI): one process reads the Pi model registry, the API** (#1706).
  It hands every model builder the record's _dialect_ (`name`,
  `thinkingLevelMap`, `compat`) next to the limits, modalities, reasoning and
  price it already resolved. The agent container reads it from `MODEL_DIALECT`,
  the sidecar from `PI_MODEL_SWAP_JSON` (`backing.dialect`), the chat and the
  CLI from `pi_dialect` on `GET /api/models` (opaque, `null` for a gateway and
  for an alias). None of them looks a model up, so a model's dialect does not
  depend on which Pi registry an image or a CLI was built with; the request is
  still serialized by each one's own Pi code. The field is required wherever a
  Pi provider is named (`null` when Pi keeps no record), and a consumer handed a
  provider without it refuses instead of building the model bare: the container
  and the sidecar at boot, `appstrate run --model-source preset` before any
  call. A preset run therefore needs the CLI and the instance at the same
  version. `ModelSwapBacking.dialect` is a required field of `@appstrate/core`:
  its next release is a major. See `docs/architecture/MODEL_CATALOG.md`.
- **`claude-sonnet-5-5` replaces `claude-sonnet-5` among the featured models**
  of the `anthropic` and `claude-code` providers (#1705), now that the pinned
  Pi registry (`@earendil-works/pi-ai` 1.0.4) records it; existing
  `org_models` rows are untouched and `claude-sonnet-5` stays in the offer.
  OpenCode Go no longer features `kimi-k2.6`, `glm-5.1`, `qwen3.7-max`,
  `qwen3.7-plus` and `qwen3.6-plus`, which left its offer. The registry also
  adds `gpt-6.1-sol` (`openai`, `codex`).
- **`claude-opus-5-5` replaces `claude-opus-5` among the featured models** of
  the `anthropic` and `claude-code` providers (#1642), now that the pinned Pi
  registry (`@earendil-works/pi-ai` 0.87.1) records it. Featured ids are
  seeded into `org_models` on a provider's first connection, the first one
  becoming the default of an org that has none, so a first Claude Code
  connection now defaults to Opus 5.5. Existing `org_models` rows are untouched; `claude-opus-5` stays in
  the offer.
- **BREAKING (API): the credential and LLM proxies answer their own failures
  with stable problem codes** (#1641). Credential proxy:
  `unauthorized_target`, `blocked_target`, `credential_exfiltration_refused`
  (403), `credential_not_found` (404), `unresolved_placeholder` (400). LLM
  proxy: a model whose upstream resolves into a blocked range is
  `403 blocked_target` (was `400 invalid_request`). Both: an upstream that
  cannot be resolved or reached (on the credential proxy, the target or a
  redirect hop) is a 502 (`upstream_unresolvable`, `upstream_unreachable`), a
  timeout a 504 (`upstream_timeout`); was a 500.
- **BREAKING (API): the credential and LLM proxies mark every response with
  RFC 9209 `Proxy-Status`** (#1641): `appstrate; received-status=<n>` on a relayed
  upstream response, `appstrate; error=<type>` on the proxy's own. A relayed
  upstream 401 no longer carries the platform's `invalid_token` challenge.
- **BREAKING (OpenAPI): the LLM proxies document a relayed upstream error as
  `default`, not `502`** (#1641). They relay a provider error at the
  provider's own status, told apart from the proxy's own problem document by
  `Proxy-Status: appstrate; received-status=<n>`, and document the 402 a
  metering module's `beforeUsage` hook can answer.
- **BREAKING (API): the LLM proxy reports its cache outcome as RFC 9211
  `Cache-Status`** (#1641): `appstrate-llm-proxy; hit` on a cached reply,
  `appstrate-llm-proxy; fwd=uri-miss; stored` on a stored miss.
  `x-llm-proxy-cache-status` is gone.
- **BREAKING (API): the three api_call paths share one outbound
  implementation** (#1641).
  The platform credential proxy, the sidecar and `appstrate run` follow
  redirects under one rule: an origin the `authorized_uris` allowlist names
  keeps the credential (Dropbox `api.` to `content.`), any other origin change
  strips it, and an https→http hop never carries it. Every hop is SSRF-checked
  and connected to its DNS-validated address, except a host exempt from the
  SSRF gate (#1657, under Security). One 30 s deadline bounds every
  call (`appstrate run` had none), and the sidecar answers a timeout 504 like
  the platform proxy (was 502). A streaming upload's redirect is returned
  unfollowed.
- **BREAKING (manifests): one template grammar per concept, and nothing
  unrendered reaches an upstream** (#1641). Every delivery template (`http`,
  `env`, `files`) renders `{$credential.<field>}` and nothing else: the
  `{$outputs.*}` or any other `{$…}` there is refused when the manifest is
  written and throws at render, so `appstrate run` on a bundle that skipped
  validation fails instead of sending it as text. `authorized_uris` likewise
  refuses, when written, any `{$…}` but `{$credential.<field>}`. A stored
  manifest holding one still loads. A
  connect output is referenced as `{$credential.<name>}`, the jwt extractor's
  `token` included; login inputs are `{{name}}`.
- **BREAKING (API): an integration OAuth client is updated with `PATCH`, and
  its `client_id` can no longer change** (#1641). `PATCH` replaces the `PUT`
  of `/api/integrations/{packageId}/oauth-clients/{clientId}` and of
  `/api/org-integrations/{scope}/{name}/oauth-clients/{clientId}`
  (`updateIntegrationOAuthClient`, `updateOrgIntegrationOAuthClient`); an
  absent field is left unchanged (`null` clears `redirect_uri`), a `client_id`
  is a 400. The audit action `integration.oauth_client.rotated` is now
  `integration.oauth_client.updated`; create/update/delete rows record the
  client before and after (never its secret).
- **BREAKING (API): OAuth clients name their owning tier** (#1641).
  `GET …/auths/{authKey}/clients` returns `source: "system" | "org" | "space"`
  instead of `"built-in" | "org" | "custom"`, where `custom` meant the space.
- **BREAKING (API): member pins are addressed by path, like admin pins**
  (#1641). `PUT` and `DELETE`
  `/api/me/integration-pins/{agentPackageId}/integrations/{integrationPackageId}`
  take both ids in the path; the PUT body is `{ connection_ids }` alone.
  `GET /api/me/integration-pins?agent_package_id=` is unchanged. A member-pin
  write by an end-user, which has no member pins, is a 403 `forbidden`, not a
  401 with an `invalid_token` challenge: its key is valid.
- **BREAKING (API): one name per role across the pin and connection family**
  (#1641). The agent is `agent_package_id` and the integration
  `integration_package_id` on `IntegrationPin`, `IntegrationConnection`,
  consuming agents, connection readiness, the `connections[]` of
  `GET /api/me/context` (was `integration_id`) and the run's
  `connections_used`, whose `label` and `account_id` are always strings and
  `source` the cascade layer enum.
- **BREAKING (MCP): `read_skill` returns a binary file as an embedded
  resource** (#1641). The `content_base64` field is gone; the bytes arrive as
  a `resource` content block with `blob`, whose `uri` is the file's REST
  content URL.
- **BREAKING (API): the Stripe webhook receiver answers its refusals as RFC
  9457 problem documents** (#1641). `POST /api/billing/webhooks` answers
  `400 invalid_request` for a missing or invalid `stripe-signature` and
  `500 internal_error` instead of plain text; Stripe reads only the status.
- **BREAKING (API): the OAuth endpoints' 429 is a standard OAuth error**
  (#1641):
  `/api/auth/oauth2/*` answers `Retry-After` and a JSON body with
  `"error": "temporarily_unavailable"` instead of Better Auth's
  `X-Retry-After` and untyped `{message}`. The code is the one RFC 6749
  §4.1.2.1 defines for the authorization endpoint, reused on the token
  endpoint.
- **Notification kinds are a declared union** (#1641). `GET /api/notifications`
  items are a `oneOf` on `type` (`run_completed`, `package_shared`) with a
  typed payload each, and the database refuses any other kind.
- **`runs.model_source` is the `credential_source` enum** (#1641): the
  column, the run DTO and OpenAPI accept only `system`, `org` or `null`, and
  the CHECK `runs_remote_has_no_platform_model` forbids a model source, model
  id or inference route on a remote-origin run. The runner ledger no longer
  coerces an unknown source to `null`, which silently switched a run to
  pass-through pricing.
- **The sidecar refuses a malformed `RUNTIME_TOOLS_JSON` or `OUTPUT_SCHEMA`
  at boot** (#1641) instead of silently dropping the runtime tools or the
  output schema; a connect run without a 32-byte `CONNECT_RESULT_KEY` fails
  its env validation.
- **BREAKING (API): the retired `X-Integration` header is no longer
  stripped** by the credential proxy or the sidecar (#1641); it reaches the upstream like any
  other header.
- **An integration cannot name itself as its MCP server** (#1675): a manifest
  write refuses an integration whose `source.server.name` is the integration
  itself, which could never resolve and failed every run with
  `mcp_server_unresolved`. A stored manifest holding one still loads.
- **The import 409s `draft_overwrite` and `integrity_mismatch` name what the
  import would overwrite** (#1675), as RFC 9457 extension members:
  `packageId`, plus `active_version` on `draft_overwrite` (`null` when the
  draft declares none) and `version` on `integrity_mismatch`, or on a
  `draft_overwrite` whose published version of that number also differs.
- **An OIDC client's `https://<x>.localhost` redirect URI is refused**
  (#1748), like `https://localhost` already was, now that every `*.localhost`
  name is a blocked host. `http://<x>.localhost` is still accepted as
  loopback (RFC 8252 §7.3).
- **The repository requires Bun 1.3.14 or later** (#1654): the root
  `engines.bun` moves from `>=1.3.9` to `>=1.3.14`, the version CI, the
  Dockerfile and `packageManager` pin, and the root test preload refuses an
  older Bun. Published packages keep their own `>=1.3.9`.
- **`@appstrate/afps-runtime`, `@appstrate/runner-pi` and
  `@appstrate/module-chat` are private workspace packages** (#1641). No
  release of them was ever published (npm holds only a
  `@appstrate/afps-runtime@0.0.0` placeholder); the dead `publishConfig` is
  removed.

### Added

- **`GET /api/profile` reports `can_create_org`** (#1680): whether
  `POST /api/orgs` would accept the user — true on an open instance, and for
  platform admins alone under `AUTH_DISABLE_ORG_CREATION`. The dashboard
  routes on it, so the `orgCreationDisabled` flag is gone from
  `window.__APP_CONFIG__`.
- **`GET /api/me/context` names the space it resolved** (#1721): the payload
  (the MCP `get_me` tool) carries `space: { id, name, personal }`, the space
  every list in it is scoped to. An agent holding a key bound to an empty space
  could not tell an empty space from the wrong one. The descriptions also say
  an empty list can mean the caller's permissions do not cover it. Run and
  model `cost` descriptions in the OpenAPI spec now state USD instead of
  "dollars" or no currency; no wire field changes.
- **Live model catalog, read side** (#1717, #1732): a process accepts a file
  only on its Ed25519 signature (public key in the source), its exact Pi SDK
  version, a strict shape and a `serial` not lower than the one it holds, then
  keeps the records whose dialect the pinned Pi code already knows (provider
  and API shape together, compat keys, non-boolean compat values, thinking
  levels and their effort words). It only adds models an organization can bind
  with its own credentials: bundled ids, featured ids and system models (boot
  rules, price, limits and dialect) read the bundled registry, and a
  subscription provider is offered no model with a price tier one request can
  reach. The file lives in memory: a model bound from it runs without its
  catalog defaults until a restarted process has read the channel. The channel
  cannot forge a file or roll a running process back; it can withhold a newer
  one. See `docs/architecture/MODEL_CATALOG.md`.
- **Live model catalog, producer** (#1731): `scripts/build-model-catalog.ts`
  and `.github/workflows/publish-model-catalog.yml` build, every six hours and
  per Pi version in use, the file instances read. Of the latest Pi package
  only JSON data is read. A record is published when an instance would keep it,
  every field and endpoint Pi gave it is one a bundled sibling has, and the
  pinned code builds its request at every thinking level; the signed file is
  read back as an instance reads it before anything is pushed. The workflow
  signs with the repository secret `MODEL_CATALOG_SIGNING_KEY`, the seed of
  the key pinned in `model-catalog-overlay.ts`.
- **A schedule the system disabled says why** (#1641). `disabled_reason`
  (`actor_invalid`, `actor_left_org`, `connection_deleted`) is set by the
  system act, cleared on re-enable and `NULL` otherwise: on an enabled
  schedule (CHECK) and on one a person paused. It is on the schedule DTO and
  shown on the schedule badge and detail page. Deleting a connection a
  schedule overrides disables only an enabled schedule; one already disabled
  keeps its reason.
- **Credential-proxy use of another member's connection is audited** (#1641).
  The first call of an `X-Session-Id` through a connection the caller does not
  own writes one `integration.connection.proxied` row per acting principal
  (`principalType`, `principalId` in `after`); the call log names the
  connection used. A call that fails after the credential may have left
  (timeout, unreachable upstream, refused redirect) is audited like one that
  returns; one refused before sending is not.
- **Platform MCP tools return structured output** (#1641). Every JSON result
  carries `structuredContent` beside its text block (MCP 2025-06-18); an error
  carries the text only.

### Fixed

- **A failed connection-use audit write is retried on the session's next
  call** (#1753): the dedupe key is released when the write fails.
- **Byte sizes render in English on a malformed locale tag** (#1753) instead
  of failing the page.
- **Disabling the default model and making a disabled model the default can
  no longer both succeed** (#1749): the two writes take the same row lock, so
  one of them answers 409 `model_disabled`.
- **A refused mutation shows one error toast, not two** (#1752), and detail
  pages no longer show an error state while a retry is in flight. The
  connection delete confirmation waits for its impact before it can be
  confirmed.
- **The chat interface is translated** (#1752): its remaining French-only
  strings follow the interface language.
- **The chat no longer re-creates a deleted conversation** (#1682). Its URL
  showed the empty welcome screen with a live composer, and the first message
  sent there re-created the conversation under its old id; a conversation
  that is deleted or not the caller's now reads as not found. The model
  picker no longer stores the organization's default as the user's pick, so
  a changed default reaches everyone who never chose a model. Deleting a
  conversation asks for confirmation, a reader (`chat:read` only) is no
  longer offered "New conversation", and every failed turn carries a request
  id, the chat request's own when the upstream named none.
- **The self-hosting compose files forward the variables the docs and the
  installer set** (#1726). `AUTH_BOOTSTRAP_TOKEN`, which the installer writes
  to `.env`, and `EGRESS_ALLOW_INTERNAL_HOSTS` reached no container, so `/claim`
  could not find the token. The tier templates also dropped SMTP, Google and
  GitHub sign-in, run limits, proxies and a few others the root file forwards.
  All are bare passthroughs: an unset variable stays unset.
  `deploy/docker-compose.yml`, which loads `.env` whole, is not affected.
- **A subscription pairing token minted on a `*.localhost` instance is
  accepted** (#1648), as loopback (RFC 6761 §6.3). It needs
  `@appstrate/connect-helper` 0.3.1.
- **A gateway model declared reasoning takes a reasoning level** (#1736). An
  `openai-compatible` or `anthropic-compatible` model created with
  `reasoning: true` offered no level, not even `off`: every one was refused
  with `reasoning_level_unsupported`, and its runs always reasoned at
  `medium`. It now takes `off`, `low`, `medium` and `high`, the set every
  reasoning backend accepts; `minimal`, which OpenAI's o-series and gpt-5.1+
  refuse, and `xhigh`/`max` stay refused, and an alias over it sends `low`
  for `minimal`. The default stays `medium`. On an `openai-compatible` model,
  `off` sends no reasoning parameter: the server keeps its own behaviour, and
  the level control says so.
- **The space authentication tab no longer offers to keep a stored secret**
  (#1725). With SMTP or a social provider already configured, the password
  or client secret field read "leave empty to keep the current one" and was
  optional, while saving always replaces the secret: an empty field failed
  with a raw validation error in a toast. The field is now required on every
  save, and its hint says the stored value is never displayed and has to be
  entered again.
- **An import no longer answers 201 for a version it does not create**
  (#1699). Importing a new version lower than the highest published one
  replaced the draft, published nothing and still answered 201. It is now
  refused before anything is written, with `409 version_not_higher`, forced
  or not. A bundle import refuses such a root the same way, and leaves such
  a dependency as the organization has it, with a warning.
- **A re-import onto an existing version no longer leaves the draft dirty**
  (#1675). Importing a version that already exists, identical or forced,
  kept the draft marked as holding unpublished changes, so every later import
  answered a spurious 409 `draft_overwrite`. When that version is the latest
  published one, the draft is now settled against it.
- **`/api/admin/storage-deletion-jobs` no longer asks for `X-Org-Id`**
  (#1713). The routes are instance-wide, so a platform administrator who
  belongs to no organization got a 400. A header that is sent is ignored.
  The operator guard is unchanged.
- **An aliased run backed by OpenAI keeps its output cap and temperature**
  (#1705). Pi 1.0 reads a credential that is not `sk-`-shaped as a ChatGPT
  sign-in and drops `max_output_tokens`, `temperature` and the cache
  retention; the sidecar's placeholder key matched.
- **Run guard-rails** (#1674). A double click on Run created two runs: the
  launcher now lets one launch through at a time. An agent whose `output` call
  is refused five times (an output schema no value satisfies, typically) is
  stopped and its run fails, instead of retrying one paid turn at a time until
  the run timeout — this ships in the runtime image. A run that falls back to
  a default model because the one pinned on its agent or schedule is no longer
  usable now says so in its log (`model_fallback`), and the run form and the
  agent's model setting warn about the unusable pin.
  On the agent page the two Run buttons share one verdict (the empty-list one
  stayed live for an agent switched off or without a model), a caller with
  `agents:run` but not `agents:read` no longer reads "the prompt is empty",
  "no default model" is told apart from "no model", and the reason a button is
  disabled shows on hover. The API tab documents the real response (201 and
  the run, field `id`). Timed-out and cancelled runs show their cause on the
  run page; an unnamed schedule no longer reads as its raw id; memory rows are
  deleted behind a confirmation and only by a caller holding
  `persistence:delete`; integer launch fields are numeric inputs and the
  duplicated error summary of the launch form is gone.
- **The magic-link e-mail works on an instance that does not load the `oidc`
  module** (#1673). Its link always pointed at the module's confirmation page
  and answered 401 without it; it now points at a confirmation page of the
  dashboard (`/magic-link/confirm`), whose button is what spends the one-time
  link — a mail scanner that opens the link does not. A spent or expired link
  returns to `/magic-link` with a message. The `allowedAttempts` option, which
  the installed Better Auth ignores, is gone; the hosted "check your inbox"
  page announced a 7-day validity for a link that lives 15 minutes.
- **Sign-up from an invitation returns to the invitation after e-mail
  verification** (#1673): the verification link carried `/`, and the invitee
  landed on "create your organization"; the link re-sent when an unverified
  account signs in from the invitation carries it too. Also in the built-in
  sign-in pages:
  signing in to an unverified account opens the "check your inbox" screen
  instead of a raw `Email not verified`; a verification link that is invalid
  or expired says so; `/verify-email` opened on its own redirects to
  `/login`; and changing one's e-mail to an address already in use no longer
  reports success. Signing in from an invitation reloads the invitation page
  (Better Auth's client follows the `callbackURL` it is given).
- **The dashboard no longer offers what the server refuses around spaces**
  (#1680). In a personal space the Members, API keys, end-user OAuth clients
  and End-Users pages are not there (each write behind them was a 409), and a
  personal space is no longer listed in an invitation's or an OAuth signup
  policy's space assignments (400). The space selector of the space settings
  listed closed spaces the caller cannot enter and fell back silently; it now
  shows the same list as the sidebar. On an instance where organization
  creation is disabled, `/onboarding/create` and "create organization" are
  shown only to those who may create one, and a platform admin without an
  organization lands on the creation form. The last space used in each
  organization is restored after an organization switch and after sign-out.
- **Accepting an invitation says whether it created the membership**
  (#1676). `POST /invite/{token}/accept` now returns `created`. For a caller
  who was already a member it is `false`, and `role` / `permissions` are those
  of the role they keep; the response used to echo the invitation's role, so
  the dashboard told an existing member they had been promoted.
- **The dashboard no longer hides a failure** (#1676). An expired session
  lands on the login screen instead of rendering empty lists, every refused
  write produces one message, a 4xx is no longer retried behind a spinner, a
  changed role or a lost space is picked up without a reload, and a resource
  the caller cannot read shows one "not found or not accessible" panel.
- **An `api_call`'s target, headers and body templates are checked the same
  way on the three paths** (#1660). The platform proxy, the sidecar and the
  local resolver of `appstrate run` each checked and substituted them in
  their own order; one function now does it (`prepareApiCallRequest`,
  `@appstrate/afps-runtime`). What a caller sees:
  - `appstrate run --integrations=local` repairs an `Authorization` header
    written `Bearer{{field}}` (no space after the scheme), as the sidecar
    does; it was sent as `Bearerghp_…` and answered 401. Only a manifest
    that lets the caller override `Authorization` keeps that header.
  - One wording for a refused request, naming the first defect:
    `Unresolved placeholders in target|header "X"|body: {{a,b}}` (each key
    once) or `Header "X" is not a valid HTTP field value`. The sidecar said
    `in URL`; the local resolver listed every unresolved key of the call.
  - A defect of the request (an unresolved placeholder, a caller header
    value that is no HTTP field value) is reported ahead of a refusal by the
    URL policy. On the platform proxy it is also reported ahead of a
    credential no header can carry, when that credential sits in an earlier
    header or the defect is in the body (was 502 `credential_unusable`).
  - The local resolver judges a caller header value as written, first, as
    the two other paths do: `RESOLVER_HEADER_INVALID` ahead of the URL
    policy, of an unresolved placeholder elsewhere and of a body error, and
    also for a header it then replaces (the injected one, a `Content-Type`
    the body sets): that call used to go out without the caller's value.
  - In a run, a 401 is not replayed when the refreshed credentials no longer
    hold a field the call names, in its target, a header or the body: the
    replay used to send a header or a body with the literal `{{field}}`.
    The 401 is returned.
- **An OAuth refresh keeps the connection's other outputs** (#1629).
  Refreshing an integration connection rewrote its credential with
  `access_token` and `refresh_token` only, so a manifest reading
  `token_type`, `id_token` or `scope` worked after the connect and failed
  with an unresolved placeholder after the first refresh. A refresh now
  starts from the stored outputs and replaces what the provider returns.
- **The integration editor's default auth allowlist is the source host**
  (#1641): a new integration's `authorized_uris` starts empty and takes the
  remote source's host (`https://<host>/**`) as the URL is typed, until the
  author edits it. The former default, `https://**`, is what the host-bound
  rule refuses.
- **An upstream verdict is credited to the credential that earned it**
  (#1641). The sidecar reports a 401 or 2xx against the
  `credential_revision` its request carried, not the one held when the
  answer arrived. A response a redirect hop stripped the credential from
  (including a chain that comes back to the origin) is neither counted nor
  credited, on the sidecar and the platform proxy alike. A BYOK key is
  flagged only while its row still holds the rejected key. A count and the
  platform proxy's reset apply only while the caller still reaches the
  connection. `credential_revision` must be 16 hex digits (empty or malformed
  → `400`).
- **Credential proxy: two failures no longer end as a 500 or a spurious
  400** (#1641). A `{{word}}` inside a credential value was reported as an
  unresolved placeholder: placeholders are now looked up in the template. A
  relayed body that breaks off after its headers answers
  `502 upstream_unreachable` (or `504 upstream_timeout`) naming the target
  host.
- **A rejection or a success counts against the credential that saw it**
  (#1641). The integration credentials payload carries `credential_revision`,
  a short digest of the stored ciphertext, which the sidecar sends back on
  `/refresh` and `/upstream-success`: a 401 on a credential the connection no
  longer holds is not counted and gets the current credential back (`200`),
  and a success on a replaced credential no longer ends the new one's streak.
  A connection already flagged keeps its count; `/upstream-success`
  refuses a connect run (`409 connect_run_no_refresh`); and the remote-HTTP
  transport no longer reports a success from an origin a redirect took the
  request to.
- **An upstream that keeps rejecting an API key flags it; 401s between
  successful calls no longer do** (#1641). A credential that cannot refresh
  (api_key, basic, custom, OAuth2 with no refresh client) is flagged
  `needs_reconnection` at the `INTEGRATION_REFRESH_MAX_FAILURES`-th
  CONSECUTIVE upstream 401, however far apart; an OAuth2 connection holding
  no refresh token is not counted, and its first 401 flags it (`410`), as
  before. Any successful (2xx) call
  through a non-OAuth2 connection ends the streak; an OAuth2 connection's
  count is cleared only by a credential write (a reconnect, or a successful
  refresh), never by a 2xx. Two counts therefore run until a reconnect: an
  OAuth2 connection whose refresh cannot run (no resolvable client or token
  endpoint), and a local MCP server reporting rejections through the
  `dev.appstrate/credential: rejected` tool-result meta (e.g. `@appstrate/ssh`),
  which has no success signal. Every path counts and resets: the platform
  credential proxy (CLI, GitHub Action), which counted none before and
  flagged an OAuth2 connection without a refresh client on its first 401, and
  the sidecar's `api_call`, MITM egress and remote-HTTP sinks, which report
  the first success after a counted rejection to
  `POST /internal/integration-credentials/{scope}/{name}/upstream-success`
  (the credentials GET payload announces a pending streak as
  `rejection_streak`). For an API-key integration connection that replaces a count since the last
  reconnect; a revoked BYOK model key, never flagged before, is counted the
  same way through the LLM proxy, which a 2xx resets, and stops inference
  until it is re-entered. An OAuth2 subscription keeps its own counter, the
  refresh streak, which a successful refresh resets. The refresh `502` now
  reads `N/M consecutive upstream rejections before it is flagged`.
- **An OAuth client update that sends a new `client_secret` without
  `token_endpoint_auth_method` keeps the stored method** (#1641); it reset
  the client to the manifest's method. A public client (`none`) given a
  secret takes the manifest's method.
- **BREAKING (API): a `connection_overrides` key the agent does not declare
  is a 400** (#1641). It was dropped without a trace, and a schedule froze it onto its
  row, so the run bound a lower cascade layer instead of the account asked
  for. It is refused on the agent run, the inline run and `/inline/validate`,
  on schedule create, and on a schedule update that changes
  `connection_overrides` or `version_override`.
- **Audit rows record the whole change** (#1641). `schedule.created` records
  every override; `schedule.updated` records before and after of only the
  fields the write changed, including the connection-override reset an actor
  change implies, and a write that changes nothing records no row. A
  placement `PATCH` writes `package.placement.updated` for `modelId`,
  `proxyId` and `generationConfig`. Pin and org-default writes record
  `before`; admin and member pin rows share one `resourceId`.
- **BREAKING (manifests): `connect.login` reads the regex extractor's
  `source`** (#1641):
  `$response.body` or `$response.header.<name>`; it was ignored. An
  expression, selector or criterion context the engine cannot evaluate is
  refused when the manifest is written and fails the login as `invalid_config` instead of
  silently not matching.
- **BREAKING (config): a UUID-shaped system id is refused** (#1641). Such an
  id would take precedence over an organization's own row with the same id.
  A system OAuth
  client with one fails boot; a `SYSTEM_PROVIDER_KEYS` entry whose key or
  model id is UUID-shaped is skipped and logged, like any other invalid entry.
- **Every error response in the OpenAPI document declares its body**
  (#1641), and `verify:openapi` §6b enforces it: `application/problem+json`
  (`ProblemDetail`), or the media type a reviewed exemption names (Better
  Auth's OAuth endpoints, HTML pages, the health report, proxied upstream
  responses).
- **The root `zod` override no longer pins below the declared floor** (#1641).
  `overrides.zod` moves from 4.5.4 to 4.6.5, the version every workspace
  declares; `verify:overrides` (in `bun run check`) fails when an override
  does not satisfy a declared range.

### Security

- **A bundle import cannot take a dependency another organization owns**
  (#1749): a package created by another organization after the import's
  preflight is a 409 `bundle_conflict`, never a "reused" dependency naming
  that organization's latest version.
- **A connect-login secret is bound like an injected credential** (#1751):
  the MITM listener refuses (403) a login request a secret would be
  substituted into when the auth's `authorized_uris` leaves the host to the
  caller.
- **Every `*.localhost` name is a blocked host** (#1748), like `localhost`
  itself (RFC 6761 §6.3); `EGRESS_ALLOW_INTERNAL_HOSTS` still lifts it.
- **The sidecar's forward proxy logs a request target as origin + path**
  (#1751), never its query string.
- **A cookie captured over https is never sent to a non-https URL** (#1753).
  After an https → http redirect on a host the allowlist names for both
  schemes, the sticky-cookie jar re-added the session cookies the downgrade
  had stripped.
- **A bundle import whose root is below its highest published version is
  refused before anything is written** (#1753): the 409 `version_not_higher`
  came after the dependencies ordered ahead of the root were inserted.
- **An invalid `PROXY_URL` is not logged** (#1753): it can carry credentials.
- **No session manages OAuth clients through Better Auth's client endpoints**
  (#1754). `/api/auth/oauth2/create-client`, `get-client(s)`,
  `update-client`, `client/rotate-secret` and `delete-client` answer 401 to
  every session; platform clients are managed through the org and space
  OAuth client routes. Unauthenticated dynamic registration is unchanged.
- **The chat's Pi runtime no longer reads the host's Pi CLI credentials**
  (#1646). Without a credential store of its own it opened the default one
  (`~/.pi/agent/auth.json`), where a credential outranks the key the platform
  registers: a `pi` login on the API host answered in place of the
  organization's subscription. Each turn now gets an empty in-memory store.
- **Dependency advisories**: `proxy-addr` and `source-map-js` patched (#1696);
  the `braces` advisory accepted for the dev tree only, until 2026-12-31
  (#1654).
- **Better Auth 1.7.7** (GHSA-965c-763c-88jm, critical; #1734, #1743, #1742).
  Before it, an OAuth sign-in state value was accepted as a magic-link token:
  anyone who knew an address could start a Google or GitHub sign-in for it and
  finish a magic-link sign-in to that account without reading its mail, or
  create it marked verified. The platform enables the magic link whenever the
  instance `SMTP_*` variables are set and keeps OAuth state in the database,
  so an instance with them and working Google or GitHub credentials (the
  instance's or a space's) was exposed. `better-auth`, `@better-auth/core`,
  `@better-auth/oauth-provider` and `@better-auth/cimd` move together, as the
  advisory requires. Better Auth's rate limiter now answers its 429 as JSON,
  declared on the four Better Auth routes of the spec.
- **MCP TypeScript SDK 1.32.1** (GHSA-6qxp-vccf-f47h). The SDK's OAuth
  client could send credentials to an authorization server chosen by the MCP
  server. The platform does not use that client; the bump clears the audit.
- **An account the environment names needs proof of ownership** (#1707).
  The account of `AUTH_BOOTSTRAP_OWNER_EMAIL` or of an
  `AUTH_PLATFORM_ADMIN_EMAILS` address is created by the bootstrap token, a
  provider-verified social sign-in or a magic link, never by the sign-up
  form, and no existing account can change its e-mail to such an address.
- **A space's own SMTP server carries auth e-mails only to that space's
  accounts** (#1707), or to an address with no account that the environment
  does not name. Any other mail is withheld; the page answers as before.
- **A magic link signs in an account of the audience it was issued for**
  (#1707): the client's when a hosted sign-in page issued it, else the
  platform's. A refusal redirects with `error=signup_disabled` and leaves the
  account untouched; a link whose client was deleted or disabled is refused
  too.
- **A pending-client cookie left in the browser binds nothing** (#1707): a
  magic link or a sign-up asked from the dashboard creates a platform
  account.
- **A Google or GitHub identity is attached to an existing account only
  when the provider asserts its e-mail as verified** (#1707), and a new
  Google account is created verified only on that same assertion.
- **`/claim` answers a refused account creation as a `403` with the
  refusal's code** (#1707), with or without SMTP, instead of a `500`.
- **An `api_call` reaches an internal host only when the manifest and the
  operator both allow it** (#1657). The three paths disagreed: a run's
  sidecar skipped the SSRF gate for any host `authorized_uris` named
  literally, so a manifest's author chose which addresses of the operator's
  network a run reached, and a public name made to resolve there passed
  unchecked; the platform proxy skipped it for any
  `EGRESS_ALLOW_INTERNAL_HOSTS` host, including one picked by the agent
  under `allow_all_uris` or by a redirect. One rule now lives in
  `fetchApiCall`: the manifest names the host literally (never
  `allow_all_uris`, a wildcard or a rendered entry) AND the operator of the
  network allows it — `EGRESS_ALLOW_INTERNAL_HOSTS` on the sidecar and the
  platform proxy, always on the local resolver of `appstrate run`, where the
  network is the caller's own. `internalHost` is required: a new caller
  cannot inherit an exemption by omission.
- **The MITM listener connects each upstream request to the address it
  validated** (#1658). It checked the address the SNI host resolved to at
  CONNECT, then let `fetch` resolve the name again: a name answering a public
  address first and an internal one next reached the internal one. Each
  request now goes through `guardedFetch`, which resolves, checks and
  connects to that address, the name kept on `Host` and the TLS identity. A
  host resolving into a blocked range at request time is a 403
  (`target blocked by SSRF policy`); one that no longer resolves, a 502.
- **A credential no HTTP header can carry is refused, never quoted** (#1641).
  A stored or rendered credential holding CR, LF, NUL, another control
  character or a character above U+00FF made `Headers` throw an error quoting
  the value. Every path now checks the value first (`isHttpFieldValue`): the
  platform proxy answers `502 credential_unusable`
  (`Proxy-Status: …; error=proxy_configuration_error`) naming the header
  only, the sidecar a 502 (a caller's own invalid header a 400), the CLI
  `RESOLVER_HEADER_INVALID`, the MITM listener a fixed 403. The proxy route
  logs an unexpected error's name only; the MITM listener answers any
  unexpected throw with a fixed 500, never serves the runtime's development
  error page, emits error classes instead of messages, and its events name
  the path before login substitution, without the query.
- **The target host an `api_call` message names is read from the target
  template** (#1641). Messages show the template's host with `{{field}}` in
  place of each rendered part (`<templated>` when it does not parse); a
  literal host is shown as written. Redirect hops keep the value scrub.
- **A process-mode sidecar binds loopback only** (#1641). Its MCP server and
  the agent's forward proxy listened on every interface; the process
  orchestrator now sets the sidecar env `LISTEN_HOST=127.0.0.1` and probes
  its ports there. Container and VM sidecars keep binding all interfaces.
- **`/upstream-success` resets a streak only while the run can still reach
  the connection** (#1641). The reset is one UPDATE scoped by integration,
  space and the run actor's own-or-shared access; a run with no actor, or
  whose actor lost access, resets nothing.
- **The CLI's `api_call` hop to the platform applies the same caller-header
  rule as every other path** (#1641). The agent's `Host`, hop-by-hop,
  `Connection`-named and `Content-Length` headers no longer ride on the CLI's
  request to `/api/credential-proxy/proxy` beside its bearer token; a streamed
  `{ fromFile }` upload always carries its real size, and the transport hints
  (`X-Stream-Request`, `X-Stream-Response`, `X-Max-Response-Size`) are set by
  the CLI, never by the agent.
- **An `api_call` tells the caller's input apart from the credential**
  (#1641). The sidecar, like the platform proxy, looks for unresolved
  placeholders in the template, so a `{{word}}` inside a credential value is
  no longer named in a 400. The platform proxy answers a caller header value
  that is no HTTP field value `400 invalid_request` (was
  `502 credential_unusable`) and no longer forwards the caller's `X-Org-Id`
  upstream. A streamed body's `Content-Length` never comes from a caller
  header.
- **The MITM listener applies the host-bound credential rule to its replay
  too** (#1641). A request replayed after a credential refresh or a
  `connect.tool` re-login is checked like the first attempt: a credential
  whose auth leaves the host to the caller is never injected.
- **BREAKING (API): `api_call` forwards only end-to-end caller headers**
  (#1641). The shared
  outbound engine drops, on every path (platform proxy, sidecar, CLI), a
  caller's `Host`, the RFC 9110 connection-specific headers (`Connection`,
  `Keep-Alive`, `Proxy-Connection`, `TE`, `Trailer`, `Transfer-Encoding`,
  `Upgrade`, and any header `Connection` names, except the credential),
  `Proxy-Authorization`/`Proxy-Authenticate`, and `Content-Length`. The
  upstream's virtual host follows the target URL; the request framing is the
  one fetch computes, and a streamed upload is sent with the length of the
  platform request that carries it, else chunked.
- **The SSRF blocklist judges IPv4 addresses embedded in NAT64 and 6to4 IPv6
  addresses** (#1641): `64:ff9b::/96` and `2002::/16` are checked against the
  IPv4 blocklist like IPv4-mapped ones; the local-use `64:ff9b:1::/48` prefix
  is blocked. The SIIT IPv4-translated form `::ffff:0:0:0/96` is judged as its
  IPv4, and site-local `fec0::/10`, multicast `ff00::/8` and an IPv6
  literal that does not expand to eight groups are blocked.
- **BREAKING: an auth whose credential the proxy injects must name its
  hosts** (#1641). Manifest writes and imports refuse, on such an auth,
  `allow_all_uris`, no `authorized_uris`, or an entry that leaves the host to
  the caller; the platform proxy, the sidecar, its MITM egress and
  `appstrate run` refuse the same calls. One parser
  (`parseAuthorizedUriPattern`) reads an entry for this rule, the URL matcher,
  the runner egress policy and the literal-host pin that skips the SSRF gate.
  An entry is malformed when its authority (after `scheme://`, up to the
  first `/`) is empty, is not spelled as WHATWG serialises it (only case and
  a default port may differ), or holds `%`, `\`, `@`, `?`, `#`, whitespace, a
  control or non-ASCII character (`https://%2A%2A\**`, `https://@x:y@**/**`):
  it matches, grants and pins nothing, and counts as leaving the host to the
  caller. Otherwise an entry names its host only with a literal scheme, a
  non-empty host and no wildcard in its last two labels (not `https://**`,
  `https://*.com./**`, `**://…`), nor anywhere in an IP literal or an
  IPv4-shaped host, whose last label is numeric (not `https://[::**/**`,
  `https://*.0.1/**`, which matches `https://0x2d210001/`); a public suffix
  (`https://*.co.uk/**`) is not detected. List the hosts instead.
- **An `authorized_uris` scheme glob matches scheme characters only**
  (#1641): `**://api.example.com/**` no longer matches a URL on another host
  whose query holds `://api.example.com/`.
- **BREAKING (API): an `api_call` whose auth declares no `authorized_uris`
  and not `allow_all_uris` is refused on every path** (#1641). The sidecar used to
  relay it anywhere the SSRF gate allowed; the platform proxy answers
  `403 unauthorized_target`. An empty authorized set authorizes nothing (AFPS
  §7.9).
- **BREAKING (API): the credential proxy authorizes a call against the
  published integration manifest** (#1641). A call naming a run (`X-Run-Id`) reads the version that
  run froze at kickoff; any other call reads the `latest` published version,
  never the editable draft. An integration that was never published is
  refused: publish it before calling it through the proxy (`appstrate run`
  without `--report` included).
- **OAuth client secrets and upstream session cookies no longer sit in
  plaintext in Redis** (#1641). The OAuth connect state stores only the client
  reference, re-resolved at the callback like token refresh does; the
  credential-proxy cookie jar is encrypted with the connection-credential
  keyring. A connect started before the deploy fails at its callback and must
  be retried; a cookie jar written before it reads as empty.

## [1.0.0-beta.64] - 2026-09-30

### Operators

- **Two one-off scripts run before the drizzle batch, with the app container
  stopped** (`docker stop` — a Coolify stop takes the whole compose down,
  Postgres included, and prunes the images). From the release checkout, with
  the platform env loaded (`set -a && . ./.env && set +a`):
  1. `docker stop` the app container;
  2. `pg_dump` the platform database — the only rollback, so after the stop;
  3. `bun scripts/migration/0033-unshare-space-access-loss.ts --apply` — a dry
     run without `--apply`; refuses an empty `DATABASE_URL`;
  4. `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v ran_0033=1 -f scripts/migration/0032-connection-sets.sql`
     — PostgreSQL 16+, a UTF8 database; refuses without `-v ran_0033=1`;
     every "after" count must read 0;
  5. deploy: drizzle `0077` applies at boot and refuses the batch when a
     skipped `0032` left a scalar override or snapshot, or a duplicate label;
     schedule jobs held in Redis need no rewrite;
  6. reopen.

  `0033` unshares connections whose owner lost their space before the deploy;
  `0032` turns stored connection choices into sets, drops outranked schedule
  overrides, freezes the old fallback's shared picks as member pins and
  normalizes then deduplicates labels. Details: each file's header and its
  "Detail —" section in `scripts/migration/README.md`.

- **Deploy the platform and the runtime images (`appstrate-pi` /
  `appstrate-sidecar`) at the same version.** The internal credential routes
  now require the `connection_id` of a run-bound connection, which only this
  release's sidecar sends: an older sidecar gets `400` and its integration
  tools fail. Docker-mode dev hosts rebuild with `bun run docker:build:runtime`;
  Firecracker hosts must run the kernel and rootfs published with this release.
- **Before the window, find who loses an implicit shared connection** (the
  fallback now binds only the actor's own, see `### Changed`):
  - end-users own no member pins, so the freeze skips them: the standalone
    query at the end of `0032` lists the (space, agent, integration) triples
    whose end-user runs will answer `409 must_choose_connection` until the API
    caller passes `connection_overrides` or an admin pins a connection;
  - a space that blocks personal connections (`block_user_connections`) so
    that members fall through to an admin's shared connection must make it the
    org default (`PUT /api/integrations/{packageId}/default`).
- **Run `bun scripts/migration/0034-integration-url-allowlists.ts --apply`
  just before the deploy** (env loaded, it decrypts): it adds `api_url`
  (`https://<account_name>.api-us1.com`) to ActiveCampaign connections without
  one, which the running release ignores, and lists every ActiveCampaign,
  WordPress, WooCommerce and Webhooks connection whose URL field will have its
  calls refused (exit 1 while any remains: its owner fixes the URL, an
  ActiveCampaign account outside `api-us1.com` its `api_url`). Re-run the dry
  run after the deploy.

### Added

- **An agent can use several connections of one integration in a single run**
  — two SSH hosts, two mailboxes, up to 10 per declared integration. The tools
  do not change: when a namespace receives several connections, the sidecar
  adds a required `connection` parameter (an enum of their labels) to each of
  its tools and strips it before forwarding; a namespace with one connection is
  advertised as before. A tool declaring its own `connection` property fails
  the sidecar boot with `connection_param_conflict`. Each bound connection gets
  its own runner, credential, `api_call` cookie jar and `401` state. A set is
  spawned whole or not at all (`integration_dropped` reasons `no_delivery`,
  `bound_set_incomplete`). Under the `process` runner adapter, a connection
  declaring a `delivery.files` path another connection of the run already
  holds refuses to spawn, so an integration with a fixed file path (SSH's
  `/run/secrets/ssh_key`) binds several connections only under the `docker`
  runner adapter. A remote run (`POST /api/runs/remote`) binding
  several connections to one integration is refused with
  `409 agent_not_ready`.
- **`GET /api/me/connections/{connectionId}/delete-impact`** lists the
  caller's own member pins and schedules a delete would rewrite, `disables`
  marking the schedules it would disable; the delete confirmation shows them.

- **The chat shows the model's reasoning phase instead of a blank bubble**
  (#1601). The thinking dots disappeared as soon as the model started
  reasoning and nothing replaced them, so a reasoning model left an empty
  bubble until its first word: 3.2 s with a 3 s reasoning mock in Chromium,
  67 ms now. Each run of reasoning renders as a collapsed « Réflexion… » row
  with the dots while it is the tail of a running turn, then settles to
  « Réflexion » once text or a tool call follows, or once the turn is stopped,
  fails or is reloaded. The row expands to the reasoning as plain text. Models
  that emit no reasoning keep the dots, then the answer, as before.

### Changed

- **BREAKING (API): an integration binds a SET of connections.** Every field
  naming the connections bound to an integration is an array — one pick is a
  one-element array, a bare string is refused. Fields naming ONE connection
  stay scalar (a `409` item's `connection_id`, a `GET /api/me/connections`
  entry).
  - `connection_overrides` is `{ "@scope/integration": ["<id>", …] }`, 1 to 10
    distinct uuids (`400` otherwise), on agent runs, inline runs
    (+ `/validate`), schedules and the MCP `run_and_wait` tool, and in run and
    schedule responses.
  - A run's `connections_used` has one entry per bound connection, so
    `integration_id` may repeat.
  - Member pins (`PUT /api/me/integration-pins`), admin pins
    (`PUT /api/integrations/{packageId}/pins/{agentPackageId}`) and org
    defaults (`PUT /api/integrations/{packageId}/default`) take and return
    `connection_ids` instead of `connection_id`, and no longer carry
    `auth_key`. A write replaces the whole set; `DELETE` clears it.
  - Connection readiness (`integrations[].resolution`):
    `resolved_connection_id`, `admin_pinned_connection_id`,
    `member_pinned_connection_id` and `org_default_connection_id` become
    `…_connection_ids`; `resolved_owned_by_actor` is removed.
  - `GET /internal/integration-credentials/{scope}/{name}` and `/refresh`
    require `?connection_id=`, one the run bound (`400 connection_not_in_run`).
  - `@appstrate/core` and `@appstrate/afps-runtime` change their public types
    with it; see their `CHANGELOG.md`.
- **BREAKING (API): a connection label is required and unique per (space,
  integration)** across owners, compared verbatim: it is how a tool call
  addresses a connection.
  `PATCH /api/integrations/{packageId}/connections/{connectionId}` refuses a
  taken `label` with `409 connection_label_taken`, and with `400` one that is
  null, empty, padded with whitespace, or holds a control, invisible or
  bidirectional-override character (it reaches the model verbatim). A new
  connection takes its account id or the connect flow's hint, sanitized, else
  `Connexion N`, suffixed ` (2)`, ` (3)`… when taken, within 80 UTF-16 code
  units; a reconnect keeps it.
- **BREAKING (API): deleting a connection an admin pin or org default names is
  refused** with `409 connection_pinned`, like unsharing it, whether directly
  or by deleting the OAuth client that minted it. Either delete drops the
  connection from its owner's member pins and schedule overrides in the same
  transaction; a schedule left with no connection for an integration is
  disabled rather than fall back to another account. Any other set naming it
  fails its next run with `pinned_connection_unavailable` or
  `override_connection_unavailable`.
- **BREAKING (API): a connection serving none of the agent's selected tools is
  refused.** Bound by a pin, an org default or a launch override on such an
  auth, it answers `auth_serves_no_selected_tool` (with its `connection_id`) at
  kickoff, in readiness and at an enabled schedule's write; the fallback never
  picks one. An agent whose own `integrations_configuration.<id>.auth_key`
  names such an auth gets the new `auth_key_serves_no_selected_tool` (with
  `required_auth_key`, no `connection_id`, no connect offer) where it got
  `auth_key_mismatch` or `not_connected`; publishing or importing it is a
  `400`.
- **BREAKING: the fallback binds only the actor's single own connection**, on
  a serving auth, healthy or not (`needs_reconnection` rather than a silent
  switch). It used to bind the one healthy connection the actor reached, a
  colleague's shared one included, so an end-user could run on an employee's
  account. No own connection while shared ones exist, or several, is
  `409 must_choose_connection` for members and end-users alike: a shared
  connection binds only through an explicit pick. `candidate_connections[]`
  lists every connection on a serving auth, each with `needs_reconnection`.
- **BREAKING (API): connection readiness reports the resolver's verdict.**
  `GET /api/agents/{scope}/{name}/connection-readiness` replaces
  `integrations[].resolution.status` with `source` (the cascade layer that
  bound the set or whose set failed) and `error_code` (what the kickoff 409
  would carry), `null` when not applicable. The layers, in unchanged order:
  admin pin → enforced org default → launch override (`run_override` or
  `schedule_override`) → member pin → soft org default → fallback.
- **BREAKING (API): a launch override an admin pin or enforced org default
  outranks is refused, not ignored.** A run's or schedule's
  `connection_overrides` naming a connection outside the governing set is a
  `409 missing_integration_connection` item with the new code
  `override_outranked` — at kickoff, at an enabled schedule's write, and at a
  fire, which records a failed run. A subset of the governing set binds that
  subset.
- **BREAKING: a soft org default binds its whole set or fails**, like an
  enforced one: a member the actor cannot reach fails the run with
  `pinned_connection_unavailable` instead of being skipped for the fallback. A
  member pin or a launch override still beats it.
- **BREAKING (API): an enabled schedule cannot leave its connection choice
  open.** Writing a schedule that is (or stays) enabled resolves it as a fire
  would and answers `409 missing_integration_connection` for
  `must_choose_connection`, `override_connection_unavailable` or (its own
  overrides) `auth_serves_no_selected_tool`; other connection problems are
  still accepted. An actor who could never fire it (no `agents:run` in the
  space, outside the organization, an end-user absent from the space) is a
  `400` on `actor`, so such an enabled schedule cannot be updated until
  disabled or given another actor.
- **BREAKING (API): a schedule running as another member is an org owner or
  admin matter** (#738), from their own user session. Anyone else — a
  `builder`, a custom role, a space admin whose org role is `member`, any API
  key or OAuth / MCP client — gets `403`: on `actor` for naming another
  member, and on any `PATCH` or `DELETE` of a schedule already running as one.
  Such a write names and sees only connections shared in the space
  (`override_connection_unavailable` for any other id) unless it leaves the
  actor and that set unchanged; changing the actor resets the picks.
- **BREAKING (API): a pin or org-default target the caller may not pin is one
  `404`** — unknown, of another space or integration, not shared, or (member
  pin) neither own nor shared (`validatePinTargets`). Some were `400`, which
  told a colleague's private connection id from a made-up one; `400` now only
  refuses the set's shape.
- **BREAKING (API): the credential proxy applies the connection cascade.**
  `/api/credential-proxy/proxy` ignored the run's snapshot and, without
  `X-Connection-Id`, took the first accessible row, a colleague's shared one
  included. With `X-Run-Id` the call must name an in-flight run of the caller
  in this space (`404` unknown, `403` another actor's, `400` finished) and
  reaches only the connections it bound; several need an `X-Connection-Id`
  inside the set (`409 must_choose_connection`, `400 connection_not_in_run`).
  Without it: an enforced org default (`400 connection_not_in_org_default` for
  a name outside it), else the named connection, else a soft default, else the
  caller's single own connection; otherwise `409 must_choose_connection`, and
  `409 pinned_connection_unavailable` / `409 needs_reconnection` as for runs.
  The `401` retry refreshes the connection used, never re-selects. The cookie
  jar is per connection, and `@appstrate/afps-runtime` drops an `api_call`'s
  own `x-run-id` header.
- **BREAKING (CLI): `appstrate run` offers `api_call` only for the tools the
  agent selected** (`@appstrate/runner-pi`'s `buildApiCallExtensionFactory`),
  by the platform's rule: `tools`, else `default_tools`, `"*"` granting all. An
  agent that called an unselected `api_call` remotely must select it.

- **Entering a space costs one query instead of two** (#1601). Every
  space-scoped request, the MCP endpoint and the per-space `/api/spaces/{id}`
  routes looked the space up in the org, then read it again joined to the
  caller's membership. For a caller with an org role and no role preview, that
  second statement already filters on the org, so it is now the only one.
  `GET /api/me/context` also runs its package-access read beside the other
  listings instead of before them. Together, 115 to 150 ms
  off the chat's first visible token in the #1601 benchmark. Responses
  are unchanged, refusals included.
- **A chat turn's MCP handshake sends two requests to the platform, not four**
  (#1601). Each one pays the full pipeline: auth, a Redis rate-limit round
  trip, the space lookups and a server rebuild. The endpoint is stateless, so
  `notifications/initialized` (always a bare `202`) and the client's SSE `GET`
  (always a `405`) are now answered in the chat itself. Measured on the first
  visible token: 34 to 53 ms sooner.
- **A chat turn skips the MCP handshake when its permissions were seen before**
  (#1601). The server instructions and tool descriptors depend only on the
  permission list the turn's bearer carries, so the process caches them per
  list (64 lists at most, 5 minutes each) and opens the MCP client on the
  first tool call instead. On such a turn a broken MCP endpoint no longer fails
  the turn before the model is called: it surfaces as the error of the tool
  call that needed it, and the list leaves the cache, so the next turn
  handshakes up front and fails there, as before. Measured on the first
  visible token: 180 to 201 ms sooner
  (`mcpHandshakeMs` from ~200 ms to ~1 ms). The `chat turn construction` log
  line gains `mcpSurfaceCached`.
- **ActiveCampaign, WordPress, WooCommerce and Webhooks send their credential
  only to the connection's own URL** (#1627, #1628), no longer to any host
  (`allow_all_uris`). ActiveCampaign 1.0.3 adds a required `api_url`; prefer
  `{{api_url}}/…` in new prompts, while `https://{{account_name}}.api-us1.com/…`
  keeps working for accounts on `api-us1.com`. Webhooks admits its exact URL
  only, redirect hops included. A connection whose URL field does not qualify
  is refused when it is created or updated.

### Fixed

- **"Continuer" on the onboarding members step sends the invitation still
  typed in the email field** instead of dropping it; an invalid address shows
  the form's error and a failed invitation keeps the step.
- **The sidecar no longer warns on the expected `502` of a rejected API key.**
  The platform answers it on purpose while it counts the rejection; the report
  is still sent, and a failed OAuth refresh still warns.
- **Tier 0 dev no longer corrupts its PGlite database on a hot reload.**
  `bun --hot` opened a second PGlite on the directory the first still held; the
  instance now lives on `globalThis`, keyed by data directory.
- **A connection an admin pin or org default names says so before the
  refusal**: `locked_by` (`admin_pin` | `org_default` | `null`) on connection
  listings, and the integration page disables unshare and delete with the
  reason. Connection refusals are translated.
- **The credential proxy answers `Cache-Control: no-store`** instead of
  relaying the upstream's, so an HTTP client cannot replay one connection's
  response for another.
- **Deleting a connection from a browser session is audited**, in the
  connection's org, with the schedules the delete disabled.
- **A member who loses access to a space stops sharing their connections
  there.** Leaving or being removed from the organization, losing a space
  membership, a demotion or a space closing left their shared connections
  powering colleagues' runs. The access change now unshares them in the same
  transaction (`unsharedConnectionIds` on `org.member_removed`,
  `org.member_left`, `org.member_role_updated`); a pin or default still naming
  one fails with `pinned_connection_unavailable`. A racing share is refused
  with `409 connection_owner_without_access`. An `integrations:configure`
  holder may unshare a colleague's connection; sharing stays the owner's.
- **`PATCH /api/schedules/{id}` writes only the schedule it checked**: two
  concurrent patches could combine into a schedule running as a member on
  their private connection. It is a compare-and-set on `updated_at`, answering
  `409 schedule_modified_concurrently` when the schedule was written since it
  was read (a patch, a connection delete, a fire disabling it for an actor
  who lost access): reload and retry.
- **A schedule fire runs what the schedule row holds now.** The queue job
  carried a copy of the schedule taken when armed, so a stale job could fire a
  disabled schedule or replay replaced values; it carries only
  `{ scheduleId }`, and a fire skips a deleted or disabled schedule.
- **Runs on an `openai-compatible` model that is not aliased reach
  `/chat/completions` again** (#1600). The agent installed its credential with
  `setRuntimeApiKey`, which leaves Pi's builtin `openai` provider untouched,
  and that provider streams Responses only. So a gateway model's
  `openai-completions` call went out as `POST /responses`, and the sidecar
  refused it with `404 Not an inference endpoint`. Every provider is now
  registered as an overlay, which streams each model with its own api, as the
  chat engine already did. `appstrate run` shared the bug and the fix;
  aliased models and the chat were not affected.
- **The agent's forward proxy logs the runners it refuses** (#1548). It
  answered a runner peer with a 403 and wrote nothing, so the one runner-egress
  refusal missing from the sidecar log was this one; it now logs
  `forward proxy event` (`request-refused` or `tunnel-refused`,
  `reason: "peer-not-allowed"`, the target and the peer address), like the
  integration listeners.
- **The sidecar no longer warns `integration boot wait exceeded` on runs whose
  integrations booted in time** (#1548). The 30 s deadline was never disarmed,
  so every run that outlived it logged the warning operators are told to look
  for when an agent cannot see an integration.
- **Unicode tag characters (U+E0000–U+E007F) are stripped from third-party MCP
  tool descriptors** (`packages/mcp-transport/src/sanitize.ts`). They render
  as nothing yet reach the model, and the hidden-character filter compared
  UTF-16 units, so it could not match these surrogate pairs; it now walks code
  points. Connection labels, which share that filter, refuse and drop them too.
- **An integration's injected session cookie survives the credential proxy**
  (#1613). Delivered in `Cookie`, it was lost from the second call of an
  `X-Session-Id` through `/api/credential-proxy/proxy` on, once the upstream
  had set any cookie. The platform proxy and the sidecar now share one cookie
  jar: a cookie the upstream sets or rotates wins, a deleted one falls back to
  the injected value, and each redirect hop keeps its cookies to its own origin
  unless both hosts are literal `authorized_uris` entries. In-flight proxy
  sessions lose their stored cookies once at deploy.
- **Recreating a package, or republishing a deleted version's number, keeps
  its files** (#1612). When the successor was written before the deferred
  storage purge ran, the purge deleted its bytes: the draft fell back to
  `SKILL.md` + `manifest.json` and the version answered
  `422 version_artifact_unavailable`. The purge now skips a key a live package
  or version claims.
- **`appstrate packages push` on a skill says how to try it** (#1632). It
  printed `appstrate code sync --target claude-user --source draft`, which
  swaps every synced skill for its draft; it now prints
  `claude --plugin-dir '<work folder>'`, which loads the folder as it is for
  one Claude Code session.

### Security

- **The platform credential proxy no longer sends a templated credential to
  any host** (#1624). `/api/credential-proxy/proxy` honoured `allow_all_uris`
  for a call templating a credential (`{{api_key}}`) into its URL, a header or
  its body, so an API-key caller could ship the secret anywhere. Like the
  sidecar and the CLI's local resolver, such a call now needs a matching
  `authorized_uris` entry on the target and every redirect hop, else `403`; the
  sidecar's redirect follower, which skipped that check, now applies it. The
  proxy no longer relays upstream `Set-Cookie`, and no path echoes a templated
  secret in its error messages.
- **Patched transitive `brace-expansion` and `undici` copies** (#1630).

## [1.0.0-beta.63] - 2026-09-26

### Operators

- **Three migrations, applied at boot, no operator script.** `0074_chat_session_skills`
  (the enum `chat_skill_mode` and two `chat_sessions` columns with constant
  defaults) and `0076_space_packages_chat_enforced` (one `space_packages` column
  with a constant default) are shape only. `0075_org_integration_oauth_clients`
  adds `integration_oauth_clients.org_id`, fills it from each row's space and
  makes it `NOT NULL`, then relaxes `space_id` to nullable: every existing client
  stays a space client. No new or renamed environment variable. The platform,
  `PI_IMAGE` and `SIDECAR_IMAGE` move together, as always.
- **Boot log lines renamed** (#1129). A failed orchestrator handshake logs
  `Container orchestrator initialize failed — retrying in background`, then
  `Container orchestrator initialize retry failed` once per minute while it
  stays broken. The realtime LISTEN install logs
  `Realtime LISTEN failed — retrying in background` (formerly
  `Could not initialize realtime LISTEN`, still `error`). Alerts keyed on the
  old texts need updating.
- **Firecracker hosts**: the guest protocol moves to 4 (#1547). The kernel and
  rootfs published with this release must run with this release's runner daemon.

### Added

- **Skills in the chat: automatic, manual and strict modes per conversation**
  (#1494). Automatic (the default) lists the space's skills and lets the
  assistant load one on demand; manual and strict inject the chosen skills'
  `SKILL.md` in full (5 at most, 64 000 characters shared); strict also removes
  every `skills:*` permission from the turn, so the assistant can neither list,
  read nor attach another skill. The choice is made in the composer and travels
  with the next message: `POST /api/chat` accepts `skill_mode` and
  `pinned_skills` (both or neither), and every chat session DTO carries them.
- **A space can enforce skills on its chat** (#1586). `chat_enforced` on
  `PATCH /api/spaces/{spaceId}/packages/{scope}/{name}` (skills only, gated
  `skills:write` in the space) injects the skill's latest published `SKILL.md`
  in every conversation held there, in every skill mode and whatever the
  member's `skills:*` grants; the member cannot remove it. At most three per
  space, within the chat's skills budget. Enforcing discloses the `SKILL.md` to
  everyone who chats in the space. `GET /api/chat/enforced-skills` names them.
- **MCP `read_skill` tool** (#1586), declared on every connection: a skill's
  `SKILL.md`, its file list and the version served, or one of its files with
  `path`. With `skills:read` it serves what `GET /api/packages/{scope}/{name}/files`
  serves (the draft to an author, else the latest published version). A skill a
  chat turn injected — enforced or chosen, in any skill mode — is readable by
  that turn's own bearer even without `skills:*`: at the published version
  injected, or the draft only while unchanged since injection (409
  `injected_draft_changed` after an edit), in the turn's space, and while the
  caller still holds `chat:write` there. Switching the skill off or withdrawing
  `skills:read` mid-turn does not cut it off for the rest of that turn — its
  `SKILL.md` is already in context. REST permissions are unchanged. Refusals
  carry the REST status and problem body (403 without `skills:read`, else 404).

- **Integration OAuth clients can be registered once for the whole
  organization** (#1264). `/api/org-integrations/{scope}/{name}/...` (list,
  register, rotate, delete, set default; `org-integrations:configure`, owner and
  admin, session-only) manages org-level clients that every space inherits;
  connect resolves space > org > system.
  `POST /api/integrations/{packageId}/oauth-clients/{clientId}/promote`
  (`integrations:configure` and `org-integrations:configure`) moves a space
  client to the org without re-entering its secret; its connections keep
  working. Deleting an org client deletes the connections it minted in every
  space of the org. Auto-provisioned (DCR/CIMD) clients stay per space.
  Limitation: a space that had chosen the system client over its own clients
  inherits the org default once the org flags one.

### Changed

- **BREAKING (API): a space's integration OAuth client routes return and
  accept only that space's clients and the default it inherits** (#1264).
  `GET /api/integrations/{packageId}/auths/{authKey}/clients` lists the space's
  own clients plus the one inherited default (org or system), no other org or
  system client, and is reachable with `integrations:read` (API keys included).
  `PUT …/auths/{authKey}/default-client` answers `400` for a system client that
  is not the inherited default. `PUT`/`DELETE …/oauth-clients/{clientId}` answer
  `404` when the client does not belong to `{packageId}`.
  `IntegrationOAuthClient.spaceId` is nullable (`null` = org client), and a
  client descriptor's `source` gains `"org"`.

- **"latest" now comes from a signed channel manifest, not the GitHub Releases
  API** (#1271). `appstrate self-update`, the dev CLI's `runner install` /
  `runner update` daemon download, and `scripts/bootstrap.sh` /
  `scripts/bootstrap-runner.sh` (when `APPSTRATE_VERSION` is `latest` or left
  unrendered) read `https://get.appstrate.dev/channels/latest.json`
  (`{ schema: 1, channel: "latest", tag: "v…" }`) and its `.minisig`, verified
  against the pinned release key before the body is parsed. No GitHub API call,
  so no 60 req/h rate limit. Behaviour changes: an unpinned `self-update` now
  needs minisign even when the CLI is already up to date;
  `APPSTRATE_SKIP_VERIFY=1` together with `latest` is refused — pin a version;
  `publish-installer.yml` only moves the root installers and the manifest
  forward by SemVer, so re-publishing an older release no longer rolls them
  back.

- **`appstrate code sync` prints each entry's version** (#1590): `+ <slug> <v>`
  for a new entry, `~ <slug> <before> → <after>` when the version moved
  (`~ <slug> <v>` when only the content did), `- <slug> <v>` for a removed one,
  under `--dry-run` as after a real sync. `--print-path` output and every
  materialized file are unchanged.

### Fixed

- **A chat turn error shows its own sentence again** (#1582). Out of credits,
  blocked subscription, a connection to reconnect, rate limiting and an org
  being deleted each get their own message instead of the generic « La
  génération a échoué » ; a billing refusal points a billing manager to the
  billing page and tells anyone else to contact an administrator, and offers no
  Retry.
- **`/health` recovers after a failed boot handshake with the run backend**
  (#1129). A transient failure of the orchestrator's `initialize()` (an image
  pull, a socket proxy or runner daemon not up yet) pinned `checks.agents` to
  `degraded` — and the container `unhealthy` — for the life of the process; it
  is now retried in the background and `/health` turns `healthy` once it
  succeeds, without a restart. The platform-network probe no longer caches "not
  in Docker" after a daemon 5xx or transport error.
- **The sidecar exits when its forward proxy cannot bind its port** (#1587),
  so the run fails fast instead of starting an agent whose `HTTP_PROXY` points
  at nothing.
- **The MITM egress listener honours the CONNECT port** (#1588). It checked
  the SNI against port 443 and always forwarded to `:443`, so a `delivery.http`
  runner asking for `host:8443` was answered by `host:443`, and an integration
  declaring a non-443 port could not work. The SNI is now checked at the
  CONNECT port and the request goes to that port.
- **Local integration runners inside Firecracker guests are bound by their
  connection's egress allowlist** (#1547). Every runner ran on one shared uid
  with direct egress, so the sidecar could not tell runners apart and let any of
  them through. Each runner now gets its own uid, is attributed by the kernel
  socket owner, has loopback-only egress (its DNS steered to the sidecar), and
  cannot reach another runner's listeners or MITM servers. Docker mode is
  unchanged apart from the MITM inner servers moving to unix sockets.
- **Runs on an aliased model backed by the OpenCode Go provider no longer fail
  with `400 MissingSessionID`** (#1583). The sidecar now re-originates an aliased
  call through the backing's pi-ai provider, so provider-level headers such as
  `x-opencode-session` reach the upstream call. A deployment that set
  `"aliased": false` on its system model in `SYSTEM_PROVIDER_KEYS` as a
  workaround can restore the alias, which keeps the backing hidden from the
  agent container.

## [1.0.0-beta.62] - 2026-09-25

### Added

- **`generation_setting_dropped` — a run's log now says when a stored
  generation setting was ignored** (#1571). A schedule's override or a space
  default (`temperature`, `reasoning_level`) that the run's model
  refuses (the setting, that value, or a temperature alongside reasoning) is
  still dropped for that run rather than refused, but it no longer lives only in
  server logs: one `warn` run log per setting, next to `integration_dropped`,
  carrying `setting`, `value`, `model` and `reason: "refused_by_model"`.
- **`appstrate code sync` installs the pinned space's agents as Claude Code
  commands** (#1268). Each agent active in the pinned space becomes
  `/appstrate:run-<agent>` in the plugin: Claude builds the input from your
  request, uploads local files and launches the agent with the plugin MCP
  server's `run_and_wait`, whose permission prompt shows the input first. The
  command follows the space's prompted / prefilled / locked fields, never
  writes a stored value, and pins the agent's version. Needs `agents:run`,
  `runs:read` (or `runs:read-all`) and `mcp:invoke` in that space. Plugin
  target only; no server change.
- **The conformance monitor now probes the provider API of seven
  credential-only integrations without a credential** (`auth-reject`, tier
  `mcp`). A 401 alone proves little — most providers answer 401 with or
  without the header, and some authenticate before routing — so each
  `AUTH_PROBES` endpoint gets three requests: an invalid credential rendered
  through the manifest's own `delivery.http`, the same on a sibling path that
  cannot exist, and none at all. The probe must refuse the credential (a
  404/410 or an accepted invalid credential fails the run), and its answer must
  differ from the no-credential answer — otherwise the provider never read the
  header the manifest declares, and the run fails. A sibling path answering 404
  verifies the path too; when it answers 401 the report says only the host was
  verified. New probes: brevo, fathom, firecrawl, shortcut, twilio (stripe and
  google-calendar gain the credential-free half). The run also names the
  credential-only integrations whose API nothing probes.
- **`identity-source` conformance check** (every tier, WARN): an `oauth2` auth
  declaring none of `identity_claims`, `userinfo_endpoint` or `issuer` resolves
  every connection to accountId `"default"` unless its token response happens
  to carry `email`/`sub`. Nine shipped integrations are in that state today:
  dropbox, dynamics365, hubspot, linear, mailchimp, monday, notion,
  quickbooks-online, youtube.
- **`GET /api/models` names each model's Pi registry provider, `pi_provider`**
  (#1549) — always present: the key of the provider in Pi's model registry that
  describes the model (`moonshotai` for `moonshot`, `openai-codex` for `codex`).
  A client builds the model's record (limits, request dialect) from
  `pi_provider` + `modelId`. `null` for a gateway (`openai-compatible`,
  `anthropic-compatible`) and for a managed alias, whose binding stays hidden.
- **The provider registry says which providers are searched live,
  `live_model_search`** (#1549) — `true` for OpenRouter alone: its models are
  searched on `GET /api/models/openrouter` and any id it serves is accepted,
  where every other named provider takes only the ids of its `models`.
- **`/api/llm-proxy/openai-responses/v1/responses`** (#1549) — the LLM proxy
  routes the OpenAI Responses API (`openai`, `xai`), metered like the other
  shapes. It forces `store: false` and refuses with a `400` naming the field
  what it cannot meter: `background`, `previous_response_id`, `conversation`,
  `prompt`, a `service_tier` other than `auto`/`default`, and any tool the
  vendor executes (only `function` and `custom` tools pass).
- **`@appstrate/gmail` 1.1.4 and `@appstrate/gmail-mcp` 2.3.3 declare
  `issuer: https://accounts.google.com`**, like the other Google integrations.
  Their explicit endpoints still win; the issuer lets the conformance monitor
  verify them against Google's published metadata, which it reported as
  UNVERIFIED until now.
- **`build:system-packages` (and its `--check`, in `bun run check`) fails on a
  system package whose `schema_version` is not `AFPS_SCHEMA_VERSION`** (#1544).
  Reading accepts any `0.x` on purpose, so nothing noticed the reference
  manifests staying at `0.1`; the build lists every offender in one pass and
  fails before touching `system-packages/`.

### Changed

- **Operator-visible log and error text changed** (#1571) — update any alert
  or grep keyed on the old wording:
  - the error log `Sidecar exited before run completed` and the debug log
    `Sidecar exit watcher errored` are gone. An agent run's launcher reports
    the sidecar's exit code and log tail as
    `Sidecar exited while the run was in progress`; a connect run whose sidecar
    dies before printing a result logs
    `connect-run: sidecar exited without emitting a result` with `connectId`,
    `exitCode` and the last 30 log lines, and its error now names the exit
    code (`connect-run: sidecar exited with code N without emitting a result`);
  - the internal credentials-refresh `502` now reads
    `N/M upstream rejections since the connection was last (re)connected before it is flagged`
    (was `N/M consecutive rejections before the connection is flagged`) — the
    count was never a streak;
  - the server `warn`
    `Stored generation settings refused by the model, dropped for this scheduled run`
    now ends `dropped for this run`, and also covers space defaults;
  - `failed to append dropped-integration run log` is now
    `failed to append drop marker run log`;
  - a run the stall watchdog stops now always fails with the watchdog's own
    error (`Runner stopped reporting — …` or `Run never started executing — …`,
    visible to users and webhooks), never `Agent container exited with code N`
    from a lost race; the launcher no longer logs
    `Agent container exited non-zero` or a sidecar crash for such a run;
  - the run abort signal now also carries watchdog stops (still on the
    `runs:cancel` channel), so a non-owning replica logs its cross-instance
    abort for watchdog sweeps too, and its messages are renamed:
    `Aborting run via cross-instance cancel` →
    `Aborting run on a cross-instance stop request`,
    `Failed to publish run cancel after retries` →
    `Failed to publish run abort after retries`,
    `Retrying run cancel publish` → `Retrying run abort publish`.

- **BREAKING (operators): every run on an API-key model is served through the
  platform's metered LLM proxy, like chat** (#1568). A run whose model is a
  `SYSTEM_PROVIDER_KEYS` preset or an organization's own API-key credential
  now reaches its model through `/internal/llm-proxy/<api>/…`, authenticated by
  the run token: the sidecar receives the proxy route instead of a provider key,
  the proxy serves the run's own model whatever the request names, and the same
  request guards apply as on `/api/llm-proxy`. Usage is metered per request
  from the provider's response, on `llm_usage` proxy rows attributed to the run
  (`credential_source` `system` or `org`); such a run no longer writes a
  `runner` row. An organization-credential run's cost is therefore priced per
  request, price tiers included, rather than from the runner's aggregate at the
  base rate. Only an OAuth-subscription run (claude-code, codex) keeps the
  sidecar's bearer swap and its `runner` row. New nullable columns
  `runs.model_id` (migration `0072`), the model a platform run launched with,
  and `runs.inference_route` (migration `0073`, `proxy` | `sidecar`), who
  serves its inference; a NULL route keeps the runner ledger row and is refused
  by the proxy.
  Operators:
  - drain active runs (let them finish or cancel them) before deploying: a run
    in flight across the upgrade has no route, so the new proxy gate refuses
    its model calls;
  - boot now fails when a module registers an `api_key` model provider whose
    API shape the proxy does not serve (served: `openai-completions`,
    `openai-responses`, `anthropic-messages`, `mistral-conversations`);
  - the inference of these runs now depends on the API being up: a restart
    refuses new calls and graceful shutdown waits for open streams (and their
    metering) within its existing drain window; the agent's retry policy covers
    a short restart;
  - the request body of these calls is capped by
    `LLM_PROXY_LIMITS.max_request_bytes` (default 10 MiB) alone, not by
    `API_BODY_LIMIT_BYTES`;
  - a model on a private or local endpoint (Ollama, a LAN vLLM) is now dialed
    from the API process, not from the run's sidecar: its host must resolve and
    be reachable from the API's own network (`localhost` is the API's
    loopback), and still needs `EGRESS_ALLOW_INTERNAL_HOSTS`. The launch-time
    check is literal (no DNS lookup): a host that only resolves to a blocked
    range is refused by the proxy on the run's first model call. The same
    holds for any model endpoint: one reachable only from the runner network
    must now be reachable from the API process;
  - these runs' model calls count against the per-run `/internal/*` rate
    limit (200 requests per minute per run token), shared with the run's
    other internal calls;
  - the sidecar's `api_key` LLM mode is gone (`PI_API_KEY` and `PI_PLACEHOLDER`
    are no longer read; a sidecar serves `platform` or `oauth` only), so the
    API, `PI_IMAGE`, `SIDECAR_IMAGE` and the Firecracker runner daemon must be
    deployed together.

- **Run-scoped secrets are never in the environment of the process that runs
  the agent.** The agent image's first process is now `runtime-pi/launcher.ts`
  (Docker ENTRYPOINT and Firecracker guest argv): it starts the entrypoint
  without the sink credentials, `SIDECAR_URL` and `SIDECAR_AUTH_TOKEN` and
  hands them over on the entrypoint's stdin; the process orchestrator does the
  same handover itself. Both the launcher and the entrypoint set
  `prctl(PR_SET_DUMPABLE, 0)` first, so no other process of the agent uid can
  read their `/proc/<pid>/environ`, `mem` or `fd`, and they exit rather than run
  the agent without it. The entrypoint refuses to start with any of these keys
  in its environment. The secrets live only in that process's memory, and the
  code it runs comes only from the read-only runtime image: `/runtime` (bundle,
  `node_modules`, transpiler cache) is root-owned and not writable by the agent
  uid, and the entrypoint's working directory is that read-only tree, so the
  agent cannot load code into the process that holds the secrets. The launcher,
  as PID 1, reaps orphaned processes. The `prctl` flag is Linux-only: the
  process orchestrator on a macOS dev host isolates nothing, as before.
- **The sidecar's forward proxy exempts only the platform API endpoint (host
  and port) from the egress policy.** Any other port on the platform host goes
  through the same internal-range policy as every other destination, including
  the upstream-proxy routing; a platform URL without a port matches its
  scheme's default port. In local dev, an agent that reached another service on
  `host.docker.internal` through the proxy now gets 403, and
  `EGRESS_ALLOW_INTERNAL_HOSTS` does not change that — the agent's forward
  proxy never reads it. That variable covers the sidecar's own egress to an OAuth
  subscription's `/llm` upstream and to remote MCP servers, so an internal service meant for the agent is
  declared as a remote MCP integration with its host in
  `EGRESS_ALLOW_INTERNAL_HOSTS`. Integration runners never use this proxy.
- **BREAKING (operators): one run topology — every run boots its sidecar.**
  The agent container gets a placeholder credential and the restricted
  network, like every run: inference goes through the sidecar's `/llm` proxy
  (`MODEL_BASE_URL`), and every other outbound request through its forward
  proxy, under the egress policy every run already had (`HTTP_PROXY`, the
  internal-range blocklist, `EGRESS_ALLOW_INTERNAL_HOSTS`). Runs that used to
  start without a sidecar now start one more container.
  **Operators with a model on a private or local endpoint** (Ollama on
  `localhost`, `host.docker.internal`, a LAN vLLM): list its host in
  `EGRESS_ALLOW_INTERNAL_HOSTS`. A run whose model base URL targets a blocked
  range fails before provisioning, with an error naming the variable.
  The agent image refuses to boot without `SIDECAR_URL` and
  `SIDECAR_AUTH_TOKEN`, and the agent env no longer carries `OUTPUT_SCHEMA`
  (the sidecar's `output` tool has its own copy); the platform, `PI_IMAGE` and
  `SIDECAR_IMAGE` ship together as usual. The `appstrate.run.container_spawn`
  metric drops its `sidecar` attribute, which is now constant.
  **Firecracker operators**: every VM is sized with its sidecar — agent memory
  plus 512 MiB (256 MiB sidecar, 256 MiB kernel/init/overlay), agent vCPUs plus
  1, between 2 and 8. The runner protocol moves to `2` (the boundary request
  takes `{ runId }` alone) and the guest protocol to `3` (the config drive drops
  `agent.unrestricted_egress` and `sidecar.enabled`). Upgrade the platform, the
  `appstrate-runner` daemon and the guest artifacts together; a platform and a
  daemon on different runner protocols refuse each other at `initialize`.

- **BREAKING (operators): MinIO runs from `cgr.dev/chainguard/minio`, as uid
  65532 — an existing MinIO volume must be re-owned before the upgrade.**
  MinIO's own registries (`quay.io/minio/*`, Docker Hub `minio/*`) now refuse
  anonymous pulls, which failed every compose file that starts MinIO: CI,
  development tier 3, the self-hosting examples and the production deploy. They
  all pull Chainguard's build instead, pinned by digest (MinIO
  `RELEASE.2026-09-22T19-25-18Z`); the bucket-init containers reuse it for `mc`.
  It runs as uid 65532, and a volume the previous image wrote holds root-owned
  files: started on one, MinIO crash-loops with
  `FATAL Unable to initialize backend: Unable to write to the backend`. A fresh
  install needs nothing.
  **Operators**, once per existing MinIO volume — production `<uuid>_miniodata`,
  self-hosting `<project>_miniodata`, development `appstrate-dev_miniodata` —
  run the commands in `deploy/README.md` (production) or
  `examples/self-hosting/README.md`, "Data Persistence" (self-hosting and
  development), which carry the pinned image:
  1. Stop the stack (production: stop the application in Coolify).
  2. **Snapshot the volume. This is a forward-only MinIO upgrade**: production
     moves from `quay.io/minio/minio:latest` — whichever release the host last
     pulled — to `RELEASE.2026-09-22T19-25-18Z`, nothing guarantees an older
     MinIO reopens a backend a newer one has written, and the previous image
     can no longer be pulled anonymously.
  3. Re-own it: `chown -R 65532:65532` on the volume, as root.
  4. Deploy. `appstrate-minio` reports healthy and serves the objects already
     stored; skipping step 3 fails loudly with the error above, not silently.
- **BREAKING (integrations): a local integration runner can reach only what its
  connection's `authorized_uris` grant** (#1458). Every sidecar listener
  enforces it: the CONNECT listener by `host:port` and by the TLS SNI inside
  the tunnel (a shared CDN front cannot be steered by SNI to a name the list
  does not grant, but the tenant behind a granted front is not bound), the
  transparent plane by SNI / `Host`, the MITM listener per URL (403 instead of
  forwarding un-injected). A pattern without a port grants only its scheme's
  default (443, 80, 22 for ssh); `scheme://**` stays any host, any port. Each
  listener checks which runner is connecting, and the agent's forward proxy
  refuses runners. `mtls` runners now get the bounded CONNECT route. A pattern
  may carry `{$credential.<field>}` in its host and port, rendered per
  connection: the field must be required, templates are refused on `connect`,
  `api_call` and `oauth2` auths, a value outside host/port characters (or only
  dots) drops the pattern, and an empty result denies everything. `@appstrate/ssh` 1.0.1 uses
  `ssh://{$credential.host}:{$credential.port}` (`port` required, IPv4-only
  host). A runner that reached hosts outside its declared list now fails; a
  `uv` runner fetches its dependencies at startup through that egress, so its
  integration must declare the package index or its bundle vendor them. Not
  enforced on the process/Firecracker backend, where runners egress directly.
  **Operators**: run `scripts/migration/0024-verify-egress-allowlist.ts` before
  the deploy (expected 0; it also lists, for review, the third-party local
  runners the lists now bind); tag `afps-shared@0.9.1` at merge.
- **BREAKING (API keys): keys use a checksummed `apst_` format, and every
  existing `ask_` key stops authenticating.** A key is now `apst_` + 30 base62
  characters + a 6-character base62 CRC32 of those 30, so a secret scanner can
  recognise and validate a leaked key offline, and a malformed key is refused
  before any database lookup. Keys are stored hashed and cannot be converted:
  an `ask_` key stops working; create a new `apst_` key. **Every API-key
  client (CI, GitHub Action secrets, MCP clients) fails from the moment of the
  upgrade until a new key, created after it, is swapped in.**
  Run `scripts/migration/0022-revoke-retired-api-keys.sql` after the deploy: it
  revokes the stored `ask_` keys, so Settings → API keys stops listing them. The
  display prefix grows from `ask_` + 4 to `apst_` + 8 characters.
- **BREAKING (CLI): `appstrate packages sync` is now `appstrate code sync`, and
  `--target` is required** (#1559). The command does not mirror AFPS packages:
  it writes the org's skills, and the pinned space's agents as commands, into
  coding-agent tools, so it is named for them and leaves `packages` to `pull`,
  `status`, `push` and `publish`. Same flags otherwise, same on-disk state: a
  machine that synced before keeps its plugin and the skill directories it
  owns. `appstrate packages sync` no longer exists (`unknown command`), and
  there is no default target any more: a bare `appstrate code sync` exits 1
  with a usage line naming the three (`claude-plugin`, `codex`,
  `claude-user`). What users do once:
  - **Claude Code plugin:** the marketplace (`appstrate/claude-plugins`) runs
    the new command from this release on. Claude Code stops re-running a
    changed command in the background until it is accepted again: run
    `claude plugin update appstrate@appstrate` and accept it once.
  - **CLI older than this release:** the marketplace runs a globally installed
    `appstrate` before falling back to `npx`, and an older one does not know
    `code sync`, so the plugin stops refreshing until it is upgraded:
    `appstrate self-update` (curl install) or `npm i -g appstrate@latest`
    (npm install).
  - **Scripts:** a cron or launchd entry running `packages sync` (e.g.
    `--target claude-user`) must be edited to `code sync`, keeping its
    `--target`; one that relied on the default must add
    `--target claude-plugin`.
- **BREAKING (CLI): `appstrate packages pull --version <spec>` is now
  `appstrate packages pull <package>@<spec>`** — the shape `appstrate run` and
  npm already take: `@acme/pdf@1.2.0`, `pdf@latest`, `@acme/pdf@^1.2`. The flag
  never worked in the form most people type (#1516, below), so it is removed,
  not aliased: `--version` after a command is now refused as an unknown option.
  `<package>@draft` pulls the draft explicitly, and is refused to someone who
  cannot write the package instead of falling back to the published version.
- **BREAKING (API): partial updates are served on `PATCH`, and the `PUT`
  spelling of each is removed** (RFC 9110 §9.3.4: `PUT` replaces). Same bodies,
  same `operationId`s, merge semantics (RFC 7396): an absent field is left
  unchanged, `null` clears a nullable one. A `PUT` to these paths now answers
  `404` (`API endpoint not found`). Moved: `/api/schedules/{id}`, `/api/webhooks/{id}`,
  `/api/proxies/{id}`, `/api/models/{id}`, `/api/model-provider-credentials/{id}`,
  `/api/orgs/{orgId}`, `/api/orgs/{orgId}/settings`,
  `/api/spaces/{spaceId}/packages/{scope}/{name}`, the package draft save
  `/api/packages/{agents|skills|mcp-servers|integrations}/{scope}/{name}`,
  `/api/agents/{scope}/{name}/model` (an absent `generation` keeps the stored
  settings) and `/api/orgs/{orgId}/invitations/{invitationId}` (an absent
  `space_assignments` keeps the stored ones). The
  dashboard and the CLI (`packages push`) send `PATCH`. `PUT` stays on routes
  whose body is the whole resource (`…/input-settings`, `…/home`,
  `/api/billing/managers`, the `…/default` pointers, and
  `…/oauth-clients/{clientId}`, whose absent secret is write-only, …).
- **BREAKING (API, CLI): drafts are versioned by `ETag` + `If-Match`, and
  `lock_version` leaves the wire.** The package detail, create, update,
  restore, fork and home-move responses carry the draft version as a strong
  `ETag` and no longer have a `lock_version` field. The draft save
  (`PATCH /api/packages/{type}/{scope}/{name}`) requires `If-Match` with that
  ETag — absent is `428 precondition_required`, stale is `412
precondition_failed` (it was `409 conflict`), and a body still sending
  `lock_version` is a `400` (unknown field). Publishing
  (`POST …/versions`) and restoring take an optional `If-Match` in place of
  the body's `lock_version`. MCP: `invoke_operation` results carry
  `etag`, and the tool takes `if_match`. CLI: `appstrate packages` records
  ETags per working folder; a lock table written by an older CLI is refused as
  invalid, with the steps to rebuild it — delete it, then re-pull or
  `push --force` each folder.
- **BREAKING (API): a run refused for a missing or ambiguous integration
  connection answers `409`, not `412`.** `missing_integration_connection`
  (including its `must_choose_connection` items with `candidate_connections`)
  keeps its code and body on every run door (`POST …/run`, `POST /api/runs/inline`,
  `POST /api/runs/remote`) and through the MCP `run_and_wait` tool. `412` is
  reserved for failed conditional requests (RFC 9110 §15.5.13). Clients should
  branch on `code`.
- **BREAKING (API): chat answers `409 needs_reconnection`, not `401`, when the
  selected model's subscription credential is dead** (`POST /api/chat`). The
  caller's own token is valid, so the response no longer carries a
  `WWW-Authenticate: Bearer error="invalid_token"` challenge that generic 401
  handlers read as "log out".
- **BREAKING (API): chat's capacity refusal (`429 chat_capacity`) is a standard
  problem document**: it carries `retry_after` as every problem does, and
  `instance`/`request_id` are present.
- **BREAKING (LLM proxy): raw callers can no longer request work the vendor
  bills but the proxy cannot meter** (#1549). Each refusal is a
  `400 invalid_request` naming the field. Every shape refuses a
  `cache_control` whose `ttl` is not `5m` (a one-hour write bills 2× input) and
  forwards only the `anthropic-beta` values Pi itself emits, dropping the rest
  and `x-anthropic-beta`. `anthropic-messages` refuses `fallbacks`,
  `inference_geo`, any tool whose `type` is not `custom` (the server-executed
  ones) and a `service_tier` other than `standard_only`. `openai-completions`
  (and `mistral-conversations`, which shares its adapter) refuses OpenRouter's
  `models`, `route`, `provider`, `plugins`, `transforms` and
  `web_search_options`, `store: true`, a non-standard `service_tier` and a
  non-boolean `stream`. The new `openai-responses` shape applies the same rule
  from the start (see Added). Requests built by Pi pass unchanged. A usage
  frame larger than the buffer bound is metered from a bounded skeleton instead
  of being recorded unpriced, and upstream error logs keep the error's type,
  code and first 300 characters of its message only.
- **BREAKING (LLM proxy): `/api/llm-proxy/*` forwards the caller's request
  headers upstream under the run sidecar's policy, replacing its per-wire
  allowlists.** Both proxies now share one rule
  (`@appstrate/connect/llm-request-headers`): every header goes through except
  transport headers, inbound credentials, platform headers (`x-appstrate-*`,
  `appstrate-*`, `X-Org-Id`, `X-Space-Id`, `X-Run-Id`) and client network
  identity (`Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-IP`, every `cf-*`
  header, identity-aware-proxy tokens, request-rewriting overrides), and
  `OpenAI-Organization` / `OpenAI-Project`, which would re-scope a stored key.
  A raw caller's other headers (`user-agent`,
  `x-stainless-*`, vendor headers) now reach the vendor where they were
  dropped before. Provider-specific headers Pi sets are no longer lost, which
  fixes chat with an OpenCode model (`400 MissingSessionID`, the
  `x-opencode-session` header). The `anthropic-beta` filter applies to the
  forwarded headers on every route.
- **BREAKING (API): timestamps named `expiresAt` / `createdAt` are RFC 3339
  strings, and the universal ids and timestamps are spelled camelCase on the
  surfaces that still used snake_case.** The hosted-connect session
  (`POST /api/integrations/{packageId}/auths/{authKey}/connect/session`) returns
  `{ connect_url, expiresAt }`, and each connect offer on a `409
missing_integration_connection` item carries `connect_url`, `expiresAt` and
  `packageId`: `expires_at` (epoch ms) and `package_id` are gone. Also renamed:
  `GET /api/me/context` (`recent_runs[].packageId`, `recent_runs[].runNumber`,
  `agents[].packageId`, `skills[].packageId`), `GET /api/notifications`
  (`data[].createdAt`), the schedule `actor` request field on
  `POST /api/agents/{scope}/{name}/schedules` and `PATCH /api/schedules/{id}`
  (`{ userId }` or `{ endUserId }`; the snake_case keys are refused with a 400) and, with `@appstrate/module-ee`, the billing managers (`userId`,
  `createdAt`). Chat connect cards saved before the upgrade lose
  their integration icon and name; their links had already expired.
- **BREAKING (API): the remaining snake_case ids and timestamps take the
  carve-out casing.** `SpaceAssignment.space_id` is `spaceId` on invitation
  bodies, member bodies and OIDC clients' `signup_space_assignments`; the schema
  is strict, so the old key is a `400`. Also renamed: `ShareTarget` /
  `ShareTargetView` `userId` / `spaceId`, `PackageShare.createdAt`,
  `SpaceSweepResult.spaceId`, and `packageId` on
  `GET /api/integrations/connect/context`. Stored assignments move with
  `scripts/migration/0021` (see the operators entries below).
- **BREAKING (audit): audit payload keys are camelCase** — `after.viewAs` (with
  `orgRole` and `space.spaceId`), `before.revokedSpaceAssignments` on
  `org.member_role_updated`, and the space-role payloads. Rows written before
  the upgrade keep their snake_case keys (`after.view_as`, …) and are not
  rewritten: a reader of the history meets both.
- **BREAKING (API): four more lists use the list envelope**
  (`{ object: "list", data, hasMore }`): a package's versions
  (`GET /api/packages/{type}/{scope}/{name}/versions`), its file index
  (`GET /api/packages/{scope}/{name}/files`), `GET /api/oauth/scopes` and, with
  `@appstrate/module-ee`, `GET /api/billing/managers`. The agent persistence
  response gains `object: "agent_persistence"`.
- **BREAKING (webhooks): the delivery envelope's `created` (Unix seconds) is
  replaced by `timestamp`, an RFC 3339 string** — the Standard Webhooks
  payload field. The `webhook-timestamp` signing header is unchanged (Unix
  seconds, as the spec requires).
- **The sidecar's own `/llm/*` refusals are provider-shaped**
  (`{ "type": "error", "error": { "type", "message" } }`) instead of
  `{ "error": "…" }`, so the agent's model SDK reports the message (LLM proxy
  not configured, blocked base URL, OAuth token failures, oversized body,
  upstream unreachable) rather than an opaque status.
- **Browser clients on `TRUSTED_ORIGINS` can read the API's response headers.**
  CORS now sends `Access-Control-Expose-Headers` for `Link`, `Request-Id`,
  `RateLimit`, `RateLimit-Policy`, `Retry-After`, `ETag`, `Location`,
  `Appstrate-Version`, `Idempotent-Replayed`, `WWW-Authenticate` and the other
  non-safelisted headers the API sets.
- **`Retry-After` is sent with every error that carries `retry_after`**: the
  per-organization run rate limit (`429 org_run_rate_limited`, which only put
  the delay in `detail`), the shutdown refusal (`503 shutting_down`, 5 s) and
  chat's `429 chat_capacity`.
- **Credential provisioning is a platform table, not a manifest declaration**
  (#1528). `_meta["dev.appstrate/provisioning"]` is no longer read; the platform
  mints `@appstrate/ssh`'s `primary` key only for the system package, so the
  400s for provisioning on a non-system package are gone and a copy of the SSH
  manifest is an ordinary custom auth whose `private_key` the user supplies.
  `POST …/connect/fields` still refuses a caller-supplied key for
  `@appstrate/ssh`. `@appstrate/ssh` 1.0.1 drops the now-ignored key.
- **BREAKING (operators): `deploy/docker-compose.yml` declares
  `- MODULES=${MODULES:?}` instead of pinning a default list** (#1528). Set
  `MODULES` on the Coolify resource, or in `.env` for a raw `docker compose`,
  with `@appstrate/module-ee` for the deployment to bill. Unset or empty, a raw
  `docker compose` refuses to start and Coolify documents `${VAR:?}` as
  blocking the deploy, instead of falling back to the code default, which has
  no billing. Production already sets `MODULES` on its resource. See
  `deploy/README.md`.
- **BREAKING (API): bundle export, the file explorer, version download and
  fork answer `422 version_artifact_unavailable` when a published version's
  archive is missing from storage** (#1533). They answered 404 — fork `400` "no
  published version" — which read as an unknown package or version.
- **BREAKING (runs): the finalize contract is explicit.**
  `POST /api/runs/{runId}/events/finalize` requires `status`, and `usage` when
  it is `success`; the API no longer infers a status from `error`. Every
  in-tree runner sends both, but an out-of-tree runner, an older runner image
  or a CLI published before this release (`appstrate run` reporting to an
  instance) gets a `400`.
- **BREAKING (CLI): upgrade the CLI and the server together.** A CLI published
  before this release cannot author packages on it (its draft save is a `PUT`
  carrying `lock_version`, now a `404`), and this CLI cannot author on an older
  server (it sends `PATCH` + `If-Match`).
- **BREAKING (integrations): manifest JSONPaths are strict, on import AND on
  every read of a stored manifest.** `identity_claims` and the
  `connect.login` `jsonpath` selectors and success criteria are parsed with one
  subset (`$`, `.name`, `['name']`, `[0]`, `[-1]`). Forms the previous release
  evaluated fine are refused: a bare claim (`"sub"`), a member name that is not
  an identifier (`$.x-auth-token`), a digit dot segment (`$.data.0`), a
  leading-zero index (`$.data[00]`). Write `$.sub`, `$['x-auth-token']`,
  `$.data[0]`. Because the schema also runs when a stored draft or published
  version is read, an organization's integration holding one of these fails
  every connect and run with `invalid_manifest` from the deploy on, and a
  published version cannot be rewritten: publish a fixed version.
  `scripts/migration/0023-verify-integration-jsonpaths.ts` lists every one,
  and is step 1 of the deploy (see the operators entry
  below). `@appstrate/wrike` 1.0.5 is updated accordingly.
- **BREAKING (credential proxy): the `X-Substitute-Body`, `X-Stream-Request`
  and `X-Stream-Response` flags take `1` or `0` only**; any other value
  (`true`, `yes`, …) is a `400` naming the header.
- **BREAKING (MCP servers): one grammar for exposed tool names** —
  `{namespace}__{body}`, `body` in `[A-Za-z0-9_-]+`, at most 56 characters.
  Upstream case and hyphens are kept, and a name too long or already taken is
  truncated with an 8-hex FNV-1a suffix instead of `tool_N` (the description
  names the upstream tool). Exposed names of such tools change; manifests keep
  referencing upstream names and are unaffected.
- **BREAKING (chat): `POST /api/chat` validates the new message** with the AI
  SDK's `safeValidateUIMessages` and caps it at 256 KB; a malformed or larger
  message is a `400` on `messages`.
- **Bundle signatures: `AFPS_SIGNATURE_POLICY` defaults to `warn`** (was
  `off`). Verification runs only where a bundle is loaded for execution, never
  refuses under `warn`, and skips the image-shipped system packages.
  `AFPS_TRUST_ROOT` is parsed at boot — an invalid value fails boot instead of
  the first run — and the effective policy is logged.
- **Log lines of the sidecar, the agent container and the runner are
  pino-shaped**: numeric `level` on pino's scale (`40` = warn), epoch-ms
  `time`, `msg`. They used to carry a string `level` and an ISO `time`; a
  collector filtering on `level >= 40` now sees their errors.
- **BREAKING (operators): schema migrations and data scripts of this release.**
  Drizzle `0069` widens `run_logs.id`, `llm_usage.id`, `chat_messages.seq` and
  the `chat_sessions` read pointers to `bigint` — it rewrites `run_logs` and
  `llm_usage` under `ACCESS EXCLUSIVE`, so rehearse it on a production dump to
  size the window. `0070` replaces the webhook-deliveries index with a keyset
  one.
  `@appstrate/module-ee` applies its own `0008` (the `llm_usage` id columns of
  its ledger, cursor and floor, to `bigint`) at init. Scripts, in
  `scripts/migration/`, in order: **1. `0023`, `0024` and `0029` BEFORE the
  deploy**, read-only — each must exit 0, and `0020` (#1532: widens custom
  space roles to the reads their actions require) applied while the old image
  still runs (`0023`: every integration draft and
  published version whose JSONPath the release refuses on read is fixed or
  superseded, see the integrations entry above; `0024`: see the egress entry above; `0029`: every org integration
  whose draft or `latest` version declares a camelCase identity claim key is
  fixed, see the identity-claims entry below); inside the deploy window (old
  application stopped, new one not started), `0021`, `0025`, `0027` and
  `0028`, then `0030` (#1549: deletes the org models Pi's registry does not
  offer into a backup file, repoints an org default naming one to a surviving
  model of the same credential or clears it, clears the other references; `.ts`,
  dry run by default, `--apply` to commit), then `0031` (#1568: deletes the
  retired `google-ai` credentials and their org models). Drain active runs
  before stopping the platform (#1568). Before the deploy, with the platform
  env loaded, the new `bun run verify:system-models` must exit 0 — the image
  refuses to boot on a `SYSTEM_PROVIDER_KEYS` model outside Pi's offer, and
  `0030 --apply` refuses to run; on production change `deepseek-v4-flash` →
  `deepseek-flash`, keeping the entry's `id`. It is a pre-deploy step of every
  release from now on: any Pi bump can move the offer.
  Right after the deploy, `0022` and `0026`, and re-run the `0020` dry run: it
  must list 0 rows. `0025`–`0028` are
  one-way against the image: snapshot the database before the window, and roll
  forward (the previous build reads the new spellings as unknown — agent
  launches answer 500).
- **BREAKING (operators): more env values fail boot instead of falling back.**
  A `CHAT_PI_MAX_CONCURRENCY` that is not a positive integer
  (`@appstrate/module-chat`), `MODEL_RETRY_ENABLED` / `MODEL_COMPACTION_ENABLED`
  that are not booleans and a `TOOL_RESULT_BYTE_LIMIT` that is not a positive
  integer (platform and agent container), and a sidecar missing `RUN_TOKEN`,
  `PLATFORM_API_URL` or `PORT`. The CLI's local `appstrate run` now refuses the
  same malformed `MODEL_RETRY_ENABLED` / `MODEL_COMPACTION_ENABLED` /
  `TOOL_RESULT_BYTE_LIMIT` values from the shell; it used to ignore them.
- **BREAKING (API): model generation settings are snake_case** (#1545).
  `reasoningLevel` is `reasoning_level` wherever generation settings travel:
  the run's `generation` / `generation_override`, a schedule's
  `generation_config_override`, `PATCH /api/agents/{scope}/{name}/model`, the
  run-launch and chat bodies, and the space package, whose `generationConfig`
  is now `generation_config`. Model capabilities (`OrgModel.generation`, the
  provider registry's models) carry `reasoning.temperature_compatible`. The
  old names are refused with a `400`. Stored
  settings are rewritten by `scripts/migration/0025` (operators entry above).
  The chat's saved generation preference (`localStorage`
  `appstrate.chat.generation`, `{ reasoningLevel }`) no longer parses and
  resets once to the defaults. A CLI published before this release runs
  `appstrate run <package>` locally without the space's reasoning level:
  release `cli@` with the API.
- **BREAKING (API): Pi's model registry is the model catalog** (#1549). The
  provider registry's `models`, the featured models, an org model's default
  label, limits, capabilities and generation controls, and the price the
  platform bills all come from the model registry pinned with the Pi SDK
  (`@earendil-works/pi-ai`), read locally. A named provider offers exactly the
  records of its Pi provider served over its `apiShape`: creating or rebinding
  an org model (`POST`, `PATCH /api/models`) and the seed refuse any other id
  with a `400` on `modelId`. The gateways (`openai-compatible`, `anthropic-compatible`) and
  OpenRouter's live search still take any id, and an OpenRouter model keeps the
  price read from OpenRouter. A model `cost` may carry `tiers` (a rate set that
  prices the whole request above an input-token threshold — OpenAI's
  long-context rates): the LLM proxy prices each request with them, while a
  run's aggregated usage and a subscription chat turn are priced at the base
  rate. xAI is served over `openai-responses`, which `/api/llm-proxy/*` now
  routes. Registry and org models no longer carry
  `generation.reasoning.native_levels`. Existing `org_models` outside the offer
  are removed by `scripts/migration/0030` (operators entry above).
- **BREAKING (API): `POST /api/model-provider-credentials/test` takes no
  `apiShape`** (#1549): the provider — or the stored credential named by
  `credentialId` — decides what is tested, so the field is refused with a `400`
  like any unknown field, and `providerId` is required.
- **BREAKING (API): `POST /api/models/test` takes no `existing_model_id`**
  (#1549): the probe uses `api_key`, or the stored key of the credential named
  by `credentialId` — the same key the model's would be — so the field is
  refused with a `400` like any unknown field. A built-in credential answers
  `403`.
- **BREAKING (API): a managed alias offers the same reasoning levels whatever
  model backs it** (#1549): `off`, `minimal`, `low`, `medium`, `high` in its
  `generation.reasoning.levels`, validated as such on every surface (runs,
  schedules, space and agent settings, chat); `xhigh` and `max` are refused. A
  run sends the backing model's nearest supported level (Pi's
  `clampThinkingLevel`, the chat's Pi session likewise) — the run's
  `generation` keeps the level chosen. A non-aliased model is unchanged.
- **BREAKING (API): xAI is served over the OpenAI Responses API** (#1549): the
  `xai` provider's `apiShape` is `openai-responses` (was `openai-completions`),
  the only shape Pi records its Grok models on. A client calling the LLM proxy
  for an xAI model uses `/api/llm-proxy/openai-responses/v1/responses`.
- **BREAKING (operators): a `SYSTEM_PROVIDER_KEYS` model outside its provider's
  offer fails boot** (#1549), naming the entry and the model — except on a
  gateway or OpenRouter, which take any id. On production, change
  `deepseek-v4-flash` to `deepseek-flash` before starting the new image (see the
  script order above).
- **`appstrate run` with a model preset takes the limits of the model's Pi
  record** (#1549): the context window and max output of the model the
  platform names through `pi_provider`, unless the org model overrides them.
  A preset no longer falls back to a 200k context window and 8192 output
  tokens.
- **BREAKING (chat): `POST /api/chat` refuses unknown body fields** (#1545)
  with a `400` instead of dropping them, so a misspelled field no longer runs
  the turn on the default model in silence.
- **BREAKING (API): the model-provider surfaces use one casing per object**
  (#1545). Only the provider-registry names (`providerId`, `apiShape`,
  `authMode`, `displayName`, `iconUrl`, …), the universal ids and timestamps,
  and the org model / proxy / credential ids `modelId`, `proxyId`,
  `credentialId` (camelCase wherever they appear) stay camelCase; every other
  field is snake_case. Credentials: `api_key` and `base_url_override` on
  create and update (were `apiKey`, `baseUrlOverride`), `base_url`, `api_key`
  on the inline test, which takes the stored credential it falls back to as
  `credentialId` (was `existingKeyId`), `base_url` on the credential;
  `POST …/discover` takes `credentialId` and `providerId` (were
  `credential_id`, `provider_id`), like the other bodies. Org models:
  `provider_name`, `base_url`; seed `model_ids` and `promoted_default`; test
  `api_key`. OAuth pairing: `consumed_at` on the pairing,
  and the redeem route (`POST /api/model-providers-oauth/pair/redeem`) takes
  `access_token`, `refresh_token`, `account_id` (RFC 6749 names) and returns
  `available_model_ids`. The old names are refused with a `400`.
- **BREAKING (sidecar): `GET /internal/oauth-token/{credentialId}` (and
  `/refresh`) returns `access_token` and `account_id`** (#1545). The sidecar
  reads only those names, so the `SIDECAR_IMAGE` must be the one of this
  release — an older sidecar fails every OAuth-model run on the new platform.
  Stored credentials are unchanged.
- **BREAKING (connect-helper): the dashboard pins the helper,
  `npx @appstrate/connect-helper@0.3.x <token>`, instead of `@latest`**
  (#1545). Helper 0.3.0 posts the snake_case redeem body: this API refuses the
  0.2.x body (`accessToken` / `refreshToken`) with a `400`, and an older API
  refuses 0.3.0's. **Publish connect-helper 0.3.0 (npm dist-tag `next`)
  BEFORE deploying this release** — until then the pinned command finds no
  version to run. A range resolves against every published version whatever
  its dist-tag, while `latest` stays on 0.2.2: platforms released before this
  one still emit `@latest`, keep getting 0.2.2 and keep working. Move `latest`
  to 0.3.x only once no supported platform emits `@latest`. A pairing redeemed
  by a mismatched helper is consumed before its body is rejected: mint a new
  one. The range lives in one constant,
  `CONNECT_HELPER_PACKAGE` (`apps/api/src/lib/connect-helper.ts`), bumped with
  each helper minor that changes the wire.
- **BREAKING (API): OIDC management bodies and views are snake_case**
  (#1545). Per-space SMTP config: `from_address`, `from_name`, `secure_mode`
  (were `fromAddress`, `fromName`, `secureMode`), and the test send returns
  `message_id`. Per-space social providers: `client_id`, `client_secret`. The
  bootstrap redeem returns `bootstrap.org_slug`. The request schemas are
  strict, so the old names are a `400`. No data moves: the values live in
  columns.
- **BREAKING (API): problem documents carry `request_id` and `retry_after`**
  (#1545), like their other extension members, instead of `requestId` /
  `retryAfter`. The `Request-Id` and `Retry-After` headers are unchanged.
- **BREAKING (API): `runId` joins the universal ids, and notifications and
  files follow** (#1545). `GET /api/notifications` returns `runId` on each
  notification, `packageId` in a `package_shared` payload (was `package_id`),
  and the list envelope (`object: "list"`, `hasMore`) instead of `has_more`.
  A `run_completed` payload carries `packageId` (was `agent_id`). The File
  DTO carries `runId`, and `GET /api/files` filters on `?runId=` (was
  `?run_id=`). Its query is strict: an undeclared parameter (`run_id`,
  `offset`) or an invalid `purpose` is a 400 instead of a silently wider
  list. The MCP `list_files` tool mirrors it — its `runId` argument
  (was `run_id`) and output. Stored notification payloads are rewritten by
  `scripts/migration/0027`.
- **BREAKING (MCP): every tool refuses an argument it does not declare**
  (#1545) with `-32602 Unknown argument(s): …` instead of ignoring it —
  `search_operations`, `describe_operation`, `invoke_operation` (top-level
  keys; `path_params`, `query` and `body` stay open), `get_me`, `list_files`,
  `read_file` and the package-file tools. `run_and_wait` already refused one,
  as a tool error.
- **BREAKING (API): platform-written keys in returned JSONB are snake_case**
  (#1545). `spaces.settings.branding` is `logo_url`, `primary_color`,
  `accent_color`, `support_email`, `from_name` (rewritten by
  `scripts/migration/0028`; the OIDC branding reader is strict, so a space
  still holding the camelCase keys renders the default branding). The
  runner's `file.published` event carries `fileId`; the runtime image must
  be the one of this release for published files to be logged.
- **BREAKING (integrations): identity claim keys are snake_case** (#1545).
  Every integration write (create, save, publish, restore, import, fork)
  refuses an
  `identity_claims` key or a `connect.login.identity_outputs` entry that is
  not snake_case (`findNonSnakeCaseIdentityClaimKeys` in core), and the
  account key is read from `account_id` only. A stored manifest declaring
  `accountId` still reads; its new connections key on the `email` / `sub`
  fallback. The 37 system integrations that declared camelCase keys
  (`accountId`, `avatarUrl`, `teamName`, …) get a patch release (e.g.
  `@appstrate/gmail` 1.1.6, `@appstrate/github` 1.0.5).
  `scripts/migration/0026` rewrites the stored `identity_claims` keys of
  existing connections; their account keys do not change. **Operators: run
  `scripts/migration/0029` BEFORE the deploy** and fix every org integration
  it lists (edit the draft, publish a fixed version): an unfixed one keys new
  connects on the fallback, so reconnecting or upgrading the scopes of a
  connection made before the deploy fails 409 `identity_mismatch`.
- **BREAKING (audit): four more audit payloads use camelCase keys** (#1545):
  `org.settings_updated`, `space.updated`, `oauth_client.updated` (signup
  space assignments) and the bundle import (`fileId`). Rows written before
  the upgrade are not rewritten. Module authors: `PlatformServices.audit.record`
  types `before` / `after` as `AuditPayload`, so a snake_case top-level key
  does not compile.
- **The 69 system packages declare AFPS `schema_version: "0.3"`** (#1544), the
  value every manifest the platform writes carries since #1542; they said
  `0.1`, and they are the reference manifests authors copy. Content only, but a
  published version is immutable, so 29 packages get a patch release (e.g.
  `@appstrate/hubspot` 1.0.4, `@appstrate/github-git-mcp` 1.0.2) and the 40
  already bumped in this release keep their version: each republishes once.
  Dependents pin `^1.0.0`, unchanged.

### Removed

- **BREAKING (API, operators): the `google-ai` model provider is removed**
  (#1568). Its API shape, `google-generative-ai`, is one the LLM proxy does not
  serve, and every API-key run is served by it; Gemini models stay reachable
  through OpenRouter. The shared API-shape list drops `google-generative-ai`,
  `google-vertex`, `azure-openai-responses` and `bedrock-converse-stream`,
  which no provider declares. The provider listing's `apiShape` enum loses
  them, and so does `appstrate run --model-source env`'s `--model-api`: that
  mode calls the vendor directly, but its api→provider table is keyed by the
  same list. Run
  `scripts/migration/0031-drop-google-ai-provider.sql` inside the deploy window,
  before the new image boots: it deletes the `google-ai` credentials and their
  org models, clearing the org default, space pin or schedule override that
  names one first. A model bound to a credential whose provider the instance
  does not register now fails with `409 model_provider_unregistered` instead of
  falling through to the default model.
- **BREAKING (API): `POST /api/model-provider-credentials/{id}/refresh-models`
  is removed, with the credential's `available_model_ids`** (#1549). Nothing
  read the list any more: the models a credential can back are its provider's
  offer in Pi's registry, and `POST /api/model-provider-credentials/discover`
  still enumerates an endpoint on demand. Drizzle `0071` drops
  `model_provider_credentials.available_model_ids` (one-way: a previous build
  reads the column on every credential read). The pairing redeem still returns
  `available_model_ids`: the provider's offer.
- **BREAKING (operators): `FEATURED_MODELS_EXCLUDE` is removed** (#1549), with
  the LiteLLM pricing pipeline and the models.dev featured list it filtered:
  each provider pins its featured model ids, and an `.env` still setting the
  variable has it ignored.
- **BREAKING (MCP): `describe_operation` no longer returns `conditional`**
  (#1528). `granted`, `required_permissions` and `target_space_permissions` are
  unchanged; an operation refused on the record it loads answers with its own
  problem+json reason (RBAC spec §13.10, §13.13), so clients learn it from the
  call.
- **BREAKING (API): `PUT /api/agents/{scope}/{name}/skills`
  (`updateAgentSkills`) is removed** (#1519). It wrote the draft's
  `dependencies.skills` and was the one package-authoring body field spelled
  camelCase (`skillIds`); nothing in the platform, CLI or web app called it.
  Set skills by editing the draft manifest instead:
  `PATCH /api/packages/agents/{scope}/{name}` with `If-Match` and a `manifest`
  whose `dependencies.skills` maps each skill id to its range (`"^1.2.0"`). That
  route refuses a newly referenced skill the caller cannot read, as the removed
  one did, and checks `mcp_servers` and `integrations` the same way. Two
  answers differ: a skill id that exists nowhere is accepted and reported by
  the agent's readiness (the removed route answered `404`), and an edit made
  while a run is in progress is accepted (the removed route answered
  `409 agent_in_use`; no other draft edit ever did).

### Fixed

- **A custom space role sees exactly what it can open, and no page load fires
  a request the server refuses** (#1556). Navigation entries, routes, settings
  tabs and actions follow one access declaration per route, the permissions its
  API calls guard on. Every read waits for its own permission: the dashboard
  shows only the sections its caller can read (an empty state when none), run
  panes and tabs show a no-access state, the chat composer is read-only without
  `chat:write`, and requests carry a space only once the caller is known to be
  able to enter it. `GET /api/realtime/runs` no longer refuses a caller without
  `runs:read` or `runs:read-all`: it drops the run channels and answers `403`
  only when none of the requested channels remains. `chat_session_update` now
  requires `chat:read` in the space, like every `/api/chat` route, so an API key
  never receives it; a key still needs `integrations:read` for
  `connection_update`. The single-run and per-agent streams still require a run
  read, and the dashboard stops reconnecting on a refusal instead of retrying it
  every 30 seconds. `can_add_connection` in the agent connection readiness now
  also requires `integrations:connect`, the permission the connect routes guard
  on.
- **A schedule whose stored generation settings its model no longer takes
  still fires** (#1549). Like a space's defaults, a refused temperature or
  reasoning level is dropped for that run, with a warning naming the schedule
  and the setting, instead of failing every fire until the schedule is edited.
- **Google connections are ready again, and their agents launch** (#1131).
  Google's token endpoint echoes the requested OIDC `email` scope as
  `https://www.googleapis.com/auth/userinfo.email`, and no manifest declared the
  equivalence, so readiness kept asking for a reconnect and any agent whose
  integration config uses `tools: "*"` failed to launch with
  `missing_integration_connection`. `@appstrate/gmail` 1.1.5,
  `@appstrate/gmail-mcp` 2.3.4 and
  `@appstrate/google-{calendar,contacts,drive,forms,sheets}` 1.0.4 add that
  canonical scope to their catalog with `implies: ["email"]`; the OAuth callback
  no longer logs a false scope shortfall for such echoes; a new gate-tier
  conformance check, `scope-echo`, fails any oauth2 auth whose `issuer` is
  `https://accounts.google.com` and requests `email`/`profile` without the
  alias. No data migration: existing connections
  already store the echoed form.
- **`appstrate … --version` after a command no longer prints the CLI's version
  and exits 0** (#1516). `-V, --version` was a program option, which commander
  recognises anywhere on the line, so it shadowed every subcommand:
  `appstrate packages pull @acme/pdf DIR --version 1.0.0` printed
  `1.0.0-beta.61`, exited 0 and pulled nothing. The flag is answered only
  before the command word (`appstrate --version`, `appstrate -p prod -V`);
  after it, the command refuses it like any option it does not declare.
- **CLI errors no longer glue two sentences with `.:` or repeat the server's
  reason** (#1517). A refusal the CLI already explains
  (`…or push --force to replace it.`) is printed alone, not followed by the
  server's own wording of it, and any other error chain starts its cause as a
  new sentence after a full stop.
- **`@appstrate/clickup-mcp` 1.2.3 matches ClickUp's live tool surface again**
  (#1480). The upstream server (public beta) dropped `clickup_merge_document`
  and `clickup_merge_document_page`, and added
  `clickup_list_document_page_attachments`,
  `clickup_download_document_page_attachment`, `clickup_get_schema`,
  `clickup_get_operators` and `clickup_execute_operator`. The last two are
  declared for parity but listed in `hidden_tools`: `clickup_execute_operator`
  runs whatever operators ClickUp enables server-side, a surface the per-tool
  allowlist cannot bound, so it stays out of the picker and off `tools/list`.
- **The npm `appstrate` CLI knows it was installed from npm** (#1518). Every
  npm release up to 1.0.0-beta.61 shipped a bundle stamped with install source
  `unknown` instead of `bun`: the publish step rebuilt it without the stamp, so
  `appstrate self-update` reported a binary with no install-source stamp
  instead of pointing to the npm upgrade command. The release now publishes the
  exact tarball it tested, and both smoke tests check its stamp and version. A
  good release no longer fails while npm propagates it (the check waits up to
  12 minutes on what bun resolves), and its GitHub Release is created whenever
  the npm publish succeeded.
- **The conformance monitor only opens, comments on or closes its tracking
  issue from `main`.** A run dispatched on a fix branch to check the fix
  against the live servers closed #1480 while `main` still shipped the drift.
  A branch run still goes red on drift; it no longer touches the issue.
- **A run event Postgres refuses no longer wedges the run** (#1501). A NUL byte
  or lone UTF-16 surrogate in a runner string (binary tool output, a model
  cutting an emoji) made the `run_logs` insert fail identically on every retry:
  the event 500'd forever, every later event buffered behind it failed too, and
  the run could not finalize until the watchdog killed it. Those characters are
  now replaced with U+FFFD wherever run logs, run results, memories and chat
  messages are written, and any other write refused for its own values
  (SQLSTATE class 22 or `23514`) is recorded as a `system`/`event_dropped` log
  row instead, so the stream moves on.
- **BREAKING (API): a published version with a broken archive is refused,
  not half-served** (#1533). `POST /api/runs/remote` answers `422
version_artifact_unavailable`, not `400 empty_prompt` or
  `missing_integration_connection`; restore refuses instead of writing an
  empty draft; `GET …/versions/{v}` refuses, not 200 `content: null`;
  `appstrate run` no longer says "package not found"; the version page shows an
  error. On runs, schedules, input-settings, package/version reads and restore,
  a storage outage is now 5xx, not that 422; on the doors that run the version,
  a signature-policy refusal keeps its own coded 422.
- **`appstrate run <package>` without `--model` uses the organization's
  default model again, and `appstrate models list` marks it** (#1545). The CLI
  read the model's `is_default` under a camelCase name, so every run without
  `--model` failed with "No default preset". `models list` no longer crashes on
  a model alias.
- **`appstrate run --remote` reports the run's token usage and timings**
  (#1545) instead of 0/0 tokens: the CLI read `token_usage`, `started_at` and
  `completed_at` under camelCase names. The chat's run cards show the start
  and end times for the same reason.

## [1.0.0-beta.61] - 2026-09-23

### Added

- **Edit a package in a local folder with `appstrate packages`** (#1499). `pull`
  brings a package's draft (or, for someone who cannot write it, its published
  version, read-only) into a working folder; `status` shows what the folder
  would change; `push` writes it back to the draft; `publish` cuts a version as
  a separate step. Skills, agents, integrations and MCP servers alike, with any
  editor or coding agent. A push is ONE atomic write under the draft's lock: a
  draft edited elsewhere since the folder last saw it (the dashboard, another
  machine, a colleague) is refused, never overwritten. Dot-named entries
  (`.env`, `.git/`, editor state), `__pycache__` and the signature `RECORD` are
  never sent, never deleted from the draft and never written by a pull.
  `push --create` creates a package through the import route and says it
  publishes the first version. `publish` picks the version exactly as the
  dashboard's dialog does (`--bump patch|minor|major`).
- **`GET /api/packages/{scope}/{name}/home`** — a package's type, home space and
  the spaces the caller reads it from, resolved by id alone across every space
  the caller reaches. A package homed in a personal space is found from a team
  space; an id the caller cannot read is `404 package_not_found`, exactly
  where the catalog refuses it.
- **`GET /api/packages/{scope}/{name}/draft/download`** — the draft as one
  archive, for whoever may write the package (`403 draft_not_writable`
  otherwise). An author fetching their own draft is editing it, so
  `restrict_package_copy` does not apply to it; published versions keep that
  gate.

- **A member can leave an organization.** New operation
  `POST /api/orgs/{orgId}/leave` (`leaveOrganization`): any member, `204`, no
  RBAC permission beyond membership. It takes the first-party dashboard
  session — an API key, an OAuth delegate, an MCP or CLI token is refused with
  `403` (see Security). Leaving is the same
  exit as being removed, with the same effects (below), and is audited
  `org.member_left` with `after: { orphanedSpaceIds, revokedApiKeyIds }`
  (removal keeps `org.member_removed`). In the web app, Settings → General's
  danger zone carries « Quitter l'organisation » for every member, disabled
  with an explanation for the sole owner and during a role preview. Its
  confirmation spells out the consequences: the personal space is kept 30 days
  (a re-invite inside that window gives it back), connections shared in team
  spaces stay usable, and leaving the last organization lands on onboarding.

- **An organization can have several owners.** An owner may promote another
  member to owner (`PUT /api/orgs/{orgId}/members/{userId}` now accepts
  `role: "owner"`), and manages every other member, owners included; the
  Members page offers it, and demoting an owner, behind a confirmation. Only
  an owner assigns `owner`,
  and only by a role change on an existing member: invitations and an OIDC
  client's `signupRole` still accept `guest`, `member` and `admin` only. There
  is no ownership-transfer endpoint — promote, then leave or be demoted by the
  new owner. **An organization always keeps at least one owner:** the last
  owner cannot leave — `409 last_owner` ("promote another member to owner
  first, or delete the organization"), checked in the same transaction under a
  lock on the organization row. Removal and demotion cannot empty the owner
  set, since they are acts of another owner, who remains. API consumers: one
  new operation, a new `owner` value in `changeMemberRole`'s request body, and
  `409 last_owner` on `leaveOrganization` only. No database migration. With several owners, the EE
  billing fallback contact (no `billing_email` set) is the owner who joined
  first; when that owner leaves, the new fallback is pushed to the Stripe
  customer.

- **Module event `onOrgMemberRemove(orgId, userId)`**, emitted by the
  platform's member service once a leave or a removal has committed, for a
  module to drop what it granted to that pair. Best-effort like every module
  event: a failing handler is logged, not retried. `@appstrate/module-ee` uses it to delete the member's
  billing-manager row, so a re-invited ex-billing-manager no longer regains
  `billing:manage` — for exits from this release on: rows left by members who
  departed before it are not repaired. This extends the `@appstrate/core` module contract: minor
  core release.

### Changed

- **BREAKING (CLI): `appstrate skills sync` is now `appstrate packages sync`.**
  A skill is a package, and every package command lives under one noun —
  `packages sync` next to `pull`, `status`, `push` and `publish`. Same flags,
  same targets, same on-disk state: a machine that synced before keeps its
  plugin and the skill directories it owns. `appstrate skills` no longer
  exists. What users do once:
  - **Claude Code plugin:** the marketplace (`appstrate/claude-plugins`) now
    runs the new command. Claude Code stops re-running a changed command in the
    background until it is accepted again: run
    `claude plugin update appstrate@appstrate` and accept it once.
  - **CLI older than this release:** the new command is unknown to it; update
    with `appstrate self-update` (curl install) or
    `npm i -g appstrate@latest` (npm install).
  - **Scripts:** a cron or launchd entry running `skills sync` (e.g.
    `--target claude-user`) must be edited to `packages sync`.
- **Draft writes have no operation-count limit any more.** A `PUT` carrying file
  operations used to accept at most 200, so a large edit had to be split into
  several non-atomic writes. The real bounds are unchanged: the request body
  limit, 1 MiB per written file and the tree limits.
- **A bumped version of unchanged content is refused.** The publish dialog's
  patch/minor/major bump (and `appstrate packages publish --bump`) with nothing
  else changed now answers `409 no_changes`. Before, the bumped number alone
  changed the archive's digest and the same content was published again under
  every bump. A version the author writes into the manifest (promoting
  `1.0.0-rc.1` to `1.0.0`, say) is still theirs to cut.
- **Publishing can be pinned to the draft the caller read.** The versions
  endpoint accepts `lock_version`; a draft that moved since is refused with
  `409 conflict` instead of being published unseen. The dashboard's publish
  dialog and `appstrate packages publish` both send it.
- **Removing a member now revokes their credentials in the organization.**
  Removal and leaving share one exit path. Beside what removal already did
  (membership row and notifications deleted, explicit space roles dropped,
  personal space put on its 30-day clock, schedules disabled), it now
  **revokes the member's API keys in that organization** (`revoked_at`) and
  **their OAuth refresh tokens and opaque access tokens bound to the
  organization** — those issued by its own org-level OAuth clients, and those
  whose audience is its MCP resource (`/api/mcp/o/<orgId>`). JWT access tokens
  cannot be revoked server-side and stay valid until their TTL (1 h by
  default), refused meanwhile by the per-request membership check. API-key
  creation now takes the creator's membership row lock, so a key created during
  an exit cannot escape the revocation. Until now a removed member's keys were only
  inert, and came back to life if the same user was invited again; and a
  background token refresh through an auto-signup (`allowSignup`) client could
  silently re-add a member who had left. Signing in again interactively
  through such a client still re-joins, as a deliberate act. Instance-level
  tokens not bound to the organization are untouched: membership is re-checked
  on every use. Connections a
  departed member created in team spaces are not revoked (unchanged).
  **Operators: run `scripts/migration/0019-revoke-departed-members-credentials.sql`
  once after deploying** — it revokes the API keys and OAuth tokens left behind
  by members removed before this release, which the new exit path never saw.

- **Deleting or leaving an organization no longer reloads the page.** The web
  app moves to another organization, or to onboarding when none is left.

### Fixed

- **Setting an agent's skills moves the draft's lock.** The agent skills
  endpoint rewrote the draft manifest without the draft lock or a new
  `lock_version`, so a client holding the previous token could write its stale
  manifest back over the change.
- **A change to a package's annex files alone can be published from the
  dashboard.** Its publish button compared only the manifest and the main
  content file, so an edit to any other file left it disabled. It now follows
  the server's own change flag, like `appstrate packages publish`, and the
  server judges the content (annexes included) when the version is cut. A
  publish refused as `no_changes` (an edit reverted) clears the "modified"
  marker, so the draft stops offering it.
- **CLI errors carry the server's explanation.** Error responses were read for
  a `message` field the API does not send (RFC 9457 carries `detail`), so most
  refusals printed only `HTTP 404`.

### Security

- **Owner changes and leaving need the first-party dashboard session.**
  Promoting to owner, demoting or removing an owner, and leaving the
  organization are refused with `403` unless the request comes from the
  dashboard's cookie session — API keys, OAuth delegates, MCP and CLI tokens
  alike, even when their user is an owner. Requiring a `user` principal was not
  enough: self-registered (DCR/CIMD) MCP clients are instance-level and resolve
  to one, so a prompt-injected MCP agent could have seized ownership. The
  acting member's role and the target's are read from the database under the
  organization lock, where the service decides.

## [1.0.0-beta.60] - 2026-09-23

### Added

- **Agents can reach a host over SSH.** Two new system packages: the
  `@appstrate/ssh` integration and the `@appstrate/ssh-mcp` local mcp-server it
  backs. One connection is one key on one Unix account, and **that account is
  the boundary** — `ssh_exec` hands its string to the account's login shell, so
  what the agent can do is exactly what the account can do. Grant root only if
  you mean it; otherwise use a dedicated user, restricted with sudoers or a
  restricted shell. The private key reaches the runner as a file
  (`/run/secrets/ssh_key`, `0600`) and never enters the agent container.
  **Read-only is a property of the agent, not of the connection**: an agent that
  must not change the target is granted `ssh_probe` and `ssh_read` and not
  `ssh_exec`, `ssh_write_file` or `ssh_edit_file`, so one connection serves a
  reader and a writer at once; every tool also carries the MCP
  `readOnlyHint`/`destructiveHint` annotations. `ssh_read` lists a directory or
  returns a file's lines numbered like `cat -n`, windowed by `offset`/`limit`;
  `ssh_edit_file` replaces one exact string (or every occurrence) in place,
  keeping the file's mode and owner (a failed write puts the original back);
  `ssh_write_file` creates new files `0600` and refuses a directory. `ssh_exec`
  takes a `timeout_seconds` (120 s by default, 600 s at most): when it expires
  the call returns `timed_out: true`, `exit_code: null` and the output so far,
  and drops the connection, but
  **the remote process may keep running** — wrap long commands in `timeout` on
  the target. Oversized output keeps its head and tail; every SFTP transfer is
  bounded at 120 s and a dead connection is dropped by SSH keepalives. Exit
  status 255 belongs to ssh itself, so a command exiting 255 reads as an ssh
  failure. Paths are relative to the account's home; `~` is not expanded. The host key is pinned
  (`StrictHostKeyChecking=yes`) with no trust-on-first-use — in an autonomous
  run nobody is there to accept one. A target on a private address is refused by
  the SSRF floor on the runner's egress path: a public VPS works, a LAN box does
  not (#1228; per-connection host scoping of that listener is #1458).

- **Connecting an SSH host never asks for a private key.** The platform mints
  the ed25519 pair itself into the credential envelope: never displayed, never
  readable again. Reconnecting the same host, port and account reuses the
  existing pair, so the key already authorised on the target keeps working; a
  changed target gets a fresh one. The form asks only what the user can answer —
  host, port, account, and the target's own host key, read off the machine from
  a session they already authenticated; the platform opens no SSH socket at any
  point. After creation the connect page shows the block to paste on the target:
  it authorises the public key on the named account with `restrict` (no port
  forwarding, agent forwarding, X11 or pty), performs every file operation as
  that account, and prints the host's own fingerprint to compare against the one
  submitted. The target must run **OpenSSH 7.2 or later**: an older sshd
  rejects the whole `restrict` line, so the block reads the target's sshd
  version first and refuses, writing nothing, below 7.2 (an unreadable version
  — no sshd found, or not OpenSSH — is only warned on). Pin the host's ed25519
  key; `ssh-rsa` only when the server has none. On a locked account password
  the block warns unless `sshd -T` reports `usepam yes`, since only an sshd
  without PAM refuses such an account. The same screen carries the block that REMOVES the key, and
  `GET /api/me/connections/{id}/handoff` hands that one back when the connection
  is deleted months later — neither block is stored, both are derived on demand.
  An auth opts into platform-minted credentials with
  `_meta["dev.appstrate/provisioning"]` (AFPS §10), honoured for system
  packages only: any other package declaring it is refused by the hosted connect
  form (served and submitted) and by `POST …/connect/fields` rather than asking
  the user for the key, and its handoff carries no block. No door lets a caller
  bring its own key: the hosted form is served a schema with the minted names
  removed and the platform overwrites them on submit whatever the body carried,
  and `POST …/connect/fields` rejects a submission naming one.

### Fixed

- **The hosted connect form showed raw field names.** It derived inputs from the
  credential property NAMES only, so `title`, `description` and `default`
  declared in a manifest reached nobody, and a declared default was neither
  shown nor submitted. The form renders all three and seeds the defaults it
  displays.

### Security

- **Removing a space member judges BOTH of its bounds under the membership
  lock.** `DELETE /api/spaces/{id}/members/{userId}` asks two questions: whether
  the caller could have granted the standing the removal LEAVES BEHIND (dropping
  an explicit restriction in an `open` space hands out its default role), and
  whether they could have granted the standing being DROPPED. The second moved
  inside the lock in #1438; the first stayed at the route, resolved against an
  `org_members` row read on its own statement — so a concurrent organization
  promotion could move the target's role between that read and the DELETE, and
  the refusal was computed against an open space's default instead of a preset
  `admin`. Both bounds now run inside `removeSpaceMember`'s transaction, after
  `lockOrgMemberForSpaceGrant`, and `access_after` is reported from that same
  transaction rather than from a lookup after it. Only a caller racing a
  promotion sees a difference, and it is a refusal (403) where the stale read
  reported the swept row as merely missing (404). (#1439)

### Added

- **The chat composer shows what the assistant may do, and which model
  answered.** A chip beside the model picker names the caller's role in the
  space and lists the acts the assistant can perform for them, each computed
  from the guards the server checks. Each assistant message shows the model
  that answered it, and reopening a conversation pre-selects that model
  (never a deleted or disconnected one). An "agent authoring" toggle next to
  the attachment button lets a caller who may create agents keep the assistant
  to published agents: off, the turn's MCP bearer is minted without
  `agents:write` (request body `agent_authoring`, absent = on; remembered per
  user and browser).

### Changed

- **BREAKING: composing an inline agent requires `agents:write` and
  `agents:run`.** `POST /api/runs/inline`, `POST /api/runs/inline/validate` and
  an `inline` source on `POST /api/runs/remote` asked `agents:run` alone; they
  now also ask `agents:write` — composing a manifest is authoring an agent. The
  `admin` and `builder` presets compose; `operator` (the default role of open
  spaces), `runner` and `viewer` no longer do, and an OIDC end-user token can no
  longer reach these routes. An API key with an explicit scope list needs
  `agents:write` in it for `appstrate run ./agent.afps`. The platform MCP
  `run_and_wait` tool and its server instructions offer `kind: "inline"` only to
  a caller holding both grants.

## [1.0.0-beta.59] - 2026-09-18

### Added

- **MCP Emails — one MCP surface over Gmail, Fastmail, iCloud, Yahoo, Zoho,
  Yandex and any IMAP/SMTP account the member has connected upstream.**
  `@appstrate/mcpemails@1.0.0` is a system integration backed by the hosted
  [MCP Emails](https://mcpemails.com) server, and it joins the DCR-based
  remote-MCP family (`notion-mcp`, `canva-mcp`, `clickup-mcp`):
  `source.kind: remote` + `streamable-http` against
  `https://mcpemails.com/api/mcp`, and an `oauth` auth the sidecar fills with
  the actor's access token. RFC 9728 protected-resource discovery, RFC 8414 AS
  metadata, RFC 7591 DCR as a public client and RFC 7636 PKCE (S256) — no OAuth
  app is registered by hand: the operator installs the connector and each member
  clicks Connect. The manifest was read off the live server and the AGPL source
  rather than the marketing page, which disagrees with the code in two places
  that would have cost real scopes — `search:email` is vestigial (no tool
  requires it; `read:email` already gates the search action) and the surface is
  26 tools, not the 23 the docs advertise. `accountId` maps to `$.sub` rather
  than `$.email`, because userinfo returns the address only when the token
  carries `openid` or `email`; both are in `default_scopes`, so a connection is
  still labelled by address. There are no webhooks and no server-initiated
  events, so an agent that must react to new mail polls `email_read` with
  `action: "list"`.

- **The production compose ships in this repository, as `deploy/`, and
  `appstrate/cloud` is retired.** That repository had held no product code since
  the billing module came in-tree as `@appstrate/module-ee`; its
  `docker-compose.yml` now lives at `deploy/docker-compose.yml`, with
  `deploy/.env.example` and a runbook beside it, under the project name
  `appstrate-prod`. It is deliberately NOT merged with
  `examples/self-hosting/docker-compose.yml`, which teaches a stock install: the
  project name, the service names Coolify's domain routing points at
  (`appstrate-postgres`, `appstrate-minio`, … against `postgres`, `minio`, …)
  and the `internal: true` network the example uses — which on `appstrate` would
  cut its egress to the model providers — all differ, and the top-level
  `volumes:` keys are load-bearing as well. Each file points at the other, so a
  change that belongs in both is carried across by hand.

  Moving it in-tree put it under the three `bun run check` gates that glob every
  tracked `*docker-compose*.yml`. None had ever run on it, and three failed.
  `verify:env-docs` caught the expensive one: its `.env.example` omitted
  `CONNECT_SESSION_SECRET`, `RUN_TOKEN_SECRET` and `UPLOAD_SIGNING_SECRET`, all
  three hard-required with no default, so a raw `docker compose up` from that
  file could not boot and had not been able to for months.
  `verify:compose-defaults` found ten YAML defaults restating the Zod schema's
  own, plus only four of `@appstrate/module-ee`'s eight variables forwarded.
  `verify:release-version` now holds its sixteen image refs to the release like
  every other shipped compose. And `SIDECAR_POOL_SIZE`, deleted from the platform
  along with the sidecar pool, had survived here configuring nothing — removed.

  **Operators:** Coolify names the volumes after the RESOURCE uuid, not after the
  repository, and that cuts both ways. Repointing an EXISTING resource at this
  file moves, renames and orphans nothing; standing up a NEW one hands you empty
  volumes however faithfully the compose is copied, and is therefore a data
  migration rather than a configuration change. `deploy/README.md` says so,
  because the file reads like a configuration artifact and that is exactly the
  wrong intuition to bring to it. The resource UUID is written nowhere on
  purpose — a value that has to be correct to be useful is worse than absent once
  it is stale — so read it off the resource.

### Changed

- **BREAKING (modules): every principal DECLARES what it is, and
  `@appstrate/core` goes to 11.0.0.** `AuthResolution` carries a required
  `principalKind`: `"user"` for the platform user by any transport, `"delegate"`
  for their authority under a ceiling of its own (an API key, a third-party
  OAuth client), `"end_user"` for an external identity, set iff `endUser` is. A
  strategy that omits it, declares an unknown value or contradicts `endUser` is
  refused by the pipeline with a thrown error — never a default bucket — so an
  out-of-tree auth strategy fails to compile until it declares one. What it
  replaces was a proxy: `callerPersonalOwnerId` inferred "is this credential the
  human themselves?" from the transport (`authMethod === "session"`, the
  `deferOrgResolution` pipeline flag), copied into four gates asking four
  different questions, with `!orgRole` standing in for "end-user" and some twenty
  routes asking "is this the person?" through `authMethod === "api_key"`. The
  extension point was open — a module may contribute an auth strategy — while the
  authority model was a closed enumeration, so the first contributed principal
  landed in the most restricted bucket on four unrelated gates, with four
  symptoms and only one of them visible. Every gate that asks who the caller is
  now reads `isUserPrincipal`; the three other inputs survive with the question
  each actually answers (`api_key` about the key object, `session` about the
  first-party cookie transport, `deferOrgResolution` about when the pipeline
  resolves), and the webhooks scope and `/me/connections` read the credential's
  binding rather than a kind.

  **A third-party OAuth client and an OIDC end-user token are now refused on the
  profile and its password, on onboarding, on space and organization creation and
  on the organization library — exactly like an API key**, and the organization
  listings bind a delegate to its organization and fail closed without one.

- **Migration `0068` validates `packages_org_package_has_home`.** `0067` added
  that CHECK as `NOT VALID`, which governs every write from the moment it applies
  while leaving the inherited rows unbacked; `0068` runs the
  `ALTER TABLE packages VALIDATE CONSTRAINT` that finishes the job (#1450). It is
  a no-op on a deployment that has already run
  `scripts/migration/0014-packages-home-space-backfill.sql`, which ends by
  validating the constraint itself — it is the fresh install that would otherwise
  carry the constraint marked `NOT VALID` forever.

### Fixed

- **A chat turn in a personal space no longer 404s (#1456).** The turn failed on
  its first MCP call with a 404 naming a space that exists, in the right
  organization, owned by the session's author: the chat module's server-minted
  loopback bearer is neither a cookie session nor the `deferOrgResolution`
  pipeline, so the transport proxy the gate used answered "not the person" for
  the person. A turn in the caller's own personal space now works and carries
  their per-principal grants. The mechanism is the required `principalKind`
  above.

- **Operator variables no longer travel through the production compose's
  `environment:` block — the defect that took production down during the
  cutover.** Coolify MATERIALISES every key that block names: a bare `- FOO`
  becomes `FOO: ''` in the compose it generates, so the form the rest of the repo
  uses — name the variable, omit the value, let the Zod schema's default apply —
  is not merely unnecessary there, it is unavailable, because "unset" cannot be
  expressed. `z.coerce.number("")` is 0, `@appstrate/module-ee`'s own `.min(1)`
  refused it, the module failed to initialize and the platform crash-looped.
  Probing `""` against the real schema of all nineteen bare names the file
  carried found twelve unsafe: seven refuse to boot (`APP_URL`, `TRUST_PROXY`,
  `LOG_LEVEL`, `USERCONTENT_URL`, `FILE_RETENTION_DAYS`, `SMTP_PORT`,
  `EE_RECONCILIATION_BATCH_SIZE`) and four degrade in silence, which is the worse
  half — `EE_RECONCILIATION_INTERVAL_SECONDS` 300 → 0 pauses metering,
  `EE_RECONCILIATION_REPLAY_WINDOW` 200 → 0 disables the scan that exists to
  catch unbilled usage nobody sees, `EE_RECONCILIATION_MAX_GAP_SECONDS` 86400 → 0
  resumes over any gap, and `S3_PUBLIC_ENDPOINT` goes from undefined to `""`.
  That one `.min(1)` floor is the only reason any of it surfaced; without it
  billing would have stopped without a word. The block now carries only what the
  file COMPUTES — a service hostname, an image ref bound to
  `${APPSTRATE_VERSION}`, a mirror of `ports:`/`volumes:`, one variable remapped
  onto another, and the two deliberate overrides (`RUN_ADAPTER`, `MODULES`) whose
  YAML value differs from the code default on purpose. Everything else arrives
  through `env_file`, which Coolify adds to every service and which the file now
  declares itself, so a raw `docker compose` run uses the identical mechanism.

- **A credential delivered through `delivery.files` is readable by the runner
  again.** `docker cp <hostdir> <container>:/` stamps every copied entry with the
  HOST-side ownership — the uid the sidecar runs as — while all four runner
  images declare `USER runner:runner` (uid 1001) and the default mode for
  `delivery.files` is `0400`. A delivered secret therefore landed as
  `-r-------- 1 <sidecar uid> 0` and the runner could not read its own file. It
  hit every owner-only mode on all four runners, including the cert+key pair of
  `mtls`, which is today's only production consumer of `delivery.files`. Chowning
  the staged file is not available (it needs privileges the sidecar does not
  have, and macOS refuses it anyway), so the staged mirror is streamed as an
  in-memory USTAR archive through `docker cp -`, where uid and gid are nothing
  but header fields. **The staged modes are kept exactly as they are** —
  relaxing `0400` to something world-readable would have made the symptom
  disappear by throwing away the protection the mode exists to provide. Staging
  itself is unchanged: path safety checks, parent directories and their modes
  still come from `stageFileMountsOnHost`, and only the transport differs. The
  reason it went unseen is that the existing tests covered staging and never
  exercised CONSUMPTION inside a container.

- **An `mcp-server` whose `entry_point` is written `./server.js` imports again.**
  `checkCompanionFiles` resolved `manifest.server.entry_point` through an exact
  `files.has()`, while MCPB manifests conventionally spell the path explicitly
  relative and zip entries are stored flat — two spellings that never meet. No
  `mcp-server` package of this repository could be installed through
  `POST /api/packages/import`, the shipped reference package
  `@appstrate/bun-toolkit-server` (`"./server.ts"`) included, while the on-disk
  system-package loader accepted the very same archive: the front door was
  deciding the package's validity. Either spelling resolves now, and ONLY a
  leading `./` is normalized — `..` segments and absolute paths stay unresolved,
  so the lookup cannot leave the archive root, and a genuinely absent payload
  still reports `MCP_SERVER_MISSING_ENTRY_POINT` with the declared path.

- **`scripts/migration/0010` ordered its pages by the text cast instead of by the
  key.** A cast keeps the output name, so `ORDER BY` bound to the `::text`
  SELECT-list output while the `WHERE` beside it saw the input column —
  lexicographic ordering against a numeric cursor. Page 1 ended at 9287 and page
  2 asked for the ids numerically above it, so 109 of the 717 billing-ledger rows
  were never selected, and the transaction committed. Found by rehearsing the
  beta.58 window against a `pg_dump` restore of production; the fix qualifies the
  key with its table, which cannot resolve to an output name. **No production
  data was lost** — the legacy database and the platform each hold the same 717
  rows, verified. Re-run on a fresh restore: 717/717, every table matches, and a
  second run still refuses with exit 1 as the runbook requires.

## [1.0.0-beta.58] - 2026-09-17

### Added

- **The per-type package index carries `icon` and `keywords`.** Both are read
  off the same rendered manifest as `name` and `description`, so an index page
  draws its cards and runs its search from that listing alone — which is what
  lets the Integrations page read the index every other type reads instead of a
  wider route of its own. Additive on `GET /api/packages/{skills,mcp-servers,integrations}`.

- **A package now lives in ONE space and reaches every other one through a
  SHARE.** `package_shares` (migration **0065**, a brand-new table with no
  backfill) says a package is OFFERED to a space; `space_packages` says it is
  ACTIVATED there. Two tables, because a package runs with the RECIPIENT's
  credentials: activating one is a consent, and an "offered but not accepted"
  state carried on `space_packages` would have had to be filtered at each of that
  table's every reader, where one miss executes a package nobody agreed to.
  The subject is always a SPACE — "share with Bob" is a share with Bob's personal
  space, resolved server-side from his user id and created if he has none, and
  the sharer never learns that id: the listing renders such a target as its
  owner. A package is readable from exactly TWO placements, its HOME
  (`packages.home_space_id`) and every space it is SHARED into. An INSTALLATION
  is deliberately not a third one: it was the only answer to "why does this space
  see this package" that never consulted `<type>:share`, so a builder of B who
  read A's package from anywhere could switch it on in B and hand B a placement A
  had granted to nobody. Activating is the act of TAKING an offer, and therefore
  a placement's consequence rather than its source.

  Three routes change the audience and are authorized by a THIRD verb on the
  package's home space (`<type>:share`):
  `POST /api/packages/{scope}/{name}/shares` (idempotent, 409
  `share_target_is_home` when the target is the home itself, 404 for a space the
  caller cannot reach — so another member's personal space is not targetable by a
  guessed id), `GET …/shares` and `DELETE …/shares/{target}` (which removes the
  placement behind the share in the SAME transaction — otherwise the package
  keeps running where it may no longer be seen). Offering a package with
  **nothing published** is 409 `package_has_no_version`, for EVERY target and
  checked before the target is resolved so a refused offer provisions no personal
  space: outside its home a package runs its latest published version, so an
  offer of one with nothing published is an offer of nothing. The refusal lands
  on the only principal who can clear it, in the act they are performing, where
  the dialog offers **Publier et partager**.

  **Activating has ONE pair of doors**, `POST /api/spaces/{spaceId}/packages`
  and its `DELETE`, for a personal space exactly as for a team one. The package
  must be homed in the target or shared into it, re-read under the share row's
  lock inside the writing transaction, so a revoke racing an activation makes it
  refuse rather than commit a placement nothing backs; otherwise 404, never a
  403, since a space id can be private. A caller holding `<type>:share` in the
  home may switch on one that is NOT placed there yet — the offer is created
  with the activation, in that one transaction, which is the administrator's
  single click from the library, and it is why reading A's package from B still
  grants nothing about placing it in B. In the caller's OWN personal space the
  type's activation grants are waived entirely: ownership is the authorization,
  and a `guest` holds only the `operator` preset there, which carries none of
  them. An API key never carries `share`, so it activates the already-placed and
  nothing else. `GET /api/spaces/{id}/library` proposes exactly what that call
  would accept, so the listing cannot offer a package the activation would
  refuse.

  **Outside its home, a package runs the latest PUBLISHED version, always.**
  Publishing IS the rollout — the model of Copilot Studio, custom GPTs, n8n and
  Apps Script — so an author ships a fix and every recipient gets it on their
  next launch, with nothing to accept a second time. It is a policy the product
  chose rather than one the field agrees on: Figma hands the consumer a
  review-and-accept step instead, and that flow was weighed and declined. A recipient cannot repair an
  agent they do not own, so freezing one on bytes its author had stopped
  maintaining bought them nothing; the real hazard, a new version demanding an
  access they never granted, is already refused at the right moment by 412
  `missing_integration_connection` and its connection offers. Dependency versions
  are unaffected: an agent's manifest ranges resolve against the published
  catalogue and each run freezes what it resolved.

- **The library is the map of PLACEMENTS, and it is actionable.** Both
  `GET /api/library` (the organization map, owners and admins) and
  `GET /api/spaces/{id}/library` (one space's own page) now return, per package,
  `placements: [{ space_id, via, state, shared_by }]` — one entry per space the
  package is placed in and the caller reads for that type. `via` says WHY it is
  there (`home`, `shared`, `system`), `state` whether that space RUNS it
  (`active` — a row saying `enabled`; `inactive` — a row saying `false`; `none` —
  no row at all), and `shared_by` names the offer's author on `shared` entries,
  `null` there when the offer came from a home move. `state` comes from the ONE
  activation rule the run gate reads, where the placement ROW always wins and
  the deployment's default answers only where there is no row: a shipped
  integration reads `active` in a space nobody has touched rather than as an
  untaken offer, an untaken offer reads `none`, and a system package somebody
  switched off reads `inactive` like any other. A pending offer is therefore a placement with
  `state: "none"` — the same row, the same switch as every other space — and an
  offer and a package somebody switched off stop looking alike. The organization
  map is a surface an administrator ACTS on: move a home, revoke a share from
  its chip, and switch a package on in a space it was never placed in, that last
  one creating the offer with the activation when they hold `<type>:share` in
  the home.

- **The DRAFT belongs to whoever may WRITE the package, and every executable form
  of it now says so — `403 draft_not_writable`.** A head deployment is the
  developer's, the rule Apps Script states. One predicate and one wording gate
  all of it: `?version=draft` on `POST /api/agents/{scope}/{name}/run`, on
  schedule creation and
  update and on `GET /api/agents/{scope}/{name}/connection-readiness`;
  `dependency_overrides: { "@acme/skill": "draft" }` on the run route, the
  remote-run route and both schedule writes, where the authority asked is the one
  over THAT dependency rather than over the agent declaring it; `stage: "draft"`
  on `POST /api/runs/remote`; and `GET /api/agents/{scope}/{name}/bundle?source=draft`,
  because an exported draft is a draft run with the bytes handed over as well.
  **Operators: an API key now needs `agents:write` to export a draft**, which is
  what `appstrate run @scope/agent@draft --local` does — `agents:read` is enough
  for every published export. A schedule is judged when it is WRITTEN and never
  re-judged when it fires, exactly as its frozen `connection_overrides` are. A
  selector left out is still the published `latest` (#636), and still 404
  `no_published_version` when there is none — there is no silent fall-back to the
  draft anywhere.

- **Reading a package is not executing it: a readable package never 404s on its
  detail page.** With no selector named, the page renders the DRAFT for a caller
  who may write the package, the latest PUBLISHED version for everybody else,
  and — when nothing is published at all — the draft in read-only, since hiding
  it would 404 a page the package list had just linked to. `AgentDetail` and
  `OrgPackageItemDetail` both carry the new required field `definition`
  (`"draft" | "published"`) so the reader is told which of the two they are
  looking at instead of inferring it; the SPA renders `definition: "draft"` with
  `home_writable: false` as a read-only banner — the same banner and the same key
  for all four package types — and disables **Lancer** with that reason rather
  than letting the launch fail.
  The readiness badge and the input-settings editor judge the SAME effective
  selector, from the same function, so a badge can no longer contradict the page
  it sits on. `AgentDetail.dependencies.skills[]` gains `home_writable` too, which
  is what decides whether the run and schedule forms offer a per-dependency
  **Brouillon** option at all. The agent and skill hints in `GET /api/me/context`,
  the chat system prompt and the MCP tool descriptions carry the same flag: a
  draft-only package is presented to the model as runnable with `version=draft`
  only when the caller may write it, and as "not yet published, not runnable"
  otherwise.

- **One verb for the whole platform: ACTIVATE and DEACTIVATE, one pair of doors,
  four package types.** `POST /api/spaces/{spaceId}/packages` switches a package
  on in a space and `DELETE /api/spaces/{spaceId}/packages/{scope}/{name}`
  switches it off, for agents, skills, mcp-servers and integrations alike. Both
  are idempotent by construction — the placement row is upserted, so the `POST`
  answers **201** when it put the package on and **200**, with the same body,
  when it was already on. A DEACTIVATION never deletes the row: `enabled = false`, **204**, and the space
  keeps the model, the proxy, the generation settings and the stored input
  values it chose, so switching a package off for a week costs nothing to undo.
  Only revoking the share that placed it removes the row, along with the
  placement. A package that is on with no row at all — a system one, an
  integration the deployment offers — gets one written `false` by the `DELETE`,
  which is what makes that opt-out survive the next run; a package that is not
  on and has no row is a **404** instead, because an offer nobody has taken up
  has nothing to switch off and writing the row would turn a pending offer into
  "switched off", a decision its recipient never made.
  `PUT /api/spaces/{id}/packages/{scope}/{name}` no longer carries `enabled` —
  the body is `.strict()`, so sending it is a 400 — and carries nothing but
  `modelId`, `proxyId` and `generationConfig`, all three under `configure`,
  which is the one grant the personal-space waiver never covers. A guest at home
  therefore switches on and off what was offered to them and never chooses the
  model it runs on: that spends the organization's LLM budget, which is
  precisely what their org role withholds. The permission STRINGS are unchanged
  (`agents:configure`, `integrations:install` / `integrations:uninstall`,
  `<type>:write`): they are rows in `space_roles` and entries in every API key's
  scope list, and renaming a grant is a migration of data, not of code — so no
  role, no key and no custom bundle has to be touched. Audits are
  `package.activated` and `package.deactivated`, for every type.

- **"Active here" has ONE definition, and the placement ROW always wins WHERE
  THE PACKAGE IS PLACED.** A space's row decides — `enabled` or `false` — for a
  package that space HOLDS, homed here or offered here, and the deployment's
  default answers only where there is no row at all: `source = 'system'`,
  narrowed for INTEGRATIONS to the subset `SYSTEM_INTEGRATIONS` names, since a
  deployment ships tens of integration packages and offers only those. The rule
  is written twice and nowhere else (`activeHereSql(spaceId)` for the queries,
  which conjoins the placement filter and states the two LEFT JOINs it expects,
  and `isActiveHere(pkg, row, placed)` for the callers already holding the
  rows), with a table-driven test walking every (type × source × placed × row)
  cell so the twins cannot drift, and every reader asks it: the run gate, the
  caller-context hints, `AgentDetail.active`, the library's `state`, the type
  INDEX pages, the three reads of a space's own placement rows and the
  integration readiness. The placement conjunct rides on
  the ROW branch alone, because the default only ever switches on packages the
  deployment ships and those are placed everywhere by construction, while a row
  is a decision a space made about a package it may since have LOST. So an
  ORPHAN row — no home, no share, the residue `scripts/migration/0016` repairs —
  is active NOWHERE: it is absent from the caller context handed to the model
  and from every type index, the run gate and the scheduler tick refuse it, and
  the space-package listing, detail and resolved run-config read it as no row at
  all rather than handing back the draft manifest of a package the space no
  longer holds. The run gate also carries the organization boundary inside its
  own query rather than leaving it to whatever each caller reads next: a
  boundary held by convention is the one an added caller drops in silence, and
  stating it costs a predicate on an indexed column. **A SYSTEM package is
  switchable per space like any other** —
  `DELETE /api/spaces/{id}/packages/{scope}/{name}` writes it
  a row saying `false` and the space stops running it, sticky across every run
  until somebody switches it back on. An explicit `false` is an operator
  decision the platform must not overrule, and a switch that changes nothing is
  worse than no switch: Figma disables any library, VS Code any extension.

- **A package that is switched off does not run, on every door and in one
  voice.** Deactivating is a real refusal rather than a filter on a listing, so
  the THREE doors that make an agent run mount the activation guard
  (`requireActiveAgent()`) behind the placement one and answer
  `404 agent_not_active_in_space` for an agent placed in this space and switched
  off — `POST /api/agents/{scope}/{name}/run` (a rerun is `rerun_from` in that
  same body, not a route of its own), `POST …/schedules` and `GET …/bundle` —
  with `POST /api/spaces/{id}/packages` named in the detail. `POST /api/runs/remote`
  is the FOURTH door: it reads the same verdict inline, because the resource it
  resolves is a package of any type rather than an agent, and renders the two
  halves apart — its own generic `package_not_active_in_space` for a package the
  space holds and has switched off, and the byte-identical body of a nonexistent
  id for one no placement holds. That route takes a package id straight from the
  request rather than from a path a placement guard has already narrowed, so two
  distinguishable refusals would make it an existence oracle over every package
  the organization owns; the `403 draft_not_writable` of `stage: "draft"` is
  asserted after that verdict for the same reason. An agent this space cannot
  read at all gets the opaque `404 agent_not_found` on the other three, so the
  status is 404 either way and a space holding no placement still learns
  nothing. A SCHEDULE obeys it
  at every FIRE, not only when it was written, and from the SAME executable
  predicate the four execution doors ask (`agentExecutionBlock`: placed here AND
  active here): whether a space runs a package is a property of the space and can
  change after the schedule was authored, so a switched-off agent produces a
  visible failed run naming the switch and the schedule stays ARMED — switching
  the agent back on lets the next tick run it, with nothing to re-enable by
  hand. Without that tick gate, deactivating would have been a filter on the
  pages a human looks at while the agent kept running on the space's credentials
  and the organization's LLM budget. Reading is untouched, deliberately and
  everywhere: every route that says what an agent IS, or how this space has
  configured it, answers 200 with the switch off, and the verdict travels in the
  payload instead — `AgentDetail.active` on the detail, since the index lists the
  ACTIVE set and would answer `true` on every row — which is what lets the SPA
  open a switched-off agent from the library and offer **Activer dans cet
  espace** on its own page instead of letting a call fail.

- **`AgentDetail.active` — the detail answers the execution question itself.**
  Required, the same rule the index filters on, resolved inside the reads the
  handler already performs. A page that has loaded the agent needs no second
  call to learn whether the space runs it, and the page that repairs a
  switched-off agent is exactly the one that must not have to ask twice. The
  readiness answers it too, as data rather than as a status: `GET /api/agents/{scope}/{name}/connection-readiness`
  is a READ, so it answers **200** for a switched-off agent and carries
  `{ field: "agent", code: "agent_not_active" }` FIRST in `errors` with
  `blocks_run: true`, next to `integration_not_active`. Every other entry there
  describes something to configure and none of it can run while the space has
  the agent off, so that one leads — and a 404 would have blanked the very panel
  whose job is to say what blocks the run.

- **Moving a package's home ACTIVATES it in the destination**, through the
  activation DOOR itself and in the same transaction as the move, exactly as
  creating one activates it in the space it was written in. A package lives
  where it is written, and arriving in a space that cannot run it would make the
  move a two-step act with no second button on the page that performed it. Going
  through the door rather than writing the row by hand keeps `space_packages` to
  one writer and gives the act the door's guarantees: an mcp-server whose
  `latest` archive does not parse fails the WHOLE move with the door's `422`
  instead of arriving active and unusable, and the activation is AUDITED like
  any other — `package.activated` with `after: { spaceId, via: "move" }`,
  written only when the destination actually started running the package and
  naming what did it. A destination that had deliberately switched the package
  off keeps that decision, because the move transfers AUTHORITY and decides
  nothing about what a space runs. A home set to `NULL` — the organization
  catalogue — activates nothing.

- **Moving a package's home reconciles the placements it invalidates.**
  `PUT /api/packages/{scope}/{name}/home` now writes, in the same transaction as the
  move, a `package_shares` row for every space that still holds a placement row
  and is not the new home — `shared_by` NULL, because nobody offered
  it; the home did, until this call — and deletes the destination's own share,
  for the mirror image of the reason an offer to the home answers 409
  `share_target_is_home`. Those authorless rows are ordinary shares: `GET …/shares`
  lists them with no author and `DELETE …/shares/{target}` revokes one like any
  other, taking the placement with it. Without this a move left a row nothing
  placed — still running for a schedule, invisible on every page of the space
  running it.

  **One reconciliation, and the offboarding sweeper calls it too.**
  `reconcilePlacementsAfterRehome` is the single function behind every rewrite of
  `packages.home_space_id`, and its second caller is the personal-space sweeper:
  when an orphaned member's space is emptied, a package PLACED in another space
  is re-homed to the organization's DEFAULT space AND offered to each space that
  held a row, in the sweep's own transaction. The default space needs no offer — it
  is the home now — and the package, its draft included, becomes readable there,
  which is what "a package of the organization that belongs to no team" means. Sharing the reconciliation matters most on that
  path precisely because it acts on nobody's request: without it the sweep is the
  one thing in the platform that MAKES the placement rows everything else refuses
  to honour, and a team space keeps running a departed author's agent while
  losing it from every page and failing its cron each tick. The question the
  sweep turns on is PLACED elsewhere — the one placement predicate, so an OFFER
  saves a package exactly as a row does, and only a package no other space was
  ever placed for is deleted with its author's space. Every comparable splits a
  departing member's content on the same axis: Google Workspace transfers the
  SHARED half of a Drive and makes including the unshared files a separate
  opt-in, Figma keeps a draft shared before removal readable by everyone it was
  shared with, n8n makes transfer-or-delete an operator's choice. **No live code
  path creates an orphan placement now**; `scripts/migration/0016` repairs the
  inherited ones.

  Re-importing a bundle whose root is homed elsewhere follows the
  same rule: it activates it WITH an offer when the caller holds `<type>:share`
  in that home, and otherwise reports `root_active: false` and logs the refusal
  at **warn**, because a placement that did not happen is an operator-visible
  fact.

- **New permission `share`** on `agents`, `skills`, `mcp-servers` and
  `integrations` (`@appstrate/core`, additive): held by the `admin` and
  `builder` presets, by no API key (the share decides who runs what with whose
  credentials, so it is session-only like `integrations:configure`), and
  droppable from a custom role by an organization that wants Notion's split of
  authoring from distributing. Every package read now carries a third home field
  beside `home_space_id` / `home_writable`: `home_shareable`, the same predicate
  for `share`, which is what the SPA's "Partager…" action is gated on.

- **Organization setting `restrict_package_copy`** (default `false`). Reading a
  package implies being able to copy it, as in Notion, Drive and Figma. An
  organization may close that: at `true`, `POST …/fork` and
  `GET …/{version}/download` and `GET /api/agents/{scope}/{name}/bundle` require
  `<type>:share` in the SOURCE package's home space (owners and admins when it
  has none) and answer `403 package_copy_restricted` otherwise. Without it,
  personal spaces open "fork it into mine, then share it on" to every reader —
  `share` would protect the link and not the content. **Skills and system
  packages are exempt** on all three: the CLI's skills sync downloads skills
  into a local checkout by design and a skill's audience is already the space it
  is placed in, while a system package is shipped readable in every space of
  every organization and so has no owning space for the setting to protect.
  `/bundle` is the widest of the three and the one to know about: **a
  SERVER-side agent run is unaffected** — it assembles the same bundle and hands
  it to nobody — but `appstrate run @scope/agent --local` downloads one, so
  under a restricted organization it answers `403 package_copy_restricted`. That
  is the flag's meaning rather than a side effect: a copy of the agent leaves
  the platform to perform a local run. Reading a package's files in the file
  explorer stays open in both settings — a screen is not a copy. Toggled from
  the organization's general settings page under `org:settings`.

- **Every member of an organization now has a personal space — "Mon espace".**
  It is created at the moment they join (organization creation, invitation
  accept, SSO auto-provision and first-boot bootstrap all go through one
  `provisionMember` seam, in the same transaction as the membership row, so a
  member without one cannot exist), and `GET /api/spaces` repairs a missing one
  for the caller. It is `private`, holds exactly one member, and is reached by
  its **owner alone** — an organization owner or admin gets a 404 on it, on
  every route: the detail, the members list, the package detail of a draft homed
  there, `PATCH`, `DELETE`, the SSE stream, and a schedule pointed at it. That
  is the whole point: agents, runs, files and chat sessions started there are
  private, and a draft nobody has shared is nobody else's business. The owner's
  own session reaches it, and so does the same person through a CLI device-flow
  or MCP instance token — their own credential by another transport. An **API
  key** and an **end-user** never do: a key is pinned to a space and carries its
  creator's authority, not their privacy, so a key minted into a personal space
  would 404 on every request it made and `POST /api/api-keys` refuses it with a
  409 `personal_space_takes_no_keys` (API keys are team-space only). A role
  preview (`X-View-As`) can neither list nor target one (400). A **guest** who
  owns a personal space holds preset `operator` there rather than `admin`:
  receive and run what is shared with them, not author agents on the
  organization's LLM budget. Only the name is editable: `visibility` or
  `default_role` on it is a 409 `personal_space_immutable`, `DELETE` is a 409
  `personal_space_not_deletable`, and a `space_members` write is a 409
  `personal_space_has_no_members`. Two administrative acts remain — both
  audited, both refused to API keys, and both applying to an **orphaned** space
  only:
  `POST /api/spaces/{id}/convert-to-team` turns one whose owner has LEFT into an
  ordinary team space (it stays `private`), the one way an administrator ever
  reaches inside one, and `POST /api/spaces/{id}/sweep-now` deletes it
  immediately. A live personal space is never convertible, and all three acts —
  those two plus `DELETE` — answer **404 rather than 409** on a live personal
  space that is not the caller's own, an API key included (a key carries its
  creator's authority, not their privacy): a named refusal would confirm that
  the id is somebody's private workspace. Leaving the organization does not delete
  anything: `spaces` gains `orphaned_at`, stamped by the member removal (whose
  audit event now names the spaces it put on the clock), and for 30 days the
  space is listed to owners and admins (`personal: true`, `orphaned_at` set,
  `access: "none"`) so it can be converted, while a re-invite inside the window
  hands it back untouched. During that window a package homed there but
  placed elsewhere is writable by nobody, which is the intended state —
  converting the space ends it early. After 30 days the new hourly
  `personal-space-sweeper` worker empties it — a package it homes moves to the
  organization's default space when another space holds a placement for it, and
  is deleted when it lived only there — and deletes the space with its runs, files and
  sessions. `GET /api/spaces` items carry `personal`, the switcher pins
  "Mon espace" above the team spaces, a personal space's settings hide the
  Members tab and lock the visibility and default-role controls, and the
  organization's Spaces page lists orphaned ones with **Convertir en espace
  d'équipe** / **Supprimer maintenant**. `POST /api/end-users` joins
  `POST /api/api-keys` and the OIDC client registration in refusing a personal
  space (409 `personal_space_takes_no_end_users`): it holds no identity that
  outlives the one member it belongs to. Migration `0064` is shape-only and
  needs no backfill to be correct; provisioning the spaces of members who
  already exist is `scripts/migration/0015-personal-spaces-backfill.sql`, run
  AFTER the deploy is validated — nothing is degraded while it has not run, and
  nothing counts spaces for a quota today, so the count it prints matters only
  to an operator with a per-space ceiling of their own. **This one is a one-way
  deploy**, and from the FIRST BOOT of the new build rather than from `0015`:
  personal spaces exist from the first request served, and an older build's
  resolver reads one as an ordinary `private` space — handing every organization
  owner and admin `admin` inside it, the one thing the feature refuses. Roll
  forward, or restore the coordinated backup; the runbook
  (`scripts/migration/README.md` → "Personal spaces & sharing rollout") states
  the per-file rollback truth.

- **`DELETE /api/spaces/{id}` now refuses a space with runs in progress** —
  409 `space_has_active_runs` while any run in it is `pending` or `running`, for
  every actor including the offboarding sweeper (which logs and retries on the
  next pass). The delete cascade-drops `runs`/`run_logs`, so performing it under
  a live container tore the rows out from under it. Same rule as organization
  deletion, and now literally the same predicate.

- **A package now has a home space, and it alone decides who may write it.**
  `packages.home_space_id` names the space whose `<type>:write` authorizes
  editing, publishing, restoring, renaming and deleting a package; the other
  spaces it is installed in consume it and get no say. A package of the
  organization ALWAYS has one — the CHECK `packages_org_package_has_home`
  (migration **0067**) states it in the database rather than leaving it to every
  writer's memory — and the organization's DEFAULT space is the home of the
  packages that belong to no team: owners and admins reached it already, and a
  builder of the default space gains the write, which is what a default space is
  for. The only rows with no home are the two the constraint names: a SYSTEM
  package (`org_id IS NULL` — a delivery, not a placement) and an inline run's
  `ephemeral` shadow row, which no package route can reach and which a home
  would make blocking for its space's deletion. The home is asked, and
  nothing else: the mutation routes no longer also require the permission in the
  space the request comes from, so an author edits their own package while
  browsing a space where they only read. The routes acting on the _placement_
  — activate, deactivate, configure, per-space settings — keep their current-space
  guard, because that is what they are about. The home is set from the space a
  package is created, imported or forked in — every such path resolves one, an
  org-level MCP bearer landing on the default space — is exposed as
  `home_space_id` on package reads and on `GET /api/library`, and is moved by the
  new `PUT /api/packages/{scope}/{name}/home`, whose `home_space_id` is a REQUIRED
  space id (`null` is a 400) and which requires that permission in both
  the old and the new home (an unreachable destination answers 404). A PERSONAL
  space is never a destination — 409 `home_move_into_personal_space`: a personal
  space homes only what is created or forked in it, and every member but a guest
  holds `write` in their own, so the move would otherwise put a team's package
  beyond every administrator's reach (nobody enters a personal space) for as
  long as its owner stays a member; `POST …/fork` is the private copy. It is a
  read grant too, everywhere: the home is one of the two placements that make a
  package readable (the other is a SHARE), so a draft nobody has been offered —
  or one placed only where its author cannot go — stays visible to them, on the
  detail, in the library and in the file explorer. Reading is still not running:
  that needs an ACTIVE placement in the space it runs in. **Operators:** the
  permission is no longer required in _every_ space where a package is placed,
  which cost an author the edit of their own package the moment someone switched
  it on in a space the author cannot read. A space that
  homes a package can no longer be deleted: `DELETE /api/spaces/{id}` answers
  409 `space_homes_packages` and names them, so moving them stays the caller's
  act — the package page's actions menu carries a **Move to a space…** dialog for
  exactly that, listing the spaces where the caller may author this type.
  Migration **0063** adds the column and **0067** adds the CHECK as `NOT VALID`,
  so it governs every write from the moment it applies while the inherited rows
  are still unbacked: every existing row starts with no home and is therefore
  admin-only until the operator runs
  `scripts/migration/0014-packages-home-space-backfill.sql`, which gives every
  package a home — one installation, the oldest of several, or the default space
  for one installed nowhere — and ends by validating the constraint. It belongs
  between the migrations and bringing the new version up — stop, migrate,
  run 0014 then 0016, start — so nothing serves traffic while non-owner authors
  and API keys are locked out. Rolling 0063 back is safe before 0014; afterwards
  it needs `ALTER TABLE packages DROP CONSTRAINT packages_org_package_has_home`
  and then `UPDATE packages SET home_space_id = NULL`, in that order, because the
  column's `ON DELETE RESTRICT` refuses to delete a space that homes a package
  and an older build has no route that clears a home. The combined
  runbook for 0063-0067 and the scripts is `scripts/migration/README.md` →
  "Personal spaces & sharing rollout".

- **One file editor for agents, skills, integrations and MCP servers.** The
  Files tab stages creation, text editing, upload, replacement, rename and
  deletion until Save. Manifest and files are saved through the existing
  package `PUT`, using one `lock_version`; a stale draft is refused in full
  and local changes remain available. Controls lock during saving.
  Required content files remain protected, and executable file edits validate
  their bundle references. Path checks and file operations are shared by the
  browser and API. Draft saves, restores and imports serialize through the
  same persistence function. Limits: 200 operations, 1 MiB per written file,
  50 MB and 10,000 entries per resulting tree; larger files can be imported
  in an archive.
  Import refuses path collisions without discarding local edits; explicit
  replacement works for text and binary files. Publication captures the row
  and ZIP under the draft lock before validating either, and version overrides
  cannot overwrite a newer draft or reuse an old editor token. Concurrent edits
  remain marked as unpublished; a published version override does not. Buffered S3
  requests have a 30-second deadline, including response-body reads.
  Agent, skill and integration creation forms support the same local file tree.
  New drafts become visible only after their first archive upload succeeds;
  a storage failure leaves the name available for retry. Archive creation shares
  this lifecycle, and an import losing a concurrent creation cannot overwrite it.

- **Two-layer RBAC — an org role, and a role per space.** Organization roles
  gain **`guest`**: an org identity with no implicit reach into any space, for
  outside collaborators. Every space now carries a **visibility** (`open`,
  `closed`, `private`) and a default role, and membership in it is a row of its
  own: a member holds one of four presets (`admin`, `builder`, `operator`,
  `viewer`) or an organization-defined **custom role** — a named bundle of
  space-level permissions, assignable anywhere in the org. An invitation carries
  its **space assignments** with it, so an invitee lands with the access they
  were invited for; an email may hold at most one pending invitation per
  organization, and a second is refused rather than silently replacing the
  first. Every permission is org-level or space-level, so a space-level grant
  can never be satisfied outside a space. Grants hold when they change, not only
  when they are read: a scheduled run rechecks its actor's `agents:run` in the
  space at every fire and disables itself once it is gone, an invitation is
  consumed with the role and assignments current at its atomic claim, and a
  space grant serializes with the removal or promotion of the same member.

- **A fifth space-role preset — `runner`, for people who launch without
  reading.** It holds `agents:run`, its own runs (`runs:read`, `runs:cancel`),
  `files:read`, `persistence:read` and its own integration connections
  (`integrations:read/connect/disconnect`), plus chat and MCP so the friendly
  surfaces work. It does **not** hold `agents:read`, `skills:read`,
  `mcp-servers:read`, `schedules:read`, `end-users:*`, `runs:read-all` or any
  `:write`: a runner starts what someone else built, sees what its own runs
  produced, and never reads the agent's content, its skills or anyone else's
  runs. What makes that usable is that `agents:run` carries a **summary read**
  of the agent: the list, the detail and the resolved model answer a runner with
  what the launch form needs — the parameter schema with its unlocked stored values and
  locked field names, the output shape, the enforced timeout, the caller's own run
  counters, and the integrations the agent talks to, which a runner is the one
  who connects — and omit the manifest, the prompt, the authoring history, and
  the skills and MCP servers the agent is built from. Every other agent route,
  and every skill or MCP-server route, still answers 403. It is a preset and not a custom role on purpose —
  custom roles need the `custom_roles` feature, and this reach has to exist on
  the open-source build as a code constant. Assign it wherever the other four
  are offered, including as a space's default role. In the dashboard, the
  sidebar entries and the routes ask for the permission their page needs — so
  the agent and skill editors now refuse a caller without `agents:write` /
  `skills:write` up front, instead of opening a form whose save would answer 403. The presets stop being a
  single ladder here: `runner` and `viewer` grant things the other does not, so
  neither is "above" the other. Migration **0060** rewrites the three space-role
  CHECK constraints — two widen to admit `runner`, the third narrows
  `space_roles.key` so a custom role cannot shadow the preset — and it carries
  no pre-flight, no guard and no `RAISE`. There is nothing to count: the preset
  and the constraint reserving its key arrive in the same batch, so the only row
  the narrowing could refuse — a custom role keyed `runner`, defined before the
  key was reserved — is structurally impossible, and a guard over it would be a
  `RAISE` no database can reach. Were one ever to exist, it surfaces as a bare
  `23514` naming `space_roles_key_not_preset`, which is the correct failure for
  a state nothing can produce. Applied automatically at boot, no operator step.

  **API consumers**: `dependencies.skills`, `dependencies.mcp_servers` and
  `forked_from` are optional on the agent DTOs from now on — a summary read
  omits a withheld group rather than emptying it, and `skills: []` would say the
  agent declares none, which is false rather than unknown. A loosening like this
  is not a breaking change and `detect:breaking` does not classify it, so it is
  written out here. Without `agents:read`, registered-agent run responses also
  return `input: null` so editor-imposed values remain private even after locks
  change or the agent is reinstalled. Dashboard reruns replay the prior input
  server-side with `rerun_from`, preserving the original version; inline inputs
  remain visible.

- **Role preview — see the product as a role before you assign it.** An owner or
  administrator can have every request answered as a lesser persona (an org role,
  optionally with a role in one space) from Org settings → Roles or Space
  settings → Members. It is enforced by the server, not hidden in the UI: what
  the previewed role cannot reach, the previewing administrator cannot reach
  either, on the API, on the realtime streams and inside a chat turn's tool
  calls. A permanent banner names the persona and carries the only exit, the
  audit trail keeps the real actor beside the persona, and the preview is
  dropped rather than silently ignored the moment it stops being valid.

- **`anthropic-compatible` model provider** — a second custom-endpoint entry in
  `core-providers` next to `openai-compatible`, for any self-hosted or
  third-party endpoint speaking the Anthropic Messages API (LiteLLM proxy, …).

- **`POST /api/model-provider-credentials/discover`** — asks an endpoint for
  its listing (`GET <base_url>/models`), follows the listing's own cursor when
  it declares one (Anthropic `has_more` / `last_id`, Google `nextPageToken`) up
  to 10 pages or 1000 models, and returns the ids it serves,
  each described from the fields the listing publishes (vLLM `max_model_len`,
  Mistral `capabilities`, OpenRouter `context_length` / `architecture` /
  `top_provider` / `supported_parameters`, LM Studio `max_context_length`) and,
  for the rest, from the vendored pricing catalog (the provider's own, then any
  by exact id, then by the id with one leading `<vendor>/` stripped); `source`
  says which described it, `label` is catalog-only, an id in no catalog comes
  back all-null. Takes an existing `credential_id` or an inline `provider_id` +
  `api_key` (+ `base_url_override`), so the model form can list a custom
  endpoint before its credential exists. `truncated` says when a page or model
  cap stopped the read, so a partial view never passes for a whole one. It
  persists no model state — no credential is created, no `available_model_ids`
  is written — while the probe itself IS recorded in the audit trail
  (`model_provider_credential.discovered`: the endpoint reached and what came
  back, never the key), since it spends a key on an operator-supplied URL. It
  never echoes the key, refuses OAuth providers
  (`docs/architecture/SUBSCRIPTION_COMPLIANCE.md`),
  and never returns a per-token cost: an endpoint serving a vendor's model id is
  not billed at the vendor's rate. Rate limited to 6/min behind
  `model-provider-credentials:write`.

- **The runtime container e2e now runs one inference turn through the BUILT
  pi + sidecar pair (#1197).** `runtime-pi/test/inference-container.e2e.test.ts`
  launches both images on a private Docker network — the agent reaching the
  sidecar on its `sidecar` DNS alias, exactly as the platform wires them — and
  drives a single Codex OAuth turn against a stub upstream on the host. It
  asserts what actually arrives there: one `POST /codex/responses`, the real
  subscription bearer swapped in and the container's placeholder JWT present in
  no header, Pi's own `chatgpt-account-id` / `originator` / `OpenAI-Beta` /
  `User-Agent` fingerprint forwarded verbatim, the container→sidecar-only
  `x-appstrate-sidecar-auth` header stripped, and the `content-encoding: zstd`
  body decompressing and parsing — which is the byte-identity witness a
  mismatched pair cannot produce (#1195 was an older sidecar text-decoding that
  frame; both halves were individually correct and every in-process test stayed
  green).

### Changed

- **Custom space roles are open-source.** Defining a bundle, editing one,
  granting one and previewing one no longer ask for the `custom_roles` feature
  flag, which `@appstrate/module-ee` contributed and which the platform's own
  `/api/roles` write routes read. The whole surface was already Apache-2.0 code
  sitting in core; what has been deleted is the licence check over it. A
  deployment running `MODULES=none` now defines, edits, grants and previews
  custom roles, and `apps/api/test/integration/modules/zero-footprint.test.ts`
  — which mounts zero modules — is where that is asserted, because those four
  calls answered `403 feature_unavailable` before.

  The presets (`admin`, `builder`, `operator`, `runner`, `viewer`) are
  unchanged, and so is the authorization: `roles:write` and `roles:delete` are
  owner/admin org permissions, `canGrantSpaceRole` still forbids handing out
  permissions the caller does not hold in that space, and a bundle from another
  organization is still not found. Those are now the WHOLE gate — an org
  `member` is still refused, with `code: "forbidden"`.

  **API:** the `feature_unavailable` refusal is gone from the platform. It had
  exactly one producer, so the `403` of `POST`/`PATCH /api/roles`,
  `POST`/`PATCH /api/spaces/{id}/members` and the two invitation routes is now
  the ordinary `forbidden` response, with no `feature_unavailable` example
  declared. A client branching on that code will never see it again; the
  requests that raised it now succeed. `GET /api/spaces/{id}/roles` is
  filtered by the caller's permissions alone, so it offers bundles on every
  deployment. No migration, no stored state: the flag was computed at boot and
  never persisted, and the change only ever widens what an existing row allows.

  **Operators:** a `MODULES` list naming `@appstrate/module-ee` keeps working
  untouched — the module declares `features: { billing: true }` and nothing
  else. Nothing in an `.env` has to change.

- **BREAKING (API): asking what an agent IS and asking whether it RUNS are two
  guards now, and only the second one refuses.** `requireAgent()` loads an agent
  by the PLACEMENT rule — homed here, offered here, or shipped with the
  deployment — and raises one refusal, the opaque `404 agent_not_found`;
  `requireActiveAgent()` asks the activation and is mounted behind it by the
  three execution doors alone. So a switched-off agent placed in this space now
  answers **200** on `GET …/model`, `/proxy`, `/persistence`, `/runs`,
  `/schedules`, `/connection-readiness` and its detail, and on the writes beside
  them — `PUT …/model`, `/proxy`, `/input-settings`,
  `PUT /api/spaces/{id}/packages/{scope}/{name}`, `DELETE …/runs`,
  `DELETE …/persistence`. Those are the acts of somebody about to switch the
  agent back on, and the single guard that answered the execution question for
  all of them broke the very page carrying the switch: the SPA's detail view
  threw on its own model and readiness calls. The activation gate carries a
  handler marker, so the list of routes that ask the execution question is read
  off the route table by a conformance test rather than asserted in a comment.
  One tightening travels with the split: the placement rule is now the ONLY way
  in, so an ORPHANED `space_packages` row — no home, no share, the state
  `scripts/migration/0016` repairs — no longer opens the agent routes either.
  The detail route already refused it; the two now speak with one voice.

- **BREAKING (CLI): `appstrate skills sync` reads the ACTIVE skills of a space,
  not merely the placed ones.** The plan reads
  `/api/packages/skills`, which IS that active set, so a skill switched off in a
  space is not
  written into the Claude Code plugin, `~/.claude/skills/` or `~/.agents/skills/`
  from it — which is what the switch means everywhere else: activation governs
  what a space OFFERS. Switching one back on brings it back at the next sync,
  since the sync re-reads that list every time.

- **The three doors are the only things that CREATE a `space_packages` row.**
  Activate, deactivate, configure — nothing else inserts it. The row is deleted
  by exactly two callers, neither of which is a door: `revokePackageShare`
  (`services/package-shares.ts`), which drops the share and the row behind it in
  one transaction, and the `keep: false` branch of
  `reconcilePlacementsAfterRehome` (`services/package-placement.ts`), which
  empties the old home a `PUT …/home {"keep_in_previous_home": false}` released.
  And one caller UPDATES a column in place on a row that is already placed —
  `setBlockUserConnections` (`services/integration-pins-service.ts`) writing
  `block_user_connections`. The per-space
  integration settings route (`PATCH /api/integrations/{id}/settings`,
  `block_user_connections`) has to materialise a row for an integration the
  deployment offers with no row yet; materialising one IS activating, so it goes
  through the activation door in its own transaction and inherits that door's
  verdict — a package the door would not activate here rolls the whole call back
  into the 404 it always answered — and writes no audit, because the door
  reports the package was already active and `package.activated` is written only
  when the answer moves. And **configuring never activates**: `PUT …/model` on a
  package merely OFFERED here answers `404 … is not active in this space`, from
  the same function as the `DELETE`'s third branch, instead of creating a row
  that would have meant "on" without the placement rule, without `<type>:share`
  and without a trace.

- **The library never hides a real placement row.** A personal space is still
  never OFFERED the deployment's integrations — an offer into somebody's own
  space is somebody else's act — but that skip now applies only to the
  placement that would have existed by construction alone. Once the space holds
  a `space_packages` row the map renders it like any other (`via: "system"`, and
  `state` from the one activation rule), because a row is a decision its owner
  made, and hiding it hid both that state and the switch that undoes it.

- **BREAKING (API): the three per-space package doors refuse an unreachable id
  in the SAME words.** `POST /api/spaces/{id}/packages`,
  `PUT /api/spaces/{id}/packages/{scope}/{name}` and its `DELETE` all run the
  catalog read before they look at anything else, so a package id the caller
  cannot reach — one homed in another member's personal space — answers exactly
  the 404 an id that does not exist answers, body for body. Two different
  `detail` strings made the doors an existence oracle for packages living in
  spaces a member's privacy says do not exist for the caller.

- **BREAKING (API): `shared_by` names a sharer only while they are still a
  member of the organization.** Both `GET /api/packages/{scope}/{name}/shares`
  and the library's `placements[].shared_by` reach the name THROUGH the
  organization's membership rows rather than through the user table, so a former
  member's name is not something a share listing can hand back. The offer itself
  survives untouched — only the attribution goes `null`, which is already the
  shape a share created by a home move carries.

- **BREAKING (API): readiness judges a declared skill by PLACEMENT, and the
  message names the repair.** `resolveDeclaredSkills`
  (`services/package-catalog.ts`) resolves the skills an agent declares through
  `placementReadFilter` + `placementShareJoin`, anchored on the home of the
  package that DECLARES them — the same placement rule every other read of a
  package obeys. So a skill that is published but homed in another space, and
  never shared with the agent's home, does not resolve, and readiness answers
  `missing_skill`. The wording it replaces asserted an INSTALLATION (`is not
installed`), an act that no longer exists; the message now states both
  repairs, because publishing alone is not one of them:
  `Required skill '…' is not available to this agent — publish it, or share it
with the agent's home space`. What a space's ACTIVATION governs is something
  else entirely — what that space OFFERS: the caller-context hints, the
  integration credentials a run may reach, the type index pages.

- **The AFPS §7.7 warnings are named for when they happen: `import-time`.**
  `services/integration-import-warnings.ts` and
  `services/agent-import-warnings.ts` (both renamed), their OpenAPI descriptions
  and the `warnings` array on `POST /api/packages/import-bundle` all say
  import-time — the moment those checks actually run. Nothing about placing a
  package produces them.

- **BREAKING (API): an index lists what the space can LAUNCH — the ACTIVE set,
  and nothing else.** `GET /api/agents` and
  `GET /api/packages/{agents|skills|mcp-servers|integrations}` read one rule,
  `activeHereSql(spaceId)`: placed here and switched on, or shipped here with no
  row saying otherwise. It is the same expression the run gate and the
  caller-context hints the chat and `get_me` serve read, so a page cannot offer
  a control the doors would refuse, and a launcher is never rendered greyed. Two
  questions, two pages: what is PLACED here and in what state is **Packages de
  cet espace** — the library — which carries the origin, `Proposé` / `Désactivé`
  / `Actif`, and one switch per row. Taking up an offer, switching a package
  back on and switching a shipped integration on all happen there; the index
  never shows a pending offer or a switched-off row, and its empty state names
  the library. A switched-off package is still fully reachable: its detail
  answers 200, opens from the library or from its URL, stays editable by
  whoever holds its home's `write`, and carries a one-line **Désactivé dans cet
  espace** banner with an **Activer** button. `GET /api/agents` is served by
  `listActivePackages` — named for what it returns — and `listOrgItems` answers
  for the other three types from the same predicate.

- **BREAKING: every read of a package answers with ONE definition.** The file
  explorer — `GET /api/packages/{scope}/{name}/files` and `…/files/content` —
  and the detail pages of skills, integrations and mcp-servers —
  `GET /api/packages/{skills,integrations,mcp-servers}/{scope}/{name}` — no
  longer serve the draft to every reader. With no `?version` they answer the
  same effective selector the agent detail page renders
  (`defaultDefinitionSelector`: the draft for a caller who may write the
  package, the latest published version for everybody else, and the draft when
  nothing is published at all), and an explicit `?version=draft` is the author's
  act it is on every other route, refused to everybody else with
  `403 draft_not_writable`.

  The explorer was the last door where the word `draft` bought bytes the run
  route refuses, and the widest one per request: a caller who loops the index
  has the working copy on disk. **For the CLI, the draft sync is the author's
  sync**: `appstrate skills sync --source draft` now needs write authority, and
  the default `--source published` is unchanged for everyone.

  The three detail pages were not an escalation — reading a draft is open to
  every reader of the package by design — but they made the question have two
  answers: the Content tab of a published skill showed the author's working
  copy while its own Files tab, in the same second, showed the published bytes.
  `content`, `manifest` and every field projected from the manifest (`name`,
  `description`, `version`, `manifest_name`) now move together with the new
  required `OrgPackageItemDetail.definition`; these three routes gain the
  `?version` selector the agent detail already had, with the same
  `draft_not_writable` refusal and a `422 version_artifact_unavailable` for a
  published archive whose primary file cannot be read. A mutating call echoes the
  draft it just wrote, and a SYSTEM package reports `definition: "published"` —
  its stored tree IS the definition the platform ships — while still refusing a
  named `draft` like everybody else's.

- **A draft export resolves its dependencies exactly as a draft run does.**
  `GET /api/agents/{scope}/{name}/bundle?source=draft` puts the agent's DRAFT
  at the root — the half `agents:write` gates — and every transitive
  dependency at the PUBLISHED version its manifest range selects, against the
  published catalogue. That is what a server-side `version=draft` run without
  `dependency_overrides` executes, and an export answering anything else
  handed the CLI different bytes from the ones the platform runs: the closure
  used to be walked against draft state, so exporting shipped the working copy
  of a skill the run route refuses in the same request. A dependency no
  published version satisfies now fails the export the way it fails the run —
  the same `422 dependency_unresolved`, naming the dependency — instead of
  falling back. Running a dependency's working
  copy stays the one act that says so, `dependency_overrides`, with its own
  write gate.

- **A `dependency_overrides` key that names no declared dependency is a `400`,
  not a `403`.** Whether the key means anything at all is decided against the
  EFFECTIVE manifest — the definition the launch will execute — before whose
  working copy it would have been, on `POST /api/runs`,
  `POST /api/runs/remote` and both schedule writes. A typo in a dependency id
  otherwise came back as `403 draft_not_writable`, sending its reader after a
  grant they do not need for an act the launch would never have performed.

- **Re-sending a schedule's stored selector is not asking for it again.**
  `PUT /api/schedules/{id}` judges `version_override` and each
  `dependency_overrides` entry only when the body CARRIES the field and its
  value DIFFERS from the one the row holds. A holder of `schedules:write` can
  therefore edit the cron or the input of a draft schedule they did not
  author, and it is MOVING a schedule onto the draft — or onto a dependency's
  draft — that asks for `<type>:write` and can answer
  `403 draft_not_writable`. Creation judges whatever is present, there being
  no stored value to compare against. The schedule form sends
  `version_override` only when it moved, so the refusal that remains is a
  refusal of something the editor actually asked for.

- **A package read no longer publishes its home space's id to callers who
  cannot see that space.** `home_space_id` on `AgentDetail`, `OrgPackageItem`,
  `OrgPackageItemDetail` and `GET /api/library` is now the home's id **only when
  the caller reaches that space**, and `null` otherwise — so a package homed in a
  member's personal space and shared into a team space no longer hands
  everyone in that team the id of a private workspace. Each of those four shapes
  gains **`home_writable: boolean`**, the server's own verdict on whether this
  caller may write the package (the exact predicate the write routes enforce).
  Read `home_writable`, never the id, to decide whether to offer an edit: the
  dashboard now does exactly that, and its client-side derivation of write
  authority is gone.

- **One archive-path rule, everywhere a package's files are written or read
  back.** Importing a ZIP already dropped an entry named with a `..` segment, an
  empty segment (`dir//file`, a leading or trailing `/`), a backslash, a `\0` or
  the `__MACOSX/` prefix; it now also drops one carrying a `.` segment
  (`./notes.md`) or a Windows drive prefix (`C:/notes.md`). Those two were
  already refused by `appstrate skills sync` when it writes the file to disk, so
  a package could hold a path the platform accepted and the CLI called
  malformed — which failed the whole sync, not just that entry. The write route
  refuses the same set outright (`400`), and the CLI reads the rule from the
  platform instead of restating it.

- **`runs:read` now means the runs you launched, and nothing else.** Your manual
  runs and the runs of your own schedules — not a colleague's, not an
  end-user's. The space-wide view is a permission of its own, **`runs:read-all`**,
  held by the `admin` and `builder` presets and grantable to a custom role or an
  API key; the `operator` and `viewer` presets do not hold it, so **an existing
  operator stops seeing other members' runs**. It narrows every surface a run
  reaches — the run list, an agent's run list, run detail, logs, cancel, the
  in-flight counts and `last_run` on the agents pages, a schedule's run list,
  `rerun_from` (replaying a run returns its input), the run outputs in the file
  gallery, and the realtime streams (`run_update`, `run_log` and `run_metric`
  carry only your runs, and the single-run stream refuses one you may not read)
  — and a run you may not read answers `404`, never `403`. Bulk-deleting an
  agent's runs takes `runs:read-all` alongside `runs:delete`: it spans the whole
  space. The three realtime channels now answer one uniform rule: the `run_log`
  and `run_metric` payloads carry the run's actor, which the log channel had no
  way to read before and so could not gate on at all.
  `GET /api/runs?user=me` is now strictly your own runs for every caller,
  end-user and actor-less runs included, whether or not you hold `read-all`,
  and composes with the other filters (`kind`, `status`, dates,
  `chat_session_id`) instead of ignoring them.
  Attaching a file to a chat reads as wide as the gallery you picked it from:
  `ChatAttachmentRequest.permissions` (`@appstrate/core/chat-contract`) carries
  the caller's set, so a `runs:read-all` holder attaches a colleague's run
  output and everyone else attaches only their own.

  **OPERATOR ACTIONS.** The `run_log` gate lives in a trigger body the API
  installs at boot (`createNotifyTriggers`), not in a migration, so a replica
  still running the previous version re-installs the actor-less body and the new
  replicas then drop every `run_log` frame for a subscriber without
  `runs:read-all` — silently, and fail-closed. Deploy every API replica in one
  step; a single-replica deployment is unaffected.

- **The commercial module stores its tables in the platform database.**
  `@appstrate/module-ee` does not run a PostgreSQL database of its own: it reads
  `DATABASE_URL`, opens its own pool on it and migrates its seven `ee_*` tables
  there at `init()`. Two
  journals in one database — it records what it applied in
  `drizzle.ee_migrations` and never writes the platform's
  `drizzle.__drizzle_migrations`, so the Apache-2.0 schema in `packages/db`
  still declares no `ee_*` table and the licence boundary has not moved. One URL
  to back up and one to restore, and no auto-created database whose failure mode
  was a wrong name silently starting every organization on an empty free plan
  while Stripe kept charging them. The module needs PostgreSQL outright: under
  tier 0 (PGlite, no `DATABASE_URL`) it refuses to start, naming `DATABASE_URL`.
  Its remaining variables are the four `STRIPE_*` and the four
  `EE_RECONCILIATION_*` (`INTERVAL_SECONDS`, `BATCH_SIZE`, `REPLAY_WINDOW`,
  `MAX_GAP_SECONDS`).

  **OPERATOR ACTIONS.** None of its own: this entry and the in-tree move below
  ship together, so a deployment coming from `@appstrate/cloud` has ONE upgrade
  path and it is written out under that entry. A new deployment needs nothing.

- **The commercial module moved into this repository as `packages/module-ee`,
  under its own licence.** The `appstrate/cloud` repo no longer holds code: the
  Stripe billing, credit quotas, usage metering and billing managers now live in
  the public tree, source-available under `packages/module-ee/LICENSE` rather
  than Apache-2.0 (`bun run verify:license-boundary` enforces the split file by
  file). It is still opt-in and still inert when absent from `MODULES` — the
  specifier is now `@appstrate/module-ee` — and it ships inside the single
  `ghcr.io/appstrate/appstrate` image, so there is no second image, no separate
  release, and no `@appstrate/core` peer range to keep in lockstep
  (`workspace:*`). `CLOUD_DATABASE_URL` disappears rather than being renamed —
  the module reads `DATABASE_URL` (the entry above) — while
  `CLOUD_RECONCILIATION_{INTERVAL_SECONDS,REPLAY_WINDOW,BATCH_SIZE}` become
  `EE_RECONCILIATION_*`. The module's own migration `0005_rename_ee_tables`
  renames its seven tables off the `cloud_` prefix for a database that runs the
  chain — a fresh install — with every index and constraint Postgres had named
  after them; an existing deployment's rows reach the `ee_*` names through the
  move below instead, which is why that move accepts a `cloud_*` source.

  **OPERATOR ACTIONS.** One path, for a deployment coming from
  `@appstrate/cloud`; a new one needs none of it. Rehearse all of it on a
  restored copy of both databases and note the per-table counts. Stop the
  platform (let the running runs drain) and `pg_dump` the billing database as
  the safety net. **Do not touch `MODULES` yet**: the build still in service
  does not carry `packages/module-ee`, so naming it is fatal to that build
  exactly as `@appstrate/cloud` is fatal to the new one — every declared module
  is required, the loader throws, and the container crash-loops without binding
  a port. It is swapped at the END, with the new image, and
  `scripts/migration/README.md` step 5a is where the runbook puts it.
  Move its rows into the platform database with
  `bun scripts/migration/0010-ee-tables-into-platform-db.ts --apply`,
  `EE_SOURCE_DATABASE_URL` = the EXACT value `CLOUD_DATABASE_URL` held and
  `DATABASE_URL` = the platform database; without `--apply` it only counts, and
  a dry run first is the point. A `cloud_*` source at migration level `0003` is
  the expected shape — it detects the prefix, copies the columns both sides
  share (`billing_email` and `billing_cc` take their defaults, `ee_billing_managers`
  copies nothing), migrates the target and copies in one transaction, then
  prints a per-table source/target count that must be the rehearsal's. It
  refuses (exit `1`, nothing written) a source mixing both prefixes, an
  `ee_`/`cloud_` table it does not move, a source column the target does not
  declare, or a target already holding `ee_*` rows — so a second `--apply`
  refuses rather than double-counting; a missing variable exits `2`. Then delete
  `CLOUD_DATABASE_URL` and, if they were set, re-spell the three
  `CLOUD_RECONCILIATION_*` keys `EE_RECONCILIATION_*` or they silently revert to
  the defaults (`300`, `200`, `100`); the four `STRIPE_*` keys are unchanged.
  `EE_DATABASE_URL` never existed in a release — do not set it, nothing reads
  it. The cutover is verified by the script's own per-table count table, which
  must read source = target on every row. Deploy, then check the boot log for
  `Module loaded` with `"id":"ee"` and `billing sweeper started`, and that
  `select count(*) from drizzle.ee_migrations` on the platform database counts
  as many entries as `packages/module-ee/drizzle/migrations/meta/_journal.json`
  holds — read the journal rather than a number written here; it is eight today
  (`0000_init` … `0007_bigint_cost_credits`). Keep the old database read-only
  (`REVOKE`) for a week, then `DROP DATABASE`; until
  that drop the rollback is the previous image with `CLOUD_DATABASE_URL`
  restored, losing only writes made on the platform copy after the cutover.

- **A key is renamed through its edit dialog only.** The inline click-to-edit
  label in the credentials table is gone (`InlineEditableLabel` deleted).

- **A custom-endpoint credential is named after its host.**
  `POST /api/model-provider-credentials` without a `label` defaults to
  `<host> · <provider display name>` (`localhost:11434 · OpenAI-compatible
(custom)`) when a `baseUrlOverride` is supplied; deduplication unchanged.

- **The model form is one arrangement for every provider: pick the provider,
  describe the endpoint, then pick or type the model.** `baseUrlOverridable`
  puts the "Type d'API" and base URL on screen (every such entry collapses
  into one "Endpoint personnalisé" picker row); `authMode` decides key or
  connection. The endpoint block is shared with the credentials tab. The model
  step is one searchable checkbox list for every provider — `catalogue` /
  `endpoint` badge, "Tout sélectionner", "Ajouter N modèles" — fed by the
  vendored catalog ("Recommandés" / "Tous les modèles"; filtered by what the
  plan serves for a subscription), the OpenRouter live search, or "Détecter
  les modèles" for a custom endpoint. A catalog pick is created from its id
  alone, so the weekly catalog refresh keeps reaching it; a detected or
  searched row ships what described it (OpenRouter rate included).
  "Configurer manuellement" types the id in (not for a subscription). An edit
  is always the typed-in arrangement, provider locked, credential as a chip.
  The `__custom__` model sentinel and the OpenRouter combobox are removed.

- **Several models at a time.** One `POST /api/models` per checked row against
  the one key they share (created first when typed inline). A refused model
  keeps the dialog open with the failed ids checked; a retry binds to the key
  already created. The "Mes clés" picker of an overridable provider lists every
  key saved for it, whatever URL is typed, and picking one fills and pins the
  base URL. The credentials list's `providerId` is documented as always set for
  a `custom` credential.

- **Limits and capabilities behind one toggle, "Définir moi-même les limites
  et capacités".** Off, a sentence states the two ends of the fallback chain the
  server actually walks — the catalog entry when the model is known, the runtime
  defaults otherwise (128k context, 16k output tokens, text only, no reasoning).
  The row override in front of them is not spelled out, because a row with an
  override is exactly the row that opens the toggle ON. On, every field ships,
  an unticked box included. On an edit, toggle off or a blanked limit sends
  `null` and drops the stored override. The
  toggle opens on only when the row differs from its catalog entry, so a
  catalogued model never gets the catalog's numbers frozen as overrides. The
  "Avancé" fold and its "détection automatique du SDK" copy are removed.

- **Model discovery lists the provider's models in one guarded pass.**
  `discoverAvailableModels` sends a guarded `GET <base_url>/models`
  (`listServedModels`) and follows that listing's own cursor for as long as it
  declares one — at most 10 pages or 1000 models, and `truncated` when either
  cap cut the read short. Each page is parsed per
  `apiShape` (`{ data: [{ id }] }`, or `{ models: [{ name: "models/<id>" }] }`
  for the Google shapes), and it persists the discovery candidates present in it
  as `available_model_ids`. An auth failure, an unreadable listing, a 429 that
  survives one retry, a listing a page or model cap cut short, or an empty
  intersection leave the previous list untouched — intersecting against a
  partial view would drop the candidates sitting past the cut.

- **Wire change** — `POST /api/model-provider-credentials/{id}/refresh-models`
  answers `candidate_count` in place of `probed_count` (the candidates
  considered; static providers report theirs instead of 0).

- **`appstrate self-update`, `scripts/bootstrap.sh` and `scripts/bootstrap-runner.sh`
  resolve "latest" by listing GitHub Releases and picking the newest platform
  `v<semver>` one, never through `releases/latest`.** GitHub's "latest" is
  whichever non-prerelease Release was created last, whatever its tag; the
  `make_latest: false` on the npm workflows (`cli@`, `core@`, `afps-shared@`)
  keeps it correct only as long as every future workflow and every hand-made
  Release remembers the flag. The consumers now filter by tag themselves
  (drafts and prereleases skipped, as before), so a stray Release can no
  longer point an update at assets that do not exist. The two halves walk the
  list differently, on purpose. The shell scripts read pages of 30 (5 at most)
  and stop at the FIRST page holding a `v*` Release, taking it in creation
  order — no `sort -V` on macOS, and the rendered installer pins its version
  anyway. The CLI reads pages of 100 (2 at most) and does not stop at the first
  page carrying a candidate: it collects every page, then takes the HIGHEST
  version across all of them, because creation order and version order diverge
  whenever a hotfix is cut for an older line — so the first page holding a
  candidate can hold the lower one, and such a hotfix is not "latest". The CLI
  names the releases it skipped when no `v*` one is found; `releaseUrls` no
  longer has a `latest/download`
  branch because nothing reaches it any more.

- **BREAKING (API keys): `GET /api/schedules/{id}/runs` asks for a run-read
  permission on top of `schedules:read`.** The response names schedules but
  every field of a row is a run — input, result, checkpoint, error, context
  snapshot, cost — and `schedules:read` alone is a legal, grantable scope set,
  so a credential holding only it read the full enriched run projection. Without
  `runs:read-all` a colleague's schedule now lists nothing, the same predicate
  every other run list follows.

- **BREAKING (API keys): `POST /api/profiles/batch` asks for `members:read`.**
  Resolving user ids to display names IS the org directory, read one page at a
  time, so it carries the permission the member list carries. A `guest` — the
  org role defined as "member reads minus `members:read`" — put names on ids and
  learned membership from which ids came back empty. Re-mint a key that needs
  the lookup with `members:read`.

- **BREAKING: the per-space SMTP and social-provider routes ask for membership
  of the space they name.** They address one space by path param but sit outside
  the space-scoped prefixes, so no space context ran for them and a token
  holding only `spaces:read`/`spaces:write` reached any space in the
  organization. They now enter the named space through the core seam (404
  outside the org, 403 `not_a_space_member`, 404 for a `private` space) and take
  the space-level `space-settings:write`, the same permission
  `PATCH /api/spaces/{id}` takes. A space-pinned API key is held to its own
  space first, since its membership resolves from its creator.

- **BREAKING: a creator's own `keep` / `delete` right over a file is capped by
  the credential the request arrives on.** Ownership is not a role grant, so
  `permissions` never bounded it and a key minted without `files:delete`
  inherited its creator's whole file lifecycle. A cookie session stays
  unbounded; an API key or token keeps the right only while its scopes name
  `files:delete` — which the `operator`, `runner` and `viewer` presets do not
  carry, and which the end-user JWT scope set no longer admits, so an end user
  no longer deletes its own upload. The file DTO's `capabilities` reports the
  same ceiling the two enforcement points apply.

- **Eleven agent routes prove the permission before they resolve the agent.**
  `requireAgent()` answers 404 on an unknown agent, so running it first told a
  caller with no `agents:read` at all whether a given agent exists — a
  403-vs-404 oracle over a space's private catalog. The permission middleware is
  registered first on every one of them now, so such a caller gets 403 whatever
  name it asks for. Pinned by
  `test/integration/middleware/agent-lookup-permission-order.test.ts`.

- **Operators: count duplicate `org_models` bindings BEFORE the drizzle batch,
  and run `scripts/migration/0013` if there are any.**
  `0062_org_models_unique_binding` adds a partial unique index over
  `(org_id, credential_id, model_id)` for un-aliased rows, so a database already
  holding a duplicate cannot take the batch — the `CREATE UNIQUE INDEX` raises
  23505 and rolls every pending migration back. `0013` keeps the oldest row of
  each binding and repoints the org default, the space package, the schedule
  override and `llm_usage.model` at it in one transaction. Most installations
  count zero and never run it; the count query is in
  `scripts/migration/README.md`. From this release the two model writes answer
  `409 model_already_added` (carrying `existing_model_id`) instead of minting a
  second row. Aliased rows stay exempt — several aliases over one backing model
  is the alias pattern working, and their spend is meant to report apart.

- **Operators: the two billing-sweep knobs share one read budget, and the module
  refuses to boot above it (`@appstrate/module-ee`).**
  `EE_RECONCILIATION_BATCH_SIZE + EE_RECONCILIATION_REPLAY_WINDOW` must not
  exceed 1000, the platform's `usage.list` ceiling: a pass reads the replay
  window ON TOP of the batch, so a larger sum does not read more — it shrinks
  the forward slice below the batch size, which makes raising the batch to clear
  a backlog lower throughput with nothing saying so. Refused at boot rather than
  clamped for exactly that reason. New optional
  `EE_RECONCILIATION_MAX_GAP_SECONDS` (default 86400, `0` disables) bounds how
  long the sweep may have been absent before it refuses to resume over the gap
  it left, rather than billing a whole disabled window against today's quotas.

- **`appstrate logout` ends non-zero when the OS keyring keeps its copy of the
  token.** Every cleanup step still runs — the credentials file is cleared, the
  profile deleted, the synced skills taken off the disk — and the keyring
  refusal is printed with its remedies; the exit code is what lets a script
  chaining on `appstrate logout` tell a completed sign-out from one that left a
  usable token in the store. An operator who opted into
  `APPSTRATE_ALLOW_PLAINTEXT_TOKENS=1` never had a keyring entry and still
  exits 0.

- **`EE_RECONCILIATION_INTERVAL_SECONDS=0` pauses metering only.** The
  module's `init()` always arms its maintenance tick (300 s), so the two things
  that tick does — the fleet-wide storage-entitlement resync and the retry of
  Stripe cancellations left unconfirmed — keep running while the sweep itself is
  paused; the value is no longer a way to run the module with no timer at all.
  What the maintenance tick does NOT do is touch `ee_billing_cursor`: every
  writer of that watermark sits on the paused path, so the watermark freezes for
  the whole pause. Consequence to plan for: un-pausing is a resume over a gap,
  and `assertCursorResumable` refuses to boot past
  `EE_RECONCILIATION_MAX_GAP_SECONDS` of it. (#1326)

- **`appstrate skills sync` treats a revoked organization as an empty source.**
  When `GET /api/spaces` answers 403, every skill the sync materialized from that
  organization is removed and the run exits 0 with a note on stderr; a
  `--space` flag typed on that run fails instead, because you typed it just
  now. (#1362)

- **Operators: every enabled Stripe webhook endpoint must pin the API version
  the module pins** (`STRIPE_API_VERSION` in `packages/module-ee/src/stripe/client.ts`).
  The live contract suite fails on an endpoint left at the account default or
  at an older version, because webhook payloads are rendered at the endpoint's
  version, not the SDK's. (#1332)

- **Operators: `scripts/migration/0010` tolerates a target the module has
  already booted against.** The watermark `init()` seeds in `ee_billing_cursor`
  is replaced by the source's; any other billing row on the target still
  refuses the copy. (#1318)

- **Entering a role preview reports the server's own refusal.** A refused
  `X-View-As` surfaced as one generic "could not start" message; the dialog now
  reads the refusal code (`invalid_view_as`, `view_as_unsupported`,
  `view_as_forbidden`, `view_as_not_found`) and shows the copy written for it,
  keeping "try again" for a failure the server named nothing for. The shared
  wording is "Preview unavailable" / "Prévisualisation indisponible".

- **Every rate limit keeps a per-process budget behind Redis.** Each limiter the
  platform builds — auth, OIDC, run, proxy — now carries a `RateLimiterMemory`
  insurance limiter of the same points and duration
  (`apps/api/src/infra/rate-limit/redis-rate-limit.ts`). While Redis is
  unreachable the store rejects with an `Error` rather than a decision, which
  Better Auth's limiter turns into a 500 on every `/api/auth/**` route; the
  insurance budget answers instead, so a Redis outage degrades each limit from
  per cluster to per process for its length rather than removing it or refusing
  the call. A rejection that still reaches a caller means both backends failed.

### Fixed

- **Restore MinIO image pulls for CI, development and self-hosting.** Compose
  files use the official `quay.io/minio` repositories after Docker Hub stopped
  serving the referenced images. Existing release tags are preserved and all
  references pin verified multi-platform digests. The test fixture replaces
  `latest` with the server release already used by the Tier 3 example.

- **Typing fast into a Monaco pane no longer drops characters.** The agent
  prompt editor, the package JSON tab and the new file editor fed Monaco a
  controlled `value` from React state, and `@monaco-editor/react` applies a
  controlled value as an after-commit effect that rewrites the whole model when
  it differs from the editor's text. Under React's batching, a keystroke that
  landed between `onChange` and the render carrying it was overwritten by the
  older string, silently and with `onChange` suppressed — `print(1)` typed on a
  loaded machine arrived as `prin1)`. Every authoring pane now seeds Monaco once
  (`defaultValue`) and receives text it did not type as a remount, keyed by
  what changed it (another file, a discarded draft, a re-read server copy).

- **Idempotent run retries enforce current permissions and input visibility.**
  The request fingerprint includes its method, URL and body; using the same key
  for a different route or version returns `422 idempotency_conflict` without
  executing again. Existing cache entries without a request fingerprint also
  return 422 until their 24-hour TTL expires. On deployment, reconcile the
  original resource before issuing a new key for such a retry.

- **Stripe deliveries use the current subscription for plan and quota.** Late
  updates and checkout completions preserve the current entitlement and billed
  consumption. Subscription creation refuses an unknown live price; notifications
  continue to describe the historical transition, after commit.

- **Pricing refresh refuses missing rates before writing catalog files.**
  `refresh-pricing-catalog.ts --apply` stops if an existing model or token rate
  disappears upstream. Resolve the catalog entry explicitly before applying;
  missing prices cannot silently replace existing prices during a refresh.

- **The hosted connect portal stops burning a link over a refusal that cost
  nothing upstream.** A package whose auth strategy cannot begin an OAuth flow
  was answered 500 with the link's `jti` already consumed, so the retry the page
  offers was a dead end; that branch releases the `jti` now, like the scope
  resolution beside it. The 403 advice follows the same fork: a link whose OAuth
  client is auto-provisioned stays burned — releasing it would let one
  ten-minute link replay an upstream registration on every click — and its
  message asks for a new connection link instead of telling the caller to reopen
  the one that will answer 410.

- **A Plus subscriber is no longer handed a Pro-only Codex model (#1357).**
  `gpt-6-astra` is recommended by the vendor only from Pro plans up, but it sat
  in the Codex `featuredModels` list — which is not merely a picker section:
  the platform auto-seeds every featured id into `org_models` on first
  connection and promotes the first inserted row to the org default. A Plus
  subscriber was therefore given a model their plan refuses, and found out at
  the first run. The two documented Pro-only ids (`gpt-6-astra`,
  `gpt-5.3-codex-spark`) are now named in one place — `PRO_PLAN_MODEL_IDS` in
  `@appstrate/module-codex`, with the vendor page that says so — and are kept
  in `modelDiscoveryCandidates`, where a Pro subscriber selects them
  deliberately, and out of `featuredModels`, which the platform applies on
  everyone's behalf. A test pins both halves, so featuring a plan-gated id
  fails CI rather than reaching a picker. Plan tiers appear in no vendored feed
  and `SUBSCRIPTION_COMPLIANCE.md` forbids asking the vendor, so the
  hand-written list is the whole mechanism.

- **The hosted connect portal names the missing OAuth client instead of a
  generic "please try again" 502 (#1263).** Opening a `connect_url` for an
  oauth2 auth in a space with no registered client — and no system client or
  auto-provisioning to fall back to — rendered "Could not start the connection.
  Please try again." with a 502, although the condition is a configuration gap
  that no retry can clear. The programmatic `POST …/connect/oauth2` already
  answered the same case with a 403 naming the action ("Administrator must
  register OAuth client credentials…"); the catch around the hosted dispatch
  swallowed that error, and the auto-provisioning failure written to be shown
  verbatim with it. A client-side (4xx) refusal from the OAuth strategy now
  reaches the popup with its own STATUS — and generic wording, not the
  `ApiError`'s own detail, which names operator artefacts (a client row id,
  `CONNECTION_ENCRYPTION_KEY`, an upstream AS's prose) on a route that carries
  no session; the detail stays on the log line. The single-use link is
  handed back rather than burned — nothing was minted on its strength — so a
  retry once the client is registered works from the very same link instead of
  the previous second misleading "This connect link has already been used."
  Transient and unknown failures differ in what is left: they keep the 502 and
  the burn, since one of them may have gone half way.

- **Deleting an organization reserves the deletion before any module tears
  anything down (migration `0058`).** `DELETE /api/orgs/:orgId` checked
  deletability without a lock, emitted `onOrgDelete` — where modules cancel a
  Stripe subscription and drop rows of their own — and only then opened the
  transaction that re-checks in-progress runs and refuses when it finds any. A
  run admitted in that window turned the refusal into a surviving organization
  stripped of what the handlers had already destroyed, with no repair path. The
  check and a `organizations.deleting_at` stamp now commit together under the
  per-org advisory key run admission takes, and `createRun` refuses a reserved
  organization (409 `org_deleting`), so the decision cannot be invalidated
  behind the modules' back. Chat admission and `/api/llm-proxy` refuse a reserved
  organization with the same 409, because a chat turn is not a `runs` row and
  the deletability count never saw it — usage admitted there would be
  cascade-deleted unbilled. A DELETE that fails after the reservation leaves it
  standing and can simply be retried; module `onOrgDelete` handlers must
  therefore tolerate a second call for the same organization. The reservation is
  visible: `deleting_at` is on the organization wire object (`GET
/api/orgs/{orgId}` and the listing), null on every organization not being
  deleted. The migration is one nullable column and rewrites no row.

  **OPERATOR ACTIONS.** None, unless a DELETE was abandoned. The platform never
  lifts a reservation — retrying the DELETE is the recovery, and it is the only
  one, because module handlers that already ran cannot be undone. An operator
  who decides to abandon a deletion instead can clear the stamp with
  `UPDATE organizations SET deleting_at = NULL WHERE id = '<org-uuid>';`. That
  is safe ONLY when no `onOrgDelete` handler ran — i.e. the DELETE failed at the
  reservation itself, which answers `400 delete_failed` with `runs are in
progress` and emits nothing. Once a handler has run the organization is
  already gutted (the subscription is cancelled, the billing rows are gone) and
  clearing the stamp returns a broken organization to service; finish the
  deletion instead.

- **Revoking an API key requires `api-keys:revoke` in the key's own space.**
  The guard answered for the space the request carried and the service then
  updated org-wide, so a delegated administrator of one space could revoke a
  key of a private sibling space, given only its id. A key whose space the
  caller cannot reach now answers with that space's own wall (404 for a private
  one, 403 `not_a_space_member` otherwise). An API key still revokes only inside
  the space it is pinned to. The request re-enters the key's space before it
  writes, so the audit row names the KEY's space, not the space the request came
  in through.

- **Integration OAuth clients are `integrations:configure`, not
  `integrations:install`.** Registering, rotating, deleting a BYO OAuth client
  and choosing the default one are governance (RBAC spec §3.4), and `install`
  is API-key-grantable — so a key could swap the OAuth application a whole
  space authenticates through. The four routes now require the session-only
  permission the SPA already gated them on. **OPERATOR ACTION: an API key that
  registered, rotated or deleted a BYO OAuth client, or set the default one, now
  gets 403 on those four routes — do that work from a session.**

- **The realtime streams resolve the same org half as HTTP.** SSE runs outside
  the auth pipeline and rebuilt the caller's org permissions without the grants a
  module makes to one named principal, so an ee billing manager reached every
  HTTP route their grant opens and none of the streams. The stream now reads
  `principalGrants` exactly as the pipeline does, and its audit rows name the
  session transport rather than the credential the query parameter carried.

- **A malformed `space_id` in a space assignment answers 400, not 404.**
  `space_assignments[].space_id` on an invitation and on an OAuth signup policy
  is shape-checked (`spc_` + a UUID); anything else is `400 Malformed space id`
  instead of a 404 that reads as "that space was deleted".

- **Billing: deleting an org with no billing account still clears its billing
  state (`@appstrate/module-ee`).** The handler returned as soon as it found no
  account row, leaving the org's usage buckets and its billing managers behind —
  rows naming an organization that no longer exists. The cleanup now runs for
  every org, and the account row is only what decides whether Stripe is called.

- **Billing: `POST /api/billing/checkout` and `/plan` answer 404 for an org with
  no billing account (`@appstrate/module-ee`).** They answered 503, which tells a
  client to retry something no retry can fix.

- **A disabled activation checkbox in the library says why.** The row names the
  reason — a system package, the permission the caller lacks in that space, or a
  home they may not share out of — and shows nothing at all while permissions
  are still loading, rather than a bare disabled box that reads as a broken
  control.

- **The billing managers card no longer clears itself when the member roster
  fails to load.** Without the roster every saved manager read as "no longer a
  member", which made the list dirty and turned Save into a `PUT` of the empty
  set. The card stops at an error state instead.

- **The models page stops asking for credentials a member cannot read.** The
  credentials list and the provider registry are both behind
  `model-provider-credentials:read`; they are now fetched only when the caller
  holds it, instead of collecting two guaranteed 403s per visit.

- **A role can be repaired after a module is unloaded.** The role editor
  rendered only the permissions it could name, kept the rest selected
  invisibly, and resent them on every save, which the server refused with a 400
  no control could clear. Permissions the platform no longer knows are now
  listed as unavailable, with a way to remove them.

- **Billing: a Stripe cancellation that fails on org deletion is now retried
  instead of forgotten (`@appstrate/module-ee`).** `onOrgDelete` logged the
  failure and deleted the billing account anyway, so the subscription id died
  with the row: a Stripe blip left a subscription charging a customer every month
  for an organization that no longer existed, with nothing able to name it. The
  intent is now stamped on `ee_billing_accounts.cancel_requested_at` before the
  call, the rows survive an unconfirmed cancellation, and every billing tick
  retries them until Stripe confirms — a subscription Stripe no longer has counts
  as confirmed, and a second `onOrgDelete` for the same org is a no-op.

- **Billing: the shutdown drain no longer closes the database under a running
  storage reconcile (`@appstrate/module-ee`).** It snapshotted the in-flight
  sweep and reconcile once, at entry, but the tick starts the reconcile from
  inside the very promise that snapshot awaits — so a shutdown entered mid-sweep
  returned the moment the sweep ended and `closeEeDb()` ran underneath a
  reconcile that had begun in between. It now re-reads both handles after every
  wait, and its timeout is a constant rather than a parameter no caller passed.

- **Billing: upgrading a paying organization no longer creates a second
  subscription (`@appstrate/module-ee`).** The plan picker always opened Stripe
  Checkout, and Checkout only ever CREATES — so an org that already subscribed
  came out of an upgrade with two live subscriptions and two charges.
  `POST /api/billing/checkout` now refuses an account whose subscription is one
  Stripe still HOLDS — `active`, `trialing`, `past_due`, `unpaid`, `paused` or
  `incomplete` (`409 subscription_exists`) — because Checkout only creates, and
  Stripe holds all six. The new `POST /api/billing/plan` (`billing:manage`,
  5/min) moves the existing subscription's price item onto the chosen plan with
  proration. Which door a plan click opens is the server's answer, not the
  dashboard's guess: `GET /api/billing` carries a `plan_action` field
  (`checkout` | `plan-change` | `portal`) and the SPA follows it. Downgrading to
  free is unchanged — it is a cancellation, taken through the Customer Portal.

- **Billing: an old subscription's events no longer destroy the active one
  (`@appstrate/module-ee`).** Every subscription-scoped Stripe webhook matched on
  `metadata.orgId` alone, which says which org OWNS a subscription and not that
  the org is still on it — so a `customer.subscription.deleted` for a replaced
  `sub_old` downgraded the live `sub_new` account to free with zero credits while
  Stripe kept charging it. Reversed order and late delivery did the same through
  `customer.subscription.updated` and `invoice.paid`, and a superseded
  subscription's dunning notice reached the customer as if their current plan
  were failing. Each handler now writes only to the account carrying that exact
  subscription id, and an event about any other subscription is logged and
  ignored. The three handlers whose job includes ATTACHING one — checkout
  completion, subscription creation and the first paid invoice — also accept an
  account with no subscription, and one whose id names a subscription Stripe no
  longer HOLDS: only `customer.subscription.deleted` nulls the column, so an org
  sitting at `canceled` (or one whose `deleted` event was lost) still carries a
  dead id, and pinning on the id alone dropped its next paid checkout as
  "superseded" — charged, with no plan and no quota.
  `customer.subscription.created` additionally never rewrites an account already
  on that subscription: a creation event delivered late carries creation-time
  status and plan, and replaying it over a subscription that has since moved
  puts the account back where it started.

- **Billing: the usage the cutover excluded is no longer billed on the second
  sweep (`@appstrate/module-ee`).** The cursor was seeded at the platform's
  settled frontier and the first pass billed nothing — as documented — but every
  later pass reads `EE_RECONCILIATION_REPLAY_WINDOW` ids BELOW the watermark to
  catch rows that commit late, and that read walked straight back under the seed
  and debited the whole history. `ee_billing_cursor.floor_id` records the seeded
  frontier once and never moves, and both the sweep and the org-deletion drain
  now select from `max(floor_id, watermark − replay window)` through one shared
  rule. `floor_id` defaults to `0` for a cursor that predates it: its original
  frontier was never recorded, and 0 is exactly the behaviour those deployments
  already had.

- **Billing: a ledger row the platform could not price is no longer settled as
  free (`@appstrate/module-ee`).** The sweep summed `cost_usd` blind, so a row
  whose `pricing_status` is `unpriced` (cost 0 because no rates were available —
  not because the call was free) was claimed as zero spend and could never be
  recovered. Rows are now claimed with their status stamped on
  `ee_billed_llm_usage.pricing_status`: `priced` is billed, `partial` is billed
  on its floor and counted, and `unpriced` or an absent status is claimed for 0
  credits so it is never double-billed and stays auditable. Each sweep pass and
  each org drain emits one `error` line with the counts and the affected orgs,
  and the counts ride the per-tick heartbeat.

- **Billing: the final drain on org deletion no longer misses a late-committed
  row (`@appstrate/module-ee`).** It started strictly above the global watermark,
  so a row of the org that took a low serial id and committed after the watermark
  passed it was debited 0 — and unlike the periodic sweep, the drain has no
  second chance: the org's ledger rows cascade away moments later. It now uses
  the same selection rule as the sweep.

- **Unit tests green again after the 2026-09-07 LiteLLM catalog refresh
  (#1277).** The refresh brought `gpt-6-astra` into `openai.json`, which
  `curated-model-drift` rightly flagged as unreviewed for Codex: the vendor
  page (https://learn.chatgpt.com/docs/models) lists it as recommended for
  ChatGPT sign-in (Pro plans and above) — from Pro plans only, so it joins the
  Codex `modelDiscoveryCandidates`, where a Pro subscriber picks it
  deliberately, and stays OUT of `featuredModels`, which the platform seeds into
  `org_models` on everyone's behalf (see "A Plus subscriber is no longer handed
  a Pro-only Codex model" above; `PRO_PLAN_MODEL_IDS` names both such ids and a
  test pins both halves). The same refresh marks the whole 5.6 family
  `temperature: "unsupported"` on the
  OpenAI API, so the `resolveCatalogDefaults` test that proves the Codex
  override rejects temperature now reads `gpt-5.4`, an id the API still
  supports it on.

- **A custom endpoint's key and models show a neutral icon.** Rows resolve
  their registry entry by `providerId` (`resolveProviderEntry`), falling back
  to the `(apiShape, baseUrl)` match only where the binding is hidden; the
  custom-endpoint entries' `iconUrl` is `custom-endpoint`, a server glyph, not
  the vendor logo of the API they speak.

- **Editing an OpenRouter key opens on its provider.** The credential form's
  picker no longer filters `openrouter` out.

- **Deleting a key a model still runs on says so.** The dialog counts the
  models on the key and disables Confirm until they are gone; a delete the
  server refuses (409 `credential_in_use`) or otherwise fails, models
  included, is reported as a toast.

- **The Playwright suite keeps its own `data/e2e/{pglite,storage}`** instead
  of inheriting `PGLITE_DATA_DIR` / `FS_STORAGE_PATH`, which pointed a second
  process at the developer's `data/pglite` (PGlite aborts with
  `RuntimeError: Aborted()` and can corrupt the first process's catalog).

- **A custom (OpenAI-compatible) model can be created from the model form
  again.** The picker submitted a client-only `__custom__` sentinel as the
  credential's `providerId` (`400 Unknown providerId`); the custom entry is now
  the registry's own `openai-compatible` provider, whose credential carries the
  shape and base URL the server reads.

- **A Dynamic Client Registration body without `scope` now yields the full
  self-service scope set (#1267).** An MCP client registering without `scope`
  got the identity scopes alone, so authorizing for `mcp:read` / `mcp:invoke`
  was bounced with `invalid_scope`. A declared `scope` is VALIDATED against that
  ceiling and then discarded: `persistOAuthClientRegistration` writes the whole
  ceiling to the row either way, so a registration declaring less is advisory,
  not a narrowing. Intersecting it back in would buy no confinement — the
  declaration is client-controlled, a registrant wanting the ceiling re-registers
  or edits its metadata document — while breaking every MCP client that
  publishes a minimal `scope` and then requests what the protected resource
  advertises. What actually bounds such a client is the ceiling itself, the
  single-audience rule at `/oauth2/token`, the consent screen and the caller's
  live org role. An already-registered client whose row predates this still
  carries the identity scopes alone, so it must re-register.

### Removed

- **BREAKING (API): the `?active=true` query parameter is gone from
  `GET /api/packages/{agents|skills|mcp-servers|integrations}`.** An index IS the
  active set now, so the parameter said nothing the bare URL does not: it is no
  longer declared in OpenAPI and no longer read by the route, and a caller still
  sending it receives exactly the body it receives without it. What used to be
  the wider listing — everything placed here, switched on or not, plus the offers
  nobody has taken up — is the space's LIBRARY, `GET /api/spaces/{id}/library`,
  which answers with `placements[]` and a `state` per space.

- **The Integrations page's Actives / Installed tabs are gone**, with their
  `integrations.tabs.*` and `integrations.empty.all` strings. The page is an
  index, so it lists the integrations the space can use; the "Installed" tab was
  a second, poorer copy of **Packages de cet espace**, which carries the origin,
  `Proposé` / `Désactivé` / `Actif` and the switch that changes it. The empty
  state of each index names that page instead.

- **The SPA's `not_installed_or_invalid_manifest` mapping is gone.** It rendered
  a message for an error code the platform has never emitted, so the branch was
  unreachable and the string it showed described a state no response could
  report. The connections modal reads the code the readiness actually writes,
  `integration_invalid_manifest`, and nothing else.

- **BREAKING (operators): the `integration_dropped` reason `not_installed` is
  gone; the value is `not_active`.** It is the marker written on a run whose
  declared integration could not be spawned, and it names the space's switch —
  the same word the routes, the audits and the library use for that act. The
  markers already written on past runs keep the old string: rewriting them would
  be a data migration, not a code change.

- **BREAKING (operators): the `package.unshared` audit field `uninstalled` is
  gone; the field is `placementRemoved`.** A revoke deletes the share and the
  `space_packages` row behind it in one transaction, and the entry says which of
  the two it actually removed — under the name the platform now gives that row.

- **A system package is no longer force-active in every space.** There is no
  "always active, immutable" lock left in the API or in the library UI: a space
  switches a shipped agent, skill or mcp-server off exactly as it switches an
  org-authored one off, and the row saying `false` survives every run. The
  deployment's default still decides where no row exists — `source = 'system'`,
  and for integrations the `SYSTEM_INTEGRATIONS` subset — so nothing changes for
  a space that has never touched the switch.

- **Three internal seams that each answered "is this package usable here" their
  own way are gone**: `getPackageWithAccess` (the loader that folded
  "not found" and "not active" into one `null`, which is why the run doors could
  not tell a caller which refusal they had hit), `getCatalogPackageType` (a
  second catalog read beside the authorization one) and `listInstalledSkills`
  (now `listActiveSkills`, reading the active set it always meant). The one
  definition of "active here" lives in `services/package-activation.ts` and
  every reader asks it.

- **BREAKING (API): `POST /api/packages/{scope}/{name}/shares/accept` is gone.**
  Taking up an offer IS activating it, and activating has one pair of doors —
  `POST /api/spaces/{spaceId}/packages` and its `DELETE` — for a personal space
  exactly as for a team one, with ownership standing in for the activation grant
  there. The accept route existed only because the activation route could not
  say "the offer is enough"; now it can, so a second door with its own authorization rule, its own
  response shape and its own audit event (`package.share_accepted`) is a
  duplicate of the happy path rather than a feature. The path is absent, so a
  caller still posting to it gets a 404 from the router. `GET …/shares` renders
  the audience as before; nothing about offering or revoking changed.

- **BREAKING (API): a placement no longer carries a version.** Migration
  **0066** drops `space_packages.version_id` and its foreign key, and everything
  that spelled it goes with it: `version_id` on
  `PATCH /api/spaces/{id}/packages/{scope}/{name}` (the body schema is `.strict()`,
  so sending it is now a 400), `version_pin` on
  `GET …/packages/{scope}/{name}/run-config`, on `AgentDetail` and on the
  space-package object in `@appstrate/shared-types`, the `409 version_in_use`
  refusal that stopped a pinned version from being deleted, the
  `update_available` flag on `LibraryPackage` with the "Mise à jour disponible"
  badge and button it fed, the re-accept update path, and the CLI's inheritance
  of the pin from `run-config` (`appstrate run` with no `@spec` runs the latest
  published version, `@draft` runs the working copy), and the launch form's
  inherit option, which is now simply **Dernière version publiée** — there is no
  pin left to inherit, and an explicit choice stays explicit. Outside its home a
  package runs the latest published version, always, so a column selecting a
  definition had nothing left to select and the guards that protected it had
  nothing left to protect. **`0066` is one-way**: a previous build reads the column at launch, on
  the detail page and in the export, and writes it through the space-package
  configuration route. Whatever it held is discarded with it — a pinned
  placement becomes a `latest` one, which is the rule from this release on.
  The window also needs `scripts/migration/0016-package-shares-backfill.sql`,
  right after `0014`: it gives every placement row sitting outside its package's
  home the `package_shares` row that now places it there, without which those
  packages vanish from the spaces running them at the first request. The runbook
  is `scripts/migration/README.md` → "Personal spaces & sharing rollout".

- **BREAKING (API): neither library shape has a `shared` section, and
  `LibraryPackage.installed_in` is gone.** Both were the old reading of the
  library as a matrix of package × space whose cell meant "there is a
  `space_packages` row here", with a lobby beside it for the offers that had no
  row yet. That shape hid the two axes that actually decide anything — the HOME
  and the SHARE — gave a package's move no representation at all, and made a
  pending offer and a package somebody had switched off the same empty cell.
  `placements` replaces both (see **Added**): an offer is a placement with
  `state: "none"`, on the package's own row and behind the same switch as every
  other space. The keys are absent from the responses rather than empty, and the
  SPA has no "Partagés avec moi" section in either view — the row itself carries
  a **Proposé** badge until somebody switches it on.

- **BREAKING (API): `POST /api/integrations/{packageId}/activate` and
  `DELETE /api/integrations/{packageId}/deactivate` are gone**, with their audit
  events `integration.activated` and `integration.deactivated`. An integration is
  activated in a space exactly as an agent, a skill and an mcp-server are —
  `POST /api/spaces/{spaceId}/packages` and its `DELETE` (see **Added**) — and a
  second family of routes for one type meant the placement rule, the offer that
  may have to be created with it and the personal-space waiver were all stated
  twice, in two authorization paths a reader had to compare. The paths are
  absent, so a caller still posting to them gets a 404 from the router. The
  permissions are untouched: `integrations:install` and `integrations:uninstall`
  are what the spaces doors ask for an integration. Audits for all four types
  are now `package.activated` and `package.deactivated`.

- **BREAKING (API): `enabled` left
  `PUT /api/spaces/{id}/packages/{scope}/{name}`.** The body is `.strict()`, so a
  request still sending it is a 400 rather than a silent no-op. Activation is its
  own act with its own pair of doors; carrying it on the configuration route as
  well meant one act had two spellings, each with its own gate, and the `PUT`
  had to classify its body to know which one it was performing. What is left on
  that route is `modelId`, `proxyId` and `generationConfig`, all three under
  `configure`.

- **BREAKING (API): `409 already_installed` is gone**, and so is
  `agent_not_installed_in_space`. Activating a package that is already active is
  the state the caller asked for, so `POST /api/spaces/{spaceId}/packages`
  answers **200** with the same body instead of a conflict — 201 stays for the
  call that actually switched it on. The run-gate refusals are renamed for what
  they now mean: `agent_not_active_in_space` (`GET …/bundle`),
  `package_not_active_in_space` (`POST /api/runs/remote`) and
  `package_not_placed` (the per-space package routes and `run-config`), since a
  space can hold a placement and still not run it. `POST /api/packages/import-bundle`
  reports `root_active` where it reported `root_installed`. The renamed
  `operationId`s on the space-package routes follow the same act:
  `listSpacePackages`, `activatePackage`, `getSpacePackage`, `updateSpacePackage`,
  `deactivatePackage`.

- **BREAKING (operators): the organization role `viewer` is retired; `guest`
  replaces it, and moving the rows is two migrations plus three scripts in ONE
  maintenance window.** A `viewer` was read-only everywhere; that is a space concern now, so
  a former viewer becomes an org `guest` plus an explicit `viewer` role in every
  space that exists at migration time — the same reach, and it does not widen
  onto spaces created later. Mapping them to `member` instead would have handed
  them every open space's default preset, which is `operator`: write access they
  never had.

  **The five files, in this order.** `packages/db/drizzle/0056_space_roles.sql`
  adds `guest` to `org_role` and creates the space-role tables;
  `packages/db/drizzle/0059_drop_org_viewer.sql` recreates `org_role` WITHOUT
  `viewer`. Both ride the same pending batch, which is applied by a ONE-SHOT
  MIGRATOR — deliberately not by starting the application — so a bad migration
  fails with its own exit code before anything binds a port. Then, after that
  batch and before the new version serves traffic, three scripts run BY HAND:
  `scripts/migration/0008-org-viewer-to-guest.sql`,
  `scripts/migration/0012-org-invitation-history-viewer-to-guest.sql` and
  `scripts/migration/0017-restore-handmoved-viewers.sql`. Between the batch and
  the scripts a row still reading `viewer` resolves no permission set at all and
  every request from that user fails, so the window covers all of it — this is
  not two deploys. **Rollback is one-way from `0056`**: it promotes
  `chat_sessions.space_id` to NOT NULL and the previous build inserts without
  it, and `0059` is one-way for the same reason. Roll forward.

  **That order only works on a database with no `viewer` rows left, which is
  what this one is.** `0059` section A raises rather than run while
  `org_members` or `org_invitations` still carry `viewer`, and drizzle applies
  the whole batch in one transaction — so on a database that still holds such
  rows the batch rolls back before `0008` (which has to READ them, and cannot
  run before `0056` creates `space_members`) ever gets its turn. Unwinding that
  sandwich needs a release carrying `0056` without `0059`, and nobody has cut
  one: since beta.57 the twelve migrations are all unapplied and ship together.
  Here the four `viewer` counts read zero, so the question is moot and `0008`
  and `0012` run as witnesses rather than as repairs.

  **`0017` is the one with real work on this database**, and the four-zero
  pre-flight is blind to it: on 2026-09-09 the two `viewer` members were moved
  off the value BY HAND, to `member`, because `guest` did not exist in the type
  yet. `member` is strictly wider than what they had — with
  `spaces.default_role = 'operator'` it is write access in every open space —
  and `0008` selects `WHERE role::text = 'viewer'`, which is now empty, so it
  runs green straight over them. `0017` gives those two pairs the shape `0008`
  would have, and only while the row still reads `member`. `0012` takes what
  `0008` deliberately leaves — the accepted, expired and cancelled invitations,
  pure history — which `0059` needs because it cannot cast them.

  `0008` is idempotent, runs in one transaction, and verifies by coverage
  rather than by a count that reads the same whether it worked or not: it
  aborts unless every pre-flip (user, space) pair carries a `space_members` row
  and every pending invitation carries its space snapshot. It is run-once by
  construction rather than by convention: the one step whose predicate does not
  remove its own condition — the OAuth signup snapshot, which after the deploy
  also matches a client an admin deliberately left with no assignments — is
  skipped on every run past the first, off a marker the script writes in
  `drizzle.migration_scripts`, and names the clients it declined to widen.

  **A sixth file can be needed BEFORE the batch.** `0056` also creates the
  partial unique index behind "one pending invitation per (organization,
  email)", and a duplicate pair left by a race under earlier code fails that
  statement and rolls the whole migration back. Count the pairs before the
  deploy and run `scripts/migration/0009-org-invitations-dedupe-pending.sql` if
  there are any — it is the one file of the six that runs ahead of the batch.
  **The executable order, including every query above, is
  `scripts/migration/README.md` → "Detail — RBAC rollout"**, which is what to
  follow; this entry is the reasoning, not the runbook. Rehearse the whole
  sequence against a restored `pg_dump` copy first.

  Two more consequences an operator should know about. **An API key pinned to a
  space cannot mutate a package installed in more than one space**, whatever its
  scopes: a package's draft, versions and identity are shared across its
  installations, so a mutation needs authority in every one of them, and a key
  delegates authority in exactly one. Re-run such a mutation from a session, or
  uninstall the package from the spaces the key does not cover. And the audience
  of billing mail moved: `ModuleInitContext.getOrgAdminEmails` is gone from the
  module contract, replaced by `getOrgOwnerEmails` and `getOrgMembers` (see
  `packages/core/CHANGELOG.md`), so an unset billing contact now falls back to
  the org's OWNERS rather than fanning out to every administrator.

### Security

- **`GET /api/integrations` and its detail obey PLACEMENT, so an integration
  homed in somebody's personal space stops being org-wide readable.** Both
  routes filtered on "does this organization own the row?" and on nothing else:
  no home, no share, no space at all entered the query. An integration drafted
  in a member's PERSONAL space and offered to nobody therefore came back in
  full — its name, its description, its `auths` with their `authorized_uris`,
  its tool catalog — to every caller holding `integrations:read`, organization
  owners and admins included, while `GET /api/packages/integrations` omitted
  that very row and its detail answered 404 for the same caller. The Integrations
  page hid it by filtering `active` in the browser, which is not a boundary: the
  HTTP response carried it, so a network tab, an API key, the CLI or `curl` read
  it whole. RBAC spec §3.6 states the rule the routes were missing — owners and
  admins neither read nor write a personal space, and the home is the only
  authority there is. Both now conjoin `placementReadFilter`, the SAME rule the
  per-type index and the space library read, rather than a third formulation of
  it: an integration is listed and readable when the current space HOMES it, was
  OFFERED it, or when the deployment ships it. Placement is not activation — an
  offer not taken up and an integration switched off both stay listed, with
  `active: false`. Resolving a DECLARED dependency stays org-wide (§6.9), where
  the run resolves it, through a reader that says so by name.

- **A forwarded chain shorter than `TRUST_PROXY` no longer picks the client's
  own address.** `lib/client-ip.ts` reads `X-Forwarded-For` from the RIGHT,
  which is unspoofable while each trusted hop appends its entry. When the chain
  carried FEWER entries than the hop count it used to clamp to the LEFTMOST
  one — an entry no proxy wrote — so any caller could name its own IP under any
  `TRUST_PROXY >= 1` and mint a fresh bucket per request. Every per-IP control
  keyed on that answer, including the rate limit that is the stated defence
  against `AUTH_BOOTSTRAP_TOKEN` brute force, the Better Auth production limiter
  and the address recorded on sessions and audit events. A short chain now fails
  closed: the whole forwarded set is distrusted (`X-Real-IP` included, or
  stripping the chain would just move the hole) and the socket peer answers.

  The resolved value must also **be** an IP address now. Port suffixes and
  bracketed IPv6 normalize to the address they name; anything else is dropped.
  That closes a one-caller denial of service: an unparseable address made
  Better Auth's `getIP` drop _every_ caller into one shared rate-limit bucket.

  **Operators:** the hop count must match the topology. `TRUST_PROXY=1` behind a
  single reverse proxy that appends `X-Forwarded-For`; a TLS-terminating L4 load
  balancer (AWS NLB TLS listener, GCP TCP proxy) appends nothing and is not a
  hop. Verify too that the origin port is not reachable around the proxy — the
  shipped compose publishes it on all host interfaces, and Docker's rules bypass
  host firewalls.

- **`TRUST_PROXY=false` refuses to boot in production behind a non-loopback
  `APP_URL`.** The platform terminates no TLS, so that pair means a proxy is in
  front by construction, and ignoring `X-Forwarded-For` there hands every caller
  the proxy's own address — collapsing every per-IP rate limit and every audit
  record into one bucket. `@appstrate/env` now rejects the combination at boot
  instead of running degraded.

  **Operators: name the hop count.** `TRUST_PROXY=1` behind a single reverse
  proxy, `N` behind N hops you control. The self-hosting example ships `1` and
  passes the variable through in all four of its compose files.

- **A token request that identifies no client is held to the self-service
  confinement.** `/oauth2/token` confines a self-registered (DCR / CIMD) client
  to exactly one protected-resource audience; a request naming no client now
  falls under the same rule rather than past it, so dropping `client_id` is not
  a way to mint a token for the broad platform audience. `private_key_jwt` keeps
  working: the client id is read from the `client_assertion`'s `sub` (RFC 7523
  §3, `iss` must agree when present), unverified — the provider then verifies
  the assertion against the row that id names, so a forged assertion naming an
  operator-provisioned client dies on the signature check and one naming a
  self-service client stays confined.

- **Operators: run `scripts/migration/0011` after the drizzle batch carrying
  `0057`, on any deployment that has ever accepted a self-registered client —
  the API refuses to boot in between, and that is the intended sequence.**
  `0057` adds `oauth_clients.self_service` and leaves it `false` on every row;
  `0011` fills it from the `selfService` key already in `metadata`. Until it
  runs, a self-registered client reads as operator-provisioned and its tokens
  are not confined, so the deployment comes up only far enough to apply `0057`,
  counts the rows still unfolded and exits naming the script; under a supervisor
  it restarts into the same refusal. The order is therefore: deploy → the API
  applies `0057` and exits → run `0011` against the database → restart. A
  deployment that never accepted a self-registered client counts zero and never
  sees the refusal. The script is idempotent, runs in one transaction, and never
  flips a `true` back.

## [1.0.0-beta.57] - 2026-09-03

### Fixed

- **A killed `appstrate skills sync` no longer locks the next ten minutes of
  sessions out.** Closing a Claude Code session seconds after opening it kills
  the background sync it spawned, and the `mkdir` lock only expired by age —
  every session in the following ten minutes reported `Another appstrate
skills sync is running` and kept the stale plugin. The lock is now
  `flock(2)` on `skills-sync/sync.lock` (through `bun:ffi` — Bun is the
  runtime on every channel): the kernel releases it when the holder ends,
  however it ends, so there is no pid to trust, no age to guess and nothing
  left behind.

- **`appstrate self-update`, `bootstrap.sh` and `bootstrap-runner.sh` no longer
  break for the days between an npm release and the next platform tag.** The
  `cli@`, `core@` and `afps-shared@` publish workflows each create a GitHub
  Release, and GitHub made the newest one "latest" — so `releases/latest`
  answered `cli@1.0.0-beta.56`, the CLI prefixed it with `v` and asked for
  `vcli@1.0.0-beta.56/checksums.txt.minisig` (404). Every one of the 15
  non-`v*` releases to date opened such a window. Those workflows now pass
  `make_latest: false`, and the CLI names a non-platform `latest` tag instead
  of building a URL from it.

## [1.0.0-beta.56] - 2026-09-03

### Added

- **`@appstrate/core/map-with-concurrency`** — the bounded worker pool moved
  out of `apps/api/src/lib/map-with-concurrency.ts` into core, unchanged, and
  re-imported by `lib/boot.ts`, `services/input-parser.ts` and
  `services/system-packages.ts`. `appstrate skills sync` needs the same pool
  against the rate-limited package routes; a copy in the CLI would have been
  the third in the repo, and the first two had already diverged on
  abort-on-rejection.

- **`appstrate skills sync` — the org's skills in Claude Code and Codex,
  refreshed without a manual step.** Materializes every skill placed in the
  profile's pinned space as an [Agent Skills](https://agentskills.io/specification)
  directory, into `claude-plugin` (a complete Claude Code plugin under
  `$XDG_DATA_HOME/appstrate/claude-plugin/`, the default), `codex`
  (`~/.agents/skills/`) or `claude-user` (`~/.claude/skills/`). The auto-sync is
  a Claude Code marketplace `command` source re-running the CLI once per
  session — no server change, no hook, no daemon — so `--print-path` prints the
  plugin directory as the only stdout line and the output is byte-deterministic.
  Published `latest` by default (integrity-verified), `--source draft` for
  authors. Exactly one thing is rewritten in `SKILL.md`, the frontmatter `name`,
  so it matches the directory; an artifact published before the platform's
  frontmatter gate is synced as authored and named once on stderr. An ownership
  ledger keyed by target and `HOME` root makes the shared roots safe (nothing it
  does not own is written or removed), a `mkdir` lock serializes concurrent
  sessions, and per-skill failures never cost the plugin under `--print-path`.
  On a fresh machine the plugin install still succeeds before the CLI is
  connected: it gets a single `/appstrate:setup` skill naming the missing step
  and a `SessionStart` hook that surfaces it at every session start, both
  replaced by the organization's skills on the first connected sync.
  Full behaviour: `apps/cli/README.md` → `appstrate skills`.

### Changed

- **BREAKING (wire): WRITING a skill whose `SKILL.md` frontmatter has no
  `description`, or a `name` that breaks the Agent Skills naming rule, is now a 400.** The platform only required the `name` KEY to be present, so a skill
  created with the editor's default skeleton — `name:` and `description:` both
  blank — was accepted, published, and produced an artifact Codex rejects and
  Claude Code never auto-invokes. AFPS §3.3 spells both fields SHOULD; the
  platform is a PRODUCER of these artifacts and holds itself to MUST.

  A `SKILL.md` is accepted only when its frontmatter declares a `name` of 1-64
  characters of lowercase `a-z`, `0-9` and `-` with no leading, trailing or
  consecutive hyphen ([Agent Skills
  specification](https://agentskills.io/specification)) and a non-empty
  `description` of at most 1024 characters — both counted in Unicode code
  points. That `name` is the BARE skill slug (`triage`), a different namespace
  from the `@scope/name` package id, and must be written **inline on one line**:
  `name:\n  triage` and `name : triage` are valid YAML the platform's package
  loader cannot read, so writing one is refused rather than frozen into a
  version no run could load.

  The frontmatter is parsed with the **`yaml` library, at the same major the
  skill runtime uses** (`@earendil-works/pi-coding-agent` parses `SKILL.md`
  with `yaml` 2.9), mirroring its delimiters and newline handling, so the
  platform cannot accept a document the agent then fails to PARSE. Block
  scalars, folded scalars, next-line values, quoted escapes, inline
  `# comments` and CRLF all read correctly; what YAML refuses, the platform
  refuses (`description: a: b`, `name:x`, a duplicate key, a non-mapping block,
  a non-string field); and a leading **BOM is rejected** rather than stripped,
  because the runtime tests `startsWith("---")` and silently drops the skill.
  The RULES are deliberately stricter than the runtime's, which only warns on a
  spec violation and counts UTF-16 units — being stricter costs an author one
  edit, being looser mints an immutable artifact no agent will load. A parity
  test (`packages/runner-pi/test/skill-frontmatter-parity.test.ts`) runs the
  real runtime loader and asserts the asymmetry only ever points that way.

  The rule lives once, in `@appstrate/afps-shared`'s `checkSkillMarkdown`,
  declared as the `skill` entry's `validateContent` on the shared package-type
  config and applied by every path that WRITES skill content: `POST
/api/packages/skills`, `PUT /api/packages/skills/{scope}/{name}`, `POST
.../versions`, `POST .../versions/{version}/restore`, `POST
/api/packages/import` (both the AFPS and the bare-skill-ZIP fallback),
  `/import-bundle`, `/import-github`, and the MCP module's
  `validate_package_file` / `import_package_file`. The 400 is an ordinary
  problem+json whose first field error carries the machine-readable reason —
  `skill_invalid_frontmatter`, `skill_missing_frontmatter_name`,
  `skill_invalid_frontmatter_name`, `skill_missing_frontmatter_description` or
  `skill_invalid_frontmatter_description` — so a client can tell "no
  description" from "bad name" without parsing prose.

  **READING and RE-IMPORTING existing artifacts are deliberately untouched, and
  that is the load-bearing half.** Published versions are immutable: a skill
  published without a description cannot be repaired in place, so gating the
  read side would have failed every RUN of every agent depending on one.
  `checkCompanionFiles` — which `extractRootFromAfps` and the run launcher's
  package catalog call — therefore still asks only for a frontmatter `name`,
  through the exact same permissive probe as before. And the rule applies to
  the ROOT of an import only, never to a dependency copy a bundle carries.

  What changes for existing data is the DRAFT — every write, and only writes. A
  stored skill draft whose `SKILL.md` does not conform must be completed before
  its next save or publish. **Operator step, after deploying this release:**
  `bun scripts/migration/0007-skill-frontmatter-quote-descriptions.ts` (dry-run;
  `--apply` to write) quotes the `description:` lines `yaml` cannot parse — 17
  of production's 66 skills carry an unquoted `description: … : …`, which the
  agent runtime already fails to load — and names the rest for a manual edit.
  **Restoring a legacy published version is refused** for the same reason: a restore writes a draft. Forking is NOT gated
  — it byte-copies an already-published artifact, so nothing new enters the
  world. The skill editor, the publish modal and the version-restore
  confirmation translate the server's reason codes, so the author sees the
  missing field rather than an English `detail` — or, as the restore dialog did
  before, nothing at all.

- **Chat turns shed their fixed per-hop costs** (#1243). The preamble reads
  (models, default space, caller context, session) run in parallel; the
  resumable recording is coalesced (50 ms / 16 KiB) instead of one store
  append per SSE chunk and is released ten seconds after persistence settles;
  the final assistant message is extracted in a single pass; session
  bookkeeping is one UPDATE per persisted message; the MCP operation index is
  memoised per permission set; the package hints query is bounded in SQL. The
  chat UI throttles message re-renders and polls the session list every 10 s
  while a turn is generating (60 s idle), and the resume route clears a
  marker whose producer died. MCP `invoke_operation` audit inserts are no
  longer awaited on the response path: they are tracked in-process and
  drained (5 s cap) by graceful shutdown before the DB closes. Every
  process-local TTL cache in the platform is now an instance of
  `@appstrate/core/cache`, whose `invalidate`/`clear` broadcast to every
  replica over the Postgres NOTIFY channel `cache_invalidate`.

## [1.0.0-beta.55] - 2026-09-01

No entries were recorded for this release. `CHANGELOG.md` is byte-identical at
`v1.0.0-beta.54` and `v1.0.0-beta.55`, so everything below shipped in beta.54
or earlier.

## [1.0.0-beta.54] - 2026-08-28

### Added

- **Two release gates joined `bun run check`: `verify:release-version` and
  `verify:env-docs`.** Both close a hole that a green check had been reporting
  as fine.

  `verify:release-version` (`scripts/verify-release-version.ts`) compares the
  hardcoded `${APPSTRATE_VERSION:-<version>}` fallback in every shipped compose
  file and `.env.example` against the git tag namespace. That fallback is what a
  self-hoster gets from the documented `docker compose up -d` without exporting
  the variable, and nothing checked it: measured at `v1.0.0-beta.53` all five
  compose files still said `1.0.0-beta.41` — 79 sites, twelve releases stale —
  while `.env.example` said `1.0.0-beta.51`, a third value again. The #1201
  image-trio guard structurally cannot see this: it compares the platform, the
  `PI_IMAGE` and the `SIDECAR_IMAGE` refs to EACH OTHER, and all three read the
  same stale fallback, so the trio is perfectly coherent — coherently twelve
  releases old. The gate has two arms: a FLOOR (not behind the newest `v*` tag)
  run by `check.yml` on every PR, and an EXACT match run by the `verify-version`
  preflight in `release.yml` that every publishing job `needs:`. The floor is
  deliberately not an equality, so the bump PR — during which the fallback is
  one release ahead of every tag that exists — is not the thing it fails.

  `verify:env-docs` (`scripts/verify-env-docs.ts`) turns `docs/ENV.md`'s
  "superset of the schema" claim from an assertion into a check:
  `keys(envSchema) ⊆ rows(ENV.md)` and `keys(*.env.example) ⊆ rows(ENV.md) ∪
INFRA_ALLOWLIST`. It had been asserted and false — at `v1.0.0-beta.53` the
  table was missing two schema keys and seven `.env.example` keys. It is a
  completeness check only and never writes the file: the Notes column carries
  cross-field boot rules and failure behaviour no Zod schema encodes. Three
  vacuity floors fail the run rather than pass it when a population parses
  empty. It cannot reach variables read straight from `process.env` — they are
  in no schema and in no example file — which `docs/ENV.md`'s own header now
  says out loud.

### Changed

- **BREAKING: the `application` entity is now `space`, everywhere, with no
  compatibility layer** (#1227). The org-scoped container that delimits agents,
  skills and integrations is renamed across 619 files — wire, database, headers,
  routes, CLI, SPA and telemetry. `docs/NO_TRANSITIONAL_CODE.md` §1 forbids
  aliases and dual-read paths, so this breaks the contract ON PURPOSE: a caller
  still sending `X-Application-Id` or calling `/api/applications` now fails
  loudly rather than being quietly accommodated. Verified: no `/api/applications`
  route survives anywhere in `apps/`.
  `app_`-prefixed ids become `spc_`; the header is `X-Space-Id`; the OTel
  attribute is `appstrate.space.id` (the old series goes to zero without
  erroring, so dashboards must be repointed rather than debugged).
  `@appstrate/core` and `@appstrate/afps-runtime` both change public surface —
  each needs a major release, and `cloud` needs a CODE change, not just a
  version bump.

  **Deploying this is a maintenance window, not a rolling deploy**, and the
  operator steps are not optional:
  - One replica, port closed, migrations at boot. §1 forbids the
    expand-migrate-contract that would make a rolling deploy possible.
  - `pg_dump -Fc` immediately before. **There is no down migration**, and
    rolling the image back does not roll the schema back: the watermark is
    compared by timestamp, so a reverted deploy finds nothing to apply and runs
    old code against a renamed schema.
  - **Two artifacts, both required.** `0053_applications_to_spaces.sql` applies
    at boot and renames the catalog;
    `scripts/migration/0003-application-ids-to-space-ids.sql` is run BY HAND and
    rewrites the values. Neither is sufficient alone.
  - Then `VALIDATE CONSTRAINT` on `webhooks_level_values`,
    `webhooks_level_check` and `oauth_clients_level_check` — `0053` adds them
    `NOT VALID` because the rows still hold the old value at that point.
  - **Do NOT rewrite storage keys.** `files.storage_key`,
    `uploads.storage_key` and `storage_deletion_jobs.storage_key` keep their
    `app_` path segment deliberately: `0003` moves no bytes, so rewriting the
    keys would point every row at an object that does not exist. Nothing
    compares a storage key to a space id. New objects are written under `spc_`;
    old ones stay where they are.
  - Do not run `audit:storage-orphans` until verification is complete.
  - Announce the CLI break: nothing gates an installed CLI to a version, and §1
    forbids building such a mechanism, so users run `npm i -g appstrate@latest`
    on the day. Open dashboard tabs must hard-refresh, and OAuth connect flows
    in flight will fail (short Redis TTL, drainable).

  Untouched, because the word means something else there: `appfile://` (it
  encodes a `file_` id and never carried a space id), `APP_URL`, `--app-url`,
  the turborepo `apps/` directory, the Hono `app` variable, the ~3,100
  `application/*` MIME literals, `appp_`, and every use meaning the platform
  itself or a third-party OAuth app registered at Google, GitHub or Discord.

- **BREAKING: every remaining JSON request body is `.strict()` too — an unknown
  key is a `400` instead of a silent strip.** The entry above closed the package
  JSON bodies; this closes the rest of the API. `apps/api/src/routes/*.ts` went
  from 23 `.strict()` schemas to 68 — **45 more request bodies across 16 route
  files**: `integrations` (10), `models` (5), `organizations` and `spaces` (4
  each), `model-provider-credentials`, `packages`, `profile` and `proxies` (3
  each), `model-providers-oauth` (2), and one each in `agents`, `api-keys`,
  `auth-bootstrap`, `me`, `uploads`, `user-agents` and `welcome`. All 45 are
  top-level body schemas reached through `readJsonBody`; not one is a nested
  object tightened by accident.

  **This is a wire-contract change, not a validation tidy-up.** A client sending
  a property the body does not model used to get its `2xx` and have the property
  dropped on the floor. It now gets `400` `validation_failed`. The shape that
  breaks is read-modify-write — `GET` a resource, edit one field, `PUT` the
  whole object back — because every property of the response the update body
  does not model is now refused BY NAME, exactly as described for the package
  bodies above.

  The OpenAPI spec follows with no second edit: `z.toJSONSchema()` emits
  `additionalProperties: false` for a `.strict()` object, so every body wired
  through `apps/api/src/openapi/zod-schema-registry.ts` — which is nearly all of
  them — now advertises the refusal it enforces.

- **BREAKING (API keys): five more `GET` routes enforce a read permission.**
  Same class as the eight run and schedule reads gated in `1.0.0-beta.52`, and
  the same reasoning: each was gated on org membership alone and enforced
  nothing about what the caller may do.

  - `GET /api/agents` → `agents:read`
  - `GET /api/agents/{scope}/{name}/proxy` → `agents:read`
  - `GET /api/agents/{scope}/{name}/model` → `agents:read`
  - `GET /api/spaces/{spaceId}/packages` → `spaces:read`
  - `GET /api/spaces/{spaceId}/packages/{scope}/{name}` → `spaces:read`

  On the two agent detail routes the permission check is registered BEFORE
  `requireAgent()` on purpose: that middleware `404`s on an unknown agent, so
  the reverse order would answer "does this agent exist?" for a caller not
  allowed to read agents at all.

  **No dashboard user loses anything.** Every org role down to `guest` already
  holds `agents:read` and `spaces:read` (`apps/api/src/lib/permissions.ts`), so
  the SPA is unaffected. What changes is an ALREADY-MINTED API key scoped
  without the matching permission: it reached these five reads through org
  membership and now gets `403`. Both scopes are grantable to API keys — re-mint
  the key with them.

- **BREAKING: the package JSON bodies are `.strict()` — an unknown key is a
  `400` instead of a silent strip.** `source_code` was dropped from the package
  contract when its last reader died with the `tool` package type, and the
  schemas were left open, so a client still sending it got a `201` and a package
  without it with nothing anywhere saying the field had gone. A retired name
  must fail loudly (`docs/NO_TRANSITIONAL_CODE.md` §1) — the rule that closed
  the four launch surfaces in #1187, and this surface was left out of it. The
  barrier is generic and names no field: it refuses any key the body does not
  model. Seven request bodies carry `additionalProperties: false` in the spec to
  match — `POST /api/packages/{skills,agents,integrations}` and
  `PUT /api/packages/{skills,agents,integrations,mcp-servers}/{scope}/{name}`.
  Refusals answer `400` `validation_failed` blaming the field `body`.

  **Why this is BREAKING and not a fix: `.strict()` makes read-modify-write a
  `400`.** `packageJsonUpdateSchema` accepts four keys — `manifest`, `content`,
  `lock_version` and `operations` — and the rule for everything else is stated
  once, as a rule rather than a list, because a list goes stale the first time a
  response grows a field: **every property of the object the matching `GET`
  hands back, other than those four, is refused BY NAME.**

  For agents, `GET /api/packages/agents/{scope}/{name}` answers with the
  `AgentDetail` component's 24 properties, of which the update body accepts
  exactly two — `manifest` and `lock_version` (`content` is not among them: an
  agent's content comes back as `prompt`). The other 22 are refused.

  For skills, integrations and mcp-servers the `GET` answers with
  `OrgPackageItemDetail`, 22 properties, of which the update body accepts three
  — `manifest`, `content` and `lock_version`. The other 19 are refused.

  A third-party client that does the obvious thing — `GET` the package, edit
  `manifest`, `PUT` the object back — previously had those keys stripped and got
  a `200`; it now gets a `400` on `id`. **Send only `manifest`, `content`,
  `lock_version` and, where you mean it, `operations`.** In-repo callers are
  unaffected: the three `toWireBody`
  implementations already send exactly that, and `useCreatePackage`'s body type
  declared an `id?: string` no caller ever passed, removed here — a key declared
  against a now-strict body is a `400` waiting for its first caller.

  `detect:breaking` reports this as non-breaking, and that is correct about the
  OpenAPI _document_: it does not model a request body tightening
  `additionalProperties`, which is invisible to both it and the generated SPA
  types. This entry is the only signal a consumer gets. Same reasoning as the
  schedule-body entry further down, which enumerates its 15 refused fields for
  the same reason.

- **BREAKING: an AFPS integration declaring a bare auth-scheme `prefix` is
  refused at install time.** AFPS §7.6 defines `delivery.http.prefix` as a
  literal prepended to the rendered value — every spec example writes the
  trailing space. Appstrate additionally accepted the bare scheme (`"Bearer"`)
  in `Authorization` position and spliced the separator in at request time; its
  own comment called it "this compatibility rule". The injector now concatenates
  verbatim and inspects nothing, and validator rule (1d) rejects the bare form
  where the manifest author can act on it, naming the replacement
  (`Write "Bearer ".`).

  **51 in-repo system integrations wrote the bare form** — 44 `Bearer`,
  6 `Basic`, 1 `Zoho-oauthtoken` — and every one is fixed here with a patch
  bump and a rebuilt archive, per the immutable-published-version precedent of
  #928.
  Without the bump the fix stays inert in production. No exact-version pin
  references any of them.

  **Operators: an org-imported or org-published integration stored before this
  change stops resolving.** System packages are unexposed (`resolvePublishedManifest`
  short-circuits on the in-memory registry the rebuilt archives replaced), but
  `packages.draft_manifest` and `package_versions.manifest` hold the author's
  bytes verbatim and are never revalidated on read, so a stored bare prefix now
  fails `invalid_manifest` at the first read — which the route maps onto `404`,
  presenting as a missing integration rather than a bad prefix. Apply
  `scripts/migration/0005-afps-bare-auth-scheme-prefix.sql`; its `WHERE` is
  exactly the condition it removes (RFC 9110 token grammar, under
  `Authorization` or `Proxy-Authorization`, case-insensitive) and it is
  idempotent. It deliberately does not rewrite the uploaded archive bytes, so
  `package_versions.integrity` is untouched and the boot sync's refuse-overwrite
  guard still holds — the archive keeps the author's original spelling, and
  re-importing it now fails loudly at the install gate.

- **Run logs: an untagged `appstrate.progress` row renders as runtime output,
  not as model prose.** `assistant_message` is the only marker of
  model-authored text; the run-detail log view additionally treated a data-less
  `debug`-level progress row as agent text, "compatibility with runs emitted
  before `assistant_message` was stamped". No in-tree emitter produces that
  shape as agent text, and the one shape still producible from outside the tree
  is a runner lifecycle breadcrumb by definition — so the fallback was
  attributing a container-lifecycle line to the model. Bounded and cosmetic: for
  runs predating the stamp, such rows now carry the runtime dot instead of the
  speech-bubble icon. Text, ordering, level colour and grouping are unchanged.

### Removed

- **BREAKING (operators): migration `0055` drops `org_invitations.accepted_by`
  and `accepted_at` — and THE RELEASE CARRYING IT CANNOT BE ROLLED BACK.**
  Nothing read either column: `markInvitationAccepted`
  (`apps/api/src/services/invitations.ts`) wrote both beside the
  `status = 'accepted'` flip and no query anywhere read them back. This release
  is the one that stops writing them.

  The forward pin is the part an operator has to plan for. Migrations are
  applied AT BOOT, before the health gate (`apps/api/src/lib/boot.ts`), so the
  two columns are gone from the shared database the moment a container of this
  release starts — before anything has decided the deploy is good. Redeploying
  the previous image, which is the documented recovery path, then brings back a
  binary whose accept-invitation `UPDATE` names a column that no longer exists:
  Postgres `42703`, and every invitation acceptance `500`s until the image is
  rolled forward. Drizzle's runner has no down step and this migration has no
  inverse, so nothing restores them on the way back.

  **Roll FORWARD.** Redeploy this release or a later one rather than the
  previous image. If this release genuinely has to be abandoned, the previous
  image needs the two columns back first — the migration header ships the exact
  `ADD COLUMN` statements for that case. The other three sections of `0055` are
  rollback-safe; this one is what pins the release.

- **The `/applications` and `/app-settings` dashboard redirects are gone.** Both
  shipped through `v1.0.0-beta.53` as `<Navigate>` routes into
  `/org-settings/…`. The application → space rename moved them to `/spaces` and
  `/space-settings`, and this release removes them rather than renaming them
  again. A bookmark on any of the four spellings does not `404`: the
  authenticated shell's catch-all (`<Route path="*">` in `apps/web/src/app.tsx`)
  sends the visitor to the dashboard. What is lost is the deep link, not the
  session — the destinations themselves, `/org-settings/spaces` and
  `/org-settings/space/general`, are unchanged and reachable from the nav.

- **BREAKING (chat): `parent_id` and `format` are gone from the chat history
  response, and from the table behind it.** `GET /api/chat/sessions/{id}`
  returned each message as `{ id, parent_id, format, content }`, with all four
  `required` on the `ChatMessage` component; it now returns `{ id, content }`,
  in `seq` order. Both columns are dropped by migration `0054` in the same
  change — a column still echoed to the client cannot be dropped from one side.

  Neither had a reader. Every read of the table sorts by `seq`; nothing branched
  on `format`, nothing walked `parent_id` (no FK, no uniqueness), and the SPA's
  decoder already destructured `{ id, content }`. The transcript is a flat list.
  `parent_id` is a `DROP COLUMN`, so its values are discarded permanently — the
  migration header records what a row could have held and ships the pre-flight
  queries to measure it before applying.

  `detect:breaking` reports `0 breaking` here and always will:
  `scripts/detect-breaking-changes.ts` strips module-owned paths and schemas
  from both sides before comparing, so `ChatMessage` is absent from
  `apps/api/src/openapi/baseline.json` entirely. The gate is structurally blind
  to every chat wire change; this entry is the only signal. The first-party
  reader is safe by construction — the SPA is baked into the platform image, so
  a served build cannot be older than the platform serving it — but the route is
  a public one, and **a third-party client reading either field must stop.**

- **BREAKING (operators): the boot-time self-heal for the RFC 8707 oauth
  `resources` columns is gone — a database whose `__drizzle_migrations`
  watermark is ahead of its real schema now REFUSES TO BOOT.** Until now
  `reconcileOAuthResourceColumns()` re-ran migration `0006`'s DDL on every boot
  of every deployment, forever, so a drifted database silently worked. Nothing
  recorded when that repair could stop shipping.

  **If the check fires, the API will not start.** Apply
  `scripts/migration/0004-oauth-resources-watermark-drift.sql` to the database
  and restart; the boot error names the file. The repair is idempotent and a
  few seconds of additive DDL.

  **Most upgrades will not see it, and that is not reassurance.** The self-heal
  ran on every boot of every release up to this one, so a database that drifted
  earlier already had these columns restored and will pass the check with its
  watermark still corrupt. The check is a signature for one migration, not a
  drift detector: it catches a drift that first appears from here on, or a
  restore of a backup taken before the heal. Run the ledger diagnostic in the
  script's header to see the real extent on any database you suspect.

  Refusing rather than warning is deliberate: drizzle's postgres-js migrator
  applies by `max(created_at)`, so a corrupted watermark skipped **every**
  migration below it, not just `0006`. A process that kept running would serve
  from a schema nobody can enumerate and fail later at unrelated queries naming
  none of this. The check is a signature, not a proof — a watermark corrupted
  _after_ `0006` applied leaves these columns present and passes — so the script
  also ships the diagnostic query for the true extent of the drift. It
  deliberately does not touch the ledger: lowering a watermark makes the
  migrator replay migrations that did apply, and most are not idempotent.

  Tier 0 (PGlite) cannot reach this state — `applyCorePGliteMigrations` keys on
  the journal tag, not on a watermark.

- **BREAKING (internal API): `GET /internal/mcp-server-bundle/{scope}/{name}`
  now returns `400` when `?version=` is absent on a non-system mcp-server**,
  where it used to serve the latest non-yanked version. That fallback existed
  for pre-#588 sidecars: the platform, `PI_IMAGE` and `SIDECAR_IMAGE` are a
  version contract, and `@appstrate/env` fails boot on a disagreeing trio, so a
  sidecar that old cannot be paired with this platform by tag. It silently
  reintroduced the exact manifest/bytes skew #588 closed.

  This is a container-to-host route; no external client calls it, and the
  sidecar in the matching image sends the parameter for every package that has
  a version to send. System mcp-servers have none — they are served from the
  in-memory boot registry by id alone — and still omit it, which is why the
  parameter stays optional in the spec rather than becoming `required`.

  The guard is not airtight, and this entry does not lean on it. Digest pinning
  is supported, and `findRuntimeImageTagMismatch` skips a digest-pinned ref
  outright; the guard also says nothing about containers already running when
  the platform restarts, which is why the release notes carry a drain step. So
  a pre-#588 sidecar CAN reach this platform, and it now 400s on every
  local-source integration instead of silently running skewed bytes. The load-
  bearing argument is the other one: nothing in a matching image omits the
  parameter, because the resolver only leaves it unset for system mcp-servers,
  which the route answers before it reads the query at all.

- **BREAKING (installer): `APPSTRATE_AUTO_INSTALL` is retired.**
  `scripts/bootstrap.sh` does not read it at all — nothing in the repository
  does. It was a fourth trigger for a decision three live signals already make
  (`--yes`, `CI=true|1|yes`, stdout is not a TTY), and its only justification
  was preserving the pre-two-step "always auto-install" default for IaC written
  against it.

  **OPERATOR ACTION: replace `APPSTRATE_AUTO_INSTALL=1` with `--yes`**
  (`curl -fsSL https://get.appstrate.dev | bash -s -- --yes`). An Ansible /
  cloud-init run that still exports it takes the two-step path and exits 0
  having dropped the binary and installed nothing, with no message naming the
  variable — so fix the caller rather than waiting for one. CI runners and
  non-TTY contexts already select unattended mode on their own and need no
  change. `APPSTRATE_NO_LAUNCH=1` is untouched.

### Fixed

- **Migration `0055` repairs three shapes the declared schema and the database
  disagreed on.** All three were found by diffing the declared schema against a
  catalog built by replaying the migration journal
  (`migration-schema-parity.test.ts`); none is a query bug, and none rewrites a
  row value.

  - **`audit_events.space_id` no longer carries a foreign key.** It had
    `REFERENCES spaces(id) ON DELETE SET NULL`, twelve lines below the table's
    own comment arguing that `org_id` is deliberately NOT a foreign key because
    "an audit log is an immutable historical record: it must outlive the
    entities it describes". `DELETE /api/spaces/:id` is a live route, so every
    historical audit row for a deleted space lost its attribution the moment it
    ran, irreversibly — `action` is a verb and `resource_id` names the resource,
    not its container. The column is now a denormalised `text`, same posture as
    `org_id`: a `space_id` may name a space that no longer exists, which is the
    intent.
  - **Two indexes for the space-deletion cascade.** Deleting a space CASCADEs
    into `notifications` and `package_persistence`, and neither had an index
    whose LEADING column is `space_id` — Postgres indexes only the REFERENCED
    side of a foreign key. Both cascades seq-scanned under a held row lock.
    Added: `idx_notifications_space` and `pkp_space`, single-column and
    non-partial. The third cascade target, `audit_events`, needs no index — the
    change above removed the scan instead.
  - **Two foreign-key names past Postgres' 63-byte identifier limit.** Drizzle
    derived `integration_org_defaults_connection_id_integration_connections_id_fk`
    (68 bytes) and
    `model_provider_pairings_credential_id_model_provider_credentials_id_fk`
    (70), and Postgres silently truncates at creation — so the catalog had only
    ever held the short forms while the TypeScript schema claimed the long ones.
    They are renamed to what the catalog holds.

  Every constraint the migration touches is located through `pg_constraint` by
  its COLUMNS and its TARGET, never by its name. That is not stylistic:
  production's `audit_events` predates drizzle's `_fk` convention and carries
  Postgres' own `_fkey` spelling, and a `DROP CONSTRAINT "<declared name>"` is
  exactly what failed the beta.24 deploy with `42704`, aborting the whole batch.

- **The weekly system-package conformance monitor can fail again.** The job
  captured the harness's exit code into a step output, used it only to decide
  whether to file a tracking issue, and never re-raised it — so
  `.github/workflows/conformance-monitor.yml` reported success while the
  harness reported `4 fail`, and issue #1206 sat open and uncommented for
  three days behind a green run. The code is now re-raised by a final step
  that runs _after_ the issue is filed, keeping the ordering that made the
  capture necessary in the first place: a job that dies on the harness never
  reaches the reporting step, so a red run would otherwise destroy its own
  diagnostics.

- **`@appstrate/clickup-mcp` 1.2.1 → 1.2.2 and `@appstrate/gmail-mcp`
  2.3.1 → 2.3.2 declare the tools their servers actually expose.** ClickUp
  advertises `clickup_create_task_comment`, `clickup_merge_document` and
  `clickup_merge_document_page` (all three named as deferred follow-up in
  #1172 and confirmed by the monitor since); Gmail has added
  `update_message_labels` (`gmail.modify`, like the other label mutations)
  and `get_draft` (`gmail.readonly`, like `list_drafts`) upstream. Both
  packages are version-bumped and their archives rebuilt — a published
  version is immutable, so an unbumped manifest fix never reaches production
  (#928).

- **The `refresh-strategy` waiver list is a ratchet instead of a wall.**
  `UNVERIFIED_CEILING` was an upper bound, so it caught a growing backlog but
  waved through a shrinking one — verify a provider, remove its entry, and the
  ceiling silently kept the free seat for the next waiver. It is now an
  equality: the backlog cannot grow, and it cannot shrink without the ceiling
  being lowered in the same commit. The burn-down procedure — what "verifying
  one entry" actually means, and which four things to edit — is documented on
  the list itself.

### Security

- **The sidecar's HTTP control surface is authenticated, deny-by-default.**
  Every route on the sidecar app now sits behind an `app.use("*")` middleware
  (`runtime-pi/sidecar/app.ts`) that refuses any request not presenting the
  run's sidecar token on the `x-appstrate-sidecar-auth` header
  (`SIDECAR_AUTH_HEADER`, `packages/core/src/sidecar-types.ts`). The comparison
  is constant-time and fails closed on both halves — an absent header AND an
  unconfigured sidecar are each a refusal, so a sidecar with no token answers
  nobody. The refusal is a bare `401 { "error": "unauthorized" }`: no
  `WWW-Authenticate` challenge and no hint about which half failed. `GET /health`
  is the single exemption, because the orchestrator probes it before the run
  exists and it discloses one bit.

  **The per-run Docker network had stopped being the boundary.**
  `integration-runtime-adapter-docker.ts` attaches every third-party integration
  runner to the same bridge and hands it `http://sidecar:<port>`, so "on the
  network" no longer meant "is the agent": without a token, a
  `source.kind: "local"` integration reached the LLM reverse proxy with one
  `curl` and spent the organization's provider credential unattributed. `/llm/*`,
  `/mcp`, `/integrations/boot-report` and `/runtime-events` had each ended up
  open one at a time, which is why the gate is deny-by-default rather than
  per-route opt-in — a route added later is protected without anyone remembering
  to say so.

  **The token is NOT the run token and carries none of its authority.** It is
  256 bits minted per run by the launcher (`randomBytes(32)`,
  `apps/api/src/services/run-launcher/pi.ts`) and handed to both sides of the
  pair — the sidecar's `SIDECAR_AUTH_TOKEN` and, via `buildRuntimePiEnv`, the
  agent container's. It asserts "I am the agent container talking to my own
  sidecar" and nothing more; the zero-knowledge boundary is unchanged, the agent
  still holds no token that can call the platform back, and this one cannot be
  used to derive one. It gets its own header rather than `Authorization` because
  on `/llm/*` that slot already carries the vendor credential placeholder the
  sidecar swaps for the real key, and both `/llm/*` forwarding paths strip it
  (and its `x-appstrate-pi-sdk` sibling) so it never rides on to a vendor.

  `runtime-pi/entrypoint.ts` now deletes `SIDECAR_AUTH_TOKEN` alongside
  `SIDECAR_URL` once the MCP client, the runtime-event drainer and the Pi model
  record each hold their own copy — together they are the capability to spend
  the org's provider credential, and the agent loop runs model-chosen shell
  commands over attacker-influenced input.

  **Operators: the platform and both runtime images must move together.** A
  sidecar image predating this change ignores the header and stays open; an
  agent image predating it presents nothing and gets `401` on every call. The
  #1201 image-trio boot guard already refuses a deployment whose platform,
  `PI_IMAGE` and `SIDECAR_IMAGE` versions disagree, so a correctly pinned
  compose file cannot land in either state.

## [1.0.0-beta.53] - 2026-08-26

No entries were recorded for this release. `CHANGELOG.md` is byte-identical at
`v1.0.0-beta.52` and `v1.0.0-beta.53`, so everything below shipped in beta.52
or earlier.

## [1.0.0-beta.52] - 2026-08-25

### Added

- **The `check` chain now fails on dead exports** (`bun run verify:dead-code`,
  backed by [knip](https://knip.dev) and `knip.config.ts`). `no-unused-vars`
  only sees locals — an exported symbol is "used" by construction — so nothing
  in the gate could answer "does this exported symbol still have a reader".
  That blind spot is what let the dead weight removed in the previous audit
  accumulate for months. The same pass also reports dead files and unused
  dependencies. Entries and ignores in `knip.config.ts` each carry a
  justification: an entry says _what reaches the file_, an ignore says _why
  knip is structurally blind_.

  Published packages are deliberately out of scope for public-export death:
  `@appstrate/core`, `@appstrate/afps-runtime` and the `@appstrate/module-*`
  packages are consumed out of tree, so "no in-repo reader" is not evidence.
  That exemption is obtained by hand, not inherited: knip derives no entry
  from a package manifest — it reads neither `exports` nor `bin`, `main` or
  `module` — and declaring an `entry` array for a workspace replaces even its
  filename defaults. So each published workspace must re-declare every target
  of its export map in `knip.config.ts`, or its whole public surface reads as
  dead. Letting that drift is what produced a ~161-finding false red.

- **`integration_dropped` — a run that starts without an integration it
  declared now says so, in the run log** — "run with what you have" is a
  supported product mode: an agent whose integrations are only partly connected
  still starts, with the subset that resolved. It started SILENTLY, though. A
  run missing its Gmail tools looked exactly like a run whose agent simply
  chose not to call them, and the only trace was a `logger.warn` on the
  server, which the person reading the run page cannot see. The most common
  report was "the agent is ignoring my instructions", for a run that never had
  the tools those instructions name. `resolveIntegrationSpawns` now returns
  every drop alongside the specs, and the pipeline writes one `warn` `run_logs`
  row per dropped integration at kickoff — event `integration_dropped`, ordered
  before the container's own output, carrying `integrationId` and a
  machine-readable `reason` (`not_found`, `not_integration`,
  `invalid_manifest`, `not_installed`, `remote_url_missing`,
  `local_server_ref_missing`, `mcp_server_unresolved`,
  `mcp_server_not_runnable`, `no_delivery`, `resolve_error`) plus an optional
  `detail` when the reason alone is not actionable. It rides the same
  `pg_notify` → SSE path as the container's breadcrumbs, so it shows up live.
  Nothing about which runs start changes: a healthy run writes zero rows, and
  the marker swallows its own write failures so it can neither slow down nor
  fail a kickoff that is otherwise ready.

### Changed

- **BREAKING: run and schedule `GET` routes now enforce a read permission.**
  Eight reads were gated on org membership alone and enforced nothing about
  what the caller may do, so any credential that could reach the org could
  list runs, read a run, stream its logs, and read every schedule. Each now
  requires the scope it was always documented to require:

  | Route                                      | Scope            |
  | ------------------------------------------ | ---------------- |
  | `GET /api/runs`                            | `runs:read`      |
  | `GET /api/runs/{id}`                       | `runs:read`      |
  | `GET /api/runs/{id}/logs`                  | `runs:read`      |
  | `GET /api/agents/{scope}/{name}/runs`      | `runs:read`      |
  | `GET /api/schedules`                       | `schedules:read` |
  | `GET /api/schedules/{id}`                  | `schedules:read` |
  | `GET /api/schedules/{id}/runs`             | `schedules:read` |
  | `GET /api/agents/{scope}/{name}/schedules` | `schedules:read` |

  **No org role loses access.** Every role down to `viewer` holds both scopes,
  and session auth derives permissions from the role, so the dashboard and any
  cookie-authenticated client are unaffected.

  **The change is breaking for API keys and OIDC clients**, which carry exactly
  the scopes they were minted with, intersected with the creator's role — there
  is no "narrow scope implies the rest" fallback. **Audit issued key scopes
  before upgrading.**

  Two callers are affected in a way worth naming, because both LAUNCH before
  they read and so leave a billed run behind rather than failing cleanly:

  - `appstrate run --remote` and `appstrate/github-action` trigger with
    `agents:run`, then poll `GET /api/runs/{id}` and `…/logs`. A key narrowed
    to `agents:run` now starts the run and 403s on every poll. The CLI's own
    failure hint used to name `agents:run` alone and now names both scopes.
  - `run_and_wait` over MCP dispatches the launch in-process with the caller's
    own auth and then polls the same route; its tool description tells the
    model not to fall back to `getRun`, so there was no recovery path. It now
    pre-checks `runs:read` alongside `mcp:invoke` and refuses BEFORE launching.

  `detect:breaking` reports these as non-breaking additions, and that is
  correct about the OpenAPI _document_ — adding a `403` response is schema-
  additive. It says nothing about runtime behaviour, which is why this entry
  exists.

- **BREAKING: `document` is now `file`, everywhere the concept is named
  (#1177) — and the compatibility layer the rename shipped with is gone.**
  `publish_document` accepted Markdown, HTML, source code, a PDF, an image —
  anything on the agent's filesystem — but "document" promises a Word or a PDF
  to whoever reads the tool description, the model included. The word was a
  false friend, so the concept is renamed from the schema to the wire.

  The rename first shipped a READ alias on every wire-visible spelling, each
  one justified by a single sentence: "the runtime image and the platform
  deploy independently". `v1.0.0-beta.51` is precisely the artifact on the
  other side of that sentence, and it speaks every retired shape: it registers
  `/api/runs/{runId}/documents` and `/api/runs/{runId}/documents/{name}` and
  not one `/files` route; `runtime-pi/publish.ts` posts each deliverable to
  `…/documents` under `X-Document-Name`; `runtime-pi/provision.ts` fetches its
  input manifest from `…/documents`; `packages/afps-runtime/src/events/cloudevents.ts`
  stamps `dataschema` on every canonical event; and its row ids are `doc_`. So
  the argument for deleting the layer is NOT that nobody ever spoke the old
  shapes — the last release did. It is that the PAIRING of such an artifact
  with this platform is now refused at boot: the environment schema will not
  start unless the platform's own `APP_VERSION` and both runtime image tags
  agree (see the entry below), so an old image cannot be _configured_ against
  a new platform.

  **That rule has blind spots, and they are the whole residual risk.** They
  come in two kinds. The comparison carves itself out wherever a tag cannot
  answer the question — a runtime ref pinned by digest alone silences it
  outright (`findRuntimeImageTagMismatch` returns `null` the moment either ref
  parses to no tag), and a platform with no release identity drops out of the
  trio, degrading the rule to the image-pair rule it grew from; the
  authoritative list of those carve-outs lives with the comparison in
  `@appstrate/core/image-ref`. And then there is the one that is not a carve-out
  at all: this is an env-schema check evaluated at BOOT, so it says nothing
  whatsoever about containers **already running** when the platform restarts.
  (Same-tag-two-builds drift — `:latest` rebuilt on one side — is invisible to
  tag comparison by construction; `runtime-image-pair.ts` catches it from the
  OCI revision labels after the pre-pull, and only WARNS.)

  That second kind is the operational one, and it needs a step in the upgrade
  rather than a paragraph. A run container started by the PREVIOUS
  platform process survives a `compose up -d`: the boot sweep finalizes only
  runs whose heartbeat has already gone stale (`listOrphanRunIds`, cutoff
  `RUN_STALL_THRESHOLD_SECONDS`), and the container sweep preserves anything in
  state `running` (`isReclaimableContainer`); a container still executing a run
  satisfies neither reap condition. It keeps posting to the new API, and its
  `POST …/documents` now
  404s. In the uploader a 404 is a non-retryable 4xx, so the deliverable is
  abandoned and the outputs sweep reports `artifacts.status: "partial"`. That
  field is not an input to the run's status — `mapTerminalStatus` reads only
  `result.status` / `result.error` — so **a run whose work succeeded still
  settles `success`, with its deliverable simply missing**, which is the exact
  silent failure the aliases existed to prevent. **Drain in-flight runs before
  restarting the platform**; see OPERATOR ACTIONS below.

  What is verified about released consumers is narrower, and holds: the
  released CLI never called the retired paths, neither `cloud` nor
  `connect-helper` contains any retired wire shape, and the SPA is baked into
  the platform image, so a served build cannot be older than the platform
  serving it. The layer is deleted, not deprecated.

  | Surface             | Before                                                                                    | After                                                                     |
  | ------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
  | Runtime tool        | `publish_document`                                                                        | `publish_file`                                                            |
  | URI scheme          | `document://<id>`                                                                         | `appfile://<id>`                                                          |
  | REST                | `/api/documents/*`, `/api/runs/{id}/documents[/{name}]`, `/preview/documents/{id}`        | `/api/files/*`, `/api/runs/{id}/files[/{name}]`, `/preview/files/{id}`    |
  | MCP tools           | `list_documents`, `read_document`, `import_package_document`, `validate_package_document` | `list_files`, `read_file`, `import_package_file`, `validate_package_file` |
  | Run event / run log | `document.published`, `event: "document"`                                                 | `file.published`, `event: "file"`                                         |
  | Run DTO             | `document_counts`                                                                         | `file_counts`                                                             |
  | Inline launch body  | `context_documents`                                                                       | `context_files`                                                           |
  | Upload header       | `X-Document-Name`                                                                         | `X-File-Name`                                                             |
  | Permission resource | `documents:read`, `documents:delete`                                                      | `files:read`, `files:delete`                                              |
  | Problem code        | `document_count_exceeded`                                                                 | `file_count_exceeded`                                                     |
  | Tables              | `documents`, `document_links`                                                             | `files`, `file_links`                                                     |
  | French UI           | « Documents »                                                                             | « Fichiers »                                                              |

  `appfile://` rather than `file://`: the latter already means the local
  filesystem and is what MCP uses for local resources, so an opaque platform id
  under it is ambiguous to the model and to every MCP client.

  **The rename now reaches the physical layer too**, and none of it has an
  alias. The row-id prefix is `file_` (`prefixedId("file")`, validated by
  `FILE_ID_RE`); the durable storage bucket and its `storage_key` prefix are
  `files`, and the run-workspace input prefix is `{runId}/files/`; the
  `storage_deletion_jobs.reason` labels are `file_deleted` / `file_expired`;
  and the four file-limit environment variables are renamed:

  | Before                     | After                       |
  | -------------------------- | --------------------------- |
  | `DOCUMENT_MAX_FILE_BYTES`  | `FILE_MAX_BYTES`            |
  | `DOCUMENT_RETENTION_DAYS`  | `FILE_RETENTION_DAYS`       |
  | `RUN_MAX_DOCUMENTS`        | `RUN_MAX_FILES`             |
  | `WORKSPACE_MAX_DOCS_BYTES` | `WORKSPACE_MAX_FILES_BYTES` |

  An `.env` still carrying an old variable name is not read — the schema
  ignores it and the limit silently reverts to its default — so grep for the
  left column above. See `docs/ENV.md` and `docs/architecture/FILES.md`.

  **What is gone, and what a caller gets instead:**

  1. **The nine `/documents` route registrations — six on the file routes,
     three run-scoped — are gone. They 404.** Eight operations drop out of the
     OpenAPI document, along with both alias generators in the spec (the second
     of which was a divergent copy that hand-rolled an unanchored
     `replace("/files", "/documents")`). The baseline is regenerated in the same
     commit, as `detect:breaking` requires, so CI reports no change and this
     list is the record. Use `/api/files/*` and
     `/api/runs/{id}/files[/{name}]`.
  2. **`X-Document-Name` is gone, and `X-File-Name` is now properly
     `required`** — the alias was the only reason it was not. An upload
     arriving without `X-File-Name` is an explicit `400`.
  3. **`context_documents` on both inline-run bodies, and the `dataschema`
     CloudEvents attribute on the run-events ingestion route, are `400`s.**
     Each of those bodies is `.strict()`, so the retired field is refused by
     name rather than stripped. The `run_and_wait` TOOL ARGUMENT of the same
     name used to be canonicalized to `context_files` by the shared launch
     client; it is now refused by name there too. Refused rather than merely
     unread, because that client builds the launch body from an allowlist —
     an argument nobody names is invisible, and the run would start with
     nothing mounted while every layer reported success.
  4. **`document.published` is no longer accepted as a runtime-tool event**, at
     either acceptor — and the two are safe for different reasons. Inside the
     container the reason is structural: the only producer of that name is
     core's own `filePublishedEvent`, bundled into the SAME artifact as the
     trust-boundary acceptor `reEmitRuntimeToolEvents`, so there is no version
     boundary between them and the retired name can only arrive forged, which
     is what the acceptor's drop is for. The platform-side sink
     (`persistRunEvent`) is a DIFFERENT artifact reached over HTTP, so that
     argument does not reach it; what does is the image-tag rule above — plus
     the fact that the event's own precondition went with it, since a
     pre-`#1177` container emits `document.published` only after a SUCCESSFUL
     `POST …/documents`, and that route now 404s.
  5. **`workspace/documents/` and the `documents` twin key in the run-input
     manifest are gone from both sides.** `runtime-pi/provision.ts` no longer
     probes `/documents` after a `404` on `/files` (that `404` is the ordinary
     "this run carries no input files" case, so the fallback cost a second
     signed round-trip on the common boot path to reach a route no platform
     serves), no longer reads `manifest.files ?? manifest.documents`, and no
     longer symlinks `documents -> files` in the workspace. The manifest's
     `documents` key was in `required`, which made the deprecated spelling
     contractually mandatory. A pre-rename manifest object now fails loudly at
     both consumers: the serve path `500`s and the container dies with
     `Failed to fetch files manifest` rather than starting with an empty
     workspace, and the deletion path throws and dead-letters.
  6. **`document://` no longer parses.** It survived to read historical rows,
     but every URI ever written under it addresses a `doc_` id and `FILE_ID_RE`
     stopped accepting those, so the only form the accept path could still have
     matched was `document://file_…` — which no build has ever emitted. A
     `document://` value now fails at `parseFileUri` instead of one line later
     on the id, in the same `400`.
  7. **`documents:read` / `documents:delete` are refused, and this is the one
     retirement with a real caller behind it.** The read-time alias layer is
     gone: `LEGACY_PERMISSION_RESOURCE_ALIASES`, `canonicalPermission`,
     `canonicalPermissions`, `acceptedPermissionSpellings`, the second-chance
     branch inside `makePermissionGuard` (which backs all three permission
     guards), and the scope canonicalizers across the OIDC module. The alias
     itself never shipped — but `documents:*` **is** the spelling every
     released Appstrate advertised, so a third-party OAuth client integrated
     against `v1.0.0-beta.51` holds it in config and now gets `invalid_scope`
     at `/oauth2/authorize` instead of being silently rewritten. That is a
     deliberate trade: for a beta with no production data, a loud refusal is
     the right failure and a silently under-granted scope is not. The live
     windows are bounded by their own TTLs — an access token expires in 15
     minutes, a pending authorization code in 10 — and an
     `OIDC_INSTANCE_CLIENTS` value still naming `documents:read` fails boot
     with a message that prints the offending string rather than rewriting it.
     What the caller SENDS is refused; what is already STORED is migrated —
     `0046` rewrites every persisted spelling, so no existing credential is
     silently narrowed. See "Migrations" below.

     The API-key write path now refuses on the same principle. `POST
/api/api-keys` with a scope that is not grantable at all — an unknown
     string, a retired spelling like `documents:read`, or a session-only
     permission — is a `400` naming the offender, where it previously filtered
     the value out and answered `201` with a key that then 403'd on
     everything. A scope that is valid but above the creator's own role is
     still narrowed silently: that is a real rule ("you cannot delegate more
     than you hold"), not a swallowed typo, and the scopes-omitted default
     branch relies on it.

     Three tests were passing only because of the alias, which justifies the
     removal on its own: `enduser-token-auth` minted tokens carrying
     `documents:read` and asserted `/api/files/*` answered `200`. #1193 renamed
     the routes and left the scopes on the old spelling; the alias hid the gap.

  **Nothing reads an old spelling any more.** The rename shipped with a read
  alias on every wire-visible spelling. The last five were kept on the
  strongest ground available — a value a RELEASED build wrote into a place the
  current build still reads, or a vocabulary a protocol had told a client was
  stable — and they are gone too, because no such value and no such client
  exists:

  - `run_logs` rows tagged `event: "document"` are no longer rendered
    (`PUBLISHED_FILE_LOG_EVENTS` is now just `["file"]`). Such a row would show
    without its attachment — an absence, not an error.
  - The `documents` key of a persisted `run_and_wait` result, and items keyed
    `document_id`, are no longer read. Only `files` / `id` / `file_id` are.
  - `publish_document` in `manifest.runtime_tools` is no longer canonicalized.
    Author input naming it is REFUSED; a stored manifest has it DROPPED and the
    drop REPORTED to the caller — never silently reinterpreted as `publish_file`.
  - The four retired MCP tool names are no longer registered. A client holding
    a cached tool list gets `-32602 Unknown tool` and re-lists; that was the one
    alias with a live protocol argument behind it (`tools.listChanged: false`),
    and the cost is transient where the second dispatch path was permanent.
  - `context_documents` as a `run_and_wait` tool argument is REFUSED BY NAME.
    That distinction is the whole point: the launch body is built from an
    allowlist, so merely not reading it would make it invisible — the run would
    start with nothing mounted and every layer would report success.

  Two more went with them: the `setDocumentStorageLimit` platform-services
  alias (`@appstrate/cloud` now binds `setFileStorageLimit`; see the ship order
  below) and every retired run-detail tab hash. The `result.text` /
  `result.text_truncated` fields of the removed `report` tool left the run
  resource at the same time.

  **Ship order, and it is not optional — the platform goes FIRST.**
  `@appstrate/cloud` binds the storage capability off the LIVE services object
  this platform injects, not off its pinned types, so the rename does not reach
  its read. The instinct is to ship cloud first; the build topology says
  otherwise. The cloud image is built
  `FROM ghcr.io/appstrate/appstrate:${APPSTRATE_VERSION}` and resolves
  `@appstrate/core` out of that image, so the two are ONE deployed artifact and
  never meet each other's old version at runtime. What gates cloud is its CI,
  which typechecks inside the newest PUBLISHED release: `v1.0.0-beta.51` has
  only `setDocumentStorageLimit`, so appstrate/cloud#52 is red until a release
  carries the new name. Sequence: merge and release this → re-run cloud's
  checks → merge cloud. Publishing core `8.0.0` to npm is NOT on that critical
  path; cloud never resolves core from the registry.

  **What a consumer has to do:**

  1. **The run resource field `document_counts` is now `file_counts`, and
     `primary_document_id` is gone.** There is NO response-side alias for
     either: an out-of-tree API consumer still reading them gets `undefined`,
     silently, with a `200`. This repo has already broken a consumer exactly
     this way (`github-action` sending a removed field), so it is spelled out
     rather than left to the diff. Read `file_counts.{input,output}`; for "which
     file to show", see the derived rule under Removed.
  2. **Five RFC 9457 problem codes are renamed, and NONE of them has a read
     alias.** The code is a string a client branches on; an unrecognised value
     falls to whatever the client's default arm does, silently.

     | Before                    | After                 | Raised by                                                                                       |
     | ------------------------- | --------------------- | ----------------------------------------------------------------------------------------------- |
     | `document_count_exceeded` | `file_count_exceeded` | `413`, `RUN_MAX_FILES` over-cap (`@appstrate/core/api-errors`)                                  |
     | `document_in_use`         | `file_in_use`         | `409`, `DELETE /api/files/{id}` on a file a live run still links (`services/files.ts`)          |
     | `document_unavailable`    | `file_unavailable`    | `409`, an input file deleted between resolve and run creation (`services/state/runs.ts`)        |
     | `duplicate_document_name` | `duplicate_file_name` | `400`, colliding workspace names in a run's input manifest (`services/run-file-naming.ts`)      |
     | `document_uri_in_prompt`  | `file_uri_in_prompt`  | field-level code inside the `400 validation_failed` on an inline run (`services/inline-run.ts`) |

     The limits and the statuses are unchanged; only the strings moved.

  3. **`publish_document` is now `publish_file` and no longer accepts
     `presentation`.** The retired id is not aliased: author input naming it is
     refused, and a stored manifest has it DROPPED with the drop REPORTED to
     the caller. That report is the part that matters —
     `dropRetiredRuntimeTools()` removes ids it does not recognise, so a silent
     drop would strip the tool from an agent that had selected it with nothing
     in any log. A caller that still sends `presentation` has it ignored, not
     rejected.
  4. **The four MCP tools are renamed, and the old names are gone.**
     `list_documents`, `read_document`, `import_package_document` and
     `validate_package_document` are no longer registered, hidden or otherwise,
     and the `document_uri` argument is no longer renamed on the way in. The
     server advertises `tools: { listChanged: false }`, so a client that listed
     before the upgrade and calls an old name after it gets `-32602 Unknown
tool` and re-lists. That is the one alias here with a live protocol
     argument behind it; the cost of dropping it is transient, where a second
     dispatch path for four capabilities was permanent.

     One MCP break is NOT covered by any alias, and it is client-facing: a
     dynamically-registering client whose published Client ID Metadata Document
     still declares `documents:read` / `documents:write` now fails registration
     with `invalid_scope`. `@better-auth/cimd` lists `scope` in
     `ALLOWED_METADATA_FIELDS` and feeds it into
     `createOAuthClientEndpoint(..., { isRegister: true })`, which validates
     every requested scope against the server's set and throws on anything
     outside it. Nothing is silently mis-granted — registration is refused
     outright — but the client's own metadata has to be updated to the `files:`
     spelling. Tell any partner registering through CIMD before you deploy.

  5. **The four OpenTelemetry metric series are renamed:
     `appstrate.documents.created`, `.deleted`, `.storage_limit_rejections` and
     `.partial_publications` are now `appstrate.files.*`.** Nothing errors —
     dashboards, alerts and recording rules built on the old series simply go to
     zero and stay there. Repoint them, and check any alert whose condition is
     "below threshold": those fire, and the ones that are "above threshold" go
     quiet without ever telling you why.
  6. **`@appstrate/core`: the `./document-uri` subpath is now `./file-uri`**,
     with `DOCUMENT_URI_PREFIX` → `FILE_URI_PREFIX`, `isDocumentUri` →
     `isFileUri`, `parseDocumentUri` → `parseFileUri`, `documentUri()` →
     `fileUri()`, `extractDocumentIds[FromText]` → `extractFileIds[FromText]`,
     plus renames on `./permissions`, `./telemetry`, `./api-errors`, `./module`
     and `./run-and-wait-client`. **Core is NOT published from this branch** —
     but this build cannot ship before it is. `cloud` binds
     `services.setFileStorageLimit` off the LIVE services object this platform
     injects at boot, and the deprecated `setDocumentStorageLimit` alias that
     used to cover that seam is gone. A type-level pin never protected it: a
     property read at boot does not typecheck. Ship order is this platform
     release → `cloud` (appstrate/cloud#52, whose CI cannot go green until such
     a release exists) → npm publication of core `8.0.0` when it suits other
     consumers. Cloud's range is raised to `>=8.0.0` as a truthful declaration
     — the published `7.0.0` exposes only the old name — not as a resolution
     constraint, since core is an optional peer it takes from the image.
     `connect-helper` reads none of this surface. See
     `packages/core/CHANGELOG.md`.

  **OPERATOR ACTIONS, and SQL cannot perform them.** Migration
  `0044_finish_file_rename` carries the data half — it rewrites every
  `files.storage_key` from `documents/…` to `files/…`, the outbox's copy of the
  bucket name, the run-workspace keys the outbox holds, and the two deletion
  reasons. **It moves no bytes.** Until the objects follow, a download `404`s on
  a file that physically exists. In the same window:

  - **drain in-flight runs BEFORE the platform restarts**, and do not launch
    new ones until the window closes. A container the previous platform process
    started is not stopped by the upgrade and is not reaped at boot while it is
    still heartbeating, so it survives into the new platform and its
    `POST …/documents` 404s — losing the deliverable while the run finalizes
    green. This is the same drain the run-workspace rename below needs, so one
    drain covers both;
  - copy the `documents` bucket onto `files` and drop the old one
    (`aws s3 sync s3://documents s3://files`, or `mc mirror`); on filesystem
    storage (tier ≤ 2) it is a directory rename under
    `./data/storage/`, `documents` → `files`;
  - rewrite the second key segment of every `{runId}/documents/<name>`
    run-workspace object to `{runId}/files/<name>`. **In-flight runs do not
    survive that rename — drain them first.**

  **A database holding `doc_` ids should be reset, not migrated.** Existing
  `files.id` values are deliberately NOT re-minted, and `FILE_ID_RE` now
  accepts only `file_`, so those rows are unaddressable: the id fails
  validation before any query reaches them. Re-minting is not a two-table
  `UPDATE` — the id is quoted inside `runs.input`, `runs.result`, `run_logs`,
  chat payloads and append-only `audit_events.after` — and a partial rewrite
  would silently break every rerun, which is worse than none.

  **Stored permission scopes are the opposite case — they ARE migrated.** The
  verdict above does not extend to them: `0046_legacy_permission_scope_strings`
  rewrites every persisted `documents:*` spelling to `files:*` at migration
  time, across all seven columns that carry the vocabulary — the five `text[]`
  ones (`api_keys.scopes`, `oauth_clients.scopes`, `oauth_consents.scopes`,
  `oauth_refresh_tokens.scopes`, `oauth_access_tokens.scopes`) and the two
  space-delimited `text` ones (`cli_refresh_tokens.scope`, `device_codes.scope`).
  A credential issued under the old spelling therefore keeps exactly the grant
  it was issued with. That rewrite is load-bearing, not cosmetic: with the read
  alias gone, `resolveApiKeyPermissions` intersects a key's stored scope set
  with its creator's role permissions and DROPS what it does not recognise, so
  an un-migrated `documents:read` would leave the key authenticating and
  silently granting less — the same silent under-grant on every CLI refresh
  rotation (`narrowScopeToClient`) and every live bearer token
  (`scopesToPermissions`).

  **The read path stays canonical-only, by design.** Nothing translates
  `documents:*` at read time any more, and nothing should: an OAuth client that
  still SENDS the old spelling is refused outright with `invalid_scope` at
  `/oauth2/authorize`. That is the deliberate trade — a loud refusal a caller
  can see and fix, rather than a rewrite that hides the drift. The migration
  fixes what is already STORED; it does not make the old spelling acceptable on
  the wire.

  **Migrations.** `0042` drops the `presentation` column with its partial unique
  index and CHECK. `0043` is a pure `ALTER … RENAME` of the tables, columns,
  enum type, indexes and constraints — catalog-only, no table rewrite, no data
  movement, no window where a constraint is absent. The previous `0044` and
  `0045`, which rewrote persisted `documents:*` scope strings, are **deleted**
  along with their journal entries and snapshots, and their numbers reused:
  `0044_finish_file_rename` is the physical-layer migration described above,
  and `0045_drop_integration_refresh_failure_timestamp` drops one more
  write-only column. Their scope rewrite is not lost — it lands at
  `0046_legacy_permission_scope_strings`, which carries both column shapes in
  one file. All of them are idempotent and converge from a partially applied
  state.

  A database that already applied the OLD `0044`/`0045` carries a
  `drizzle.__drizzle_migrations` watermark that now matches no journal entry.
  Drizzle compares timestamps rather than tags, so nothing errors and the new
  `0044`, `0045` and `0046` all still run; the bookkeeping table simply records
  two migrations this folder can no longer explain, and the forward-only scope
  rewrite they performed produced exactly the strings `0046` produces, so it
  finds nothing left to do.

  **`0043` is irreversible, and the rollback is a hard outage, not a degraded
  mode.** There is no down migration in the repo and `0043` creates no
  compatibility view. Once boot has applied it, the previous release's code
  queries `documents`, `document_links` and `organizations.documents_bytes_*` —
  none of which exist under those names any more. **Take a database snapshot
  immediately before the deploy**; it is the only fast way back. To reverse by
  hand:

  ```sql
  ALTER TABLE "files" RENAME TO "documents";
  ALTER TABLE "file_links" RENAME TO "document_links";
  ALTER TABLE "document_links" RENAME COLUMN "file_id" TO "document_id";
  ALTER TABLE "organizations" RENAME COLUMN "files_bytes_used" TO "documents_bytes_used";
  ALTER TABLE "organizations" RENAME COLUMN "files_bytes_limit" TO "documents_bytes_limit";
  ALTER TYPE "public"."file_purpose" RENAME TO "document_purpose";
  ```

  Constraint and index names are cosmetic to the old code and can be left
  alone. `0042` is not reversible at all — the `presentation` column and its
  data are dropped, and only the snapshot brings them back. Neither is the
  physical `0044`: the object move it requires is yours to undo too.

  **Deploy order is now enforced rather than documented — for the pairings the
  check can see.** Rolling the platform and the runtime images out of step used
  to be a live hazard — a new image against an old platform posted every
  `publish_file` to a `/files` route that did not exist, so the run finished
  with no deliverable and nothing in the platform log said why. The version
  contract below refuses to boot on that pairing, so for a configured mismatch
  the failure moved from "silent, at run time" to "loud, at start". It stays
  silent wherever that check is blind — its own carve-outs (`image-ref.ts`),
  and above all a container already running when the platform restarts, which
  no boot-time check can see — which is why the drain step above is part of
  this upgrade. Ship the platform and both images from one version, which is what
  all four shipped compose paths already do.

- **BREAKING: the runtime images must now agree with the PLATFORM's version,
  not just with each other — and a disagreement fails boot.** #1201 turned
  `PI_IMAGE` / `SIDECAR_IMAGE` into a version contract, but the check compared
  the pair to itself: a platform at version X with both runtime images at X−1
  booted happily and then failed runs with the opaque upstream error the
  contract exists to prevent. That is exactly the skew half a dozen
  compatibility shims in this codebase were justified by, including the
  `document` aliases removed above.

  The comparison now includes `APP_VERSION`, which already existed — baked by
  the Dockerfile, fed by `release.yml` as the git ref, surfaced on `/health`
  and in the SPA footer. No new variable, no file read at boot.

  The two halves are deliberately not symmetric. `PI_IMAGE` and `SIDECAR_IMAGE`
  are always compared to each other literally, as they were under the pair
  rule: every compose file sets both from one `${APPSTRATE_VERSION}`, so any
  difference between them is a half-done edit whatever tag family it is in. The
  platform joins the comparison only when **all three values are release
  versions**. `APP_VERSION` is a git ref name, so it can equal an image tag only
  in the one family (`{{version}}`) the two namespaces share; `release.yml`
  publishes three others for the very same image (`latest` — documented as the
  compat fallback for consumers that skip the CLI —, `{{major}}.{{minor}}`, and
  `sha-<sha>`). Comparing against those, or against a non-release build stamp
  (`dev`, the Dockerfile default and source-run fallback; `health-container-e2e`,
  what the container health job builds with against `:local` images), does not
  detect skew — it makes the rule unsatisfiable, since no legitimately-built
  image tag can ever equal such a value and the only escape would be pinning
  digests. Any of those drops the platform out and the rule degrades to the pair
  rule, which is what keeps dev boxes, preview deployments, that CI job and
  `:latest` consumers booting. A digest-pinned ref on either image is exempt
  outright: a digest identifies an image by content, so there is no version to
  compare, and an operator pinning digests has taken explicit control of image
  identity.

  **What this deliberately does not catch.** Both runtime refs floating on
  `:latest` under a released platform is accepted. That is not a gap left open
  by choice of predicate — tag comparison cannot see it at all: `APP_VERSION` is
  baked at build time and reads identically whether the platform image was
  pulled by its version tag or by `:latest`, so `{platform 1.0.0-beta.52, pi
latest, sidecar latest}` is byte-for-byte the same input as the supported
  all-`:latest` deployment. Only something reading the images actually present
  on the host can separate them. `runtime-image-pair.ts` is untouched and stays
  complementary for exactly that reason: it compares OCI revision labels after
  the pre-pull — the same-tag-two-builds case — and it warns rather than
  refusing. Promoting that guard to a refusal, not re-tightening the tag rule,
  is the way to close this.

- **Long Anthropic cache retention is refused on the model record, not by
  convention — and `cacheRetention` is no longer forwarded from the
  container.** Both doorways to 1-hour cache creation were open:
  `FORWARDED_OPTION_KEYS` carried `cacheRetention` and `projectRequestOptions`
  relayed it verbatim from the container's own request body, and pi-ai also
  resolves the option from `process.env` at request time, so agent code inside
  the container could set `PI_CACHE_RETENTION` directly. Either way Anthropic
  bills those cache-creation tokens at 2× the input rate while
  `computeTokenCost` has no term for them, so the platform's authoritative
  price came out low with nothing to notice.

  Both model builders now set `compat.supportsLongCacheRetention: false`, which
  pi-ai honours on every API shape it drives (`anthropic-messages`,
  `openai-responses`, `openai-completions`); the sidecar's `compat` is no
  longer conditional on adaptive reasoning, with the existing
  `forceAdaptiveThinking` folded in. `cacheRetention` also leaves the forwarded
  option set on boundary-hygiene grounds — `"none"` steers caching too, and the
  sidecar has no business honouring a container-chosen knob whose semantics
  differ per vendor. It is logged as discarded by the existing set difference.
  Caching itself is unaffected; only the 1-hour TTL is.

- **The run page is four fixed tabs: Outcome, Fichiers, Exécution,
  Configuration.** The previous set (Résultat / Deliverable / logs / memory /
  files / info) grew by accretion, mixed three unrelated questions across five
  panes, and made two of them appear and disappear per run — so the strip had a
  different shape depending on which run you opened. Now every pane renders for
  every run: **Outcome** is what the run produced (the `output` tool's value,
  the files it produced, the memory it wrote), **Fichiers** is every file
  attached to the run — imported and produced, **Exécution** is how it ran
  (logs, execution details, usage, per-turn breakdown, input payload,
  identifiers), **Configuration** is how it was set up (agent, version, trigger,
  connections).

  « Résultat » is now « Output »: the section is literally what the `output`
  tool emitted, not a verdict on the run. The top bar states whether a run is an
  inline run or an agent run.

  **The retired tab hashes no longer resolve.** `#deliverable`, `#result`,
  `#memory`, `#documents`, `#logs` and `#info` were each mapped onto the pane
  that absorbed them and rewritten in the address bar; the whole table, its
  mapping function and the rewrite effect are gone. A bookmark, a back-history
  entry or a link pasted into an old chat message now opens the default pane,
  silently — the page cannot tell that anchor apart from any other it does not
  know. Accepted so these anchors have one vocabulary rather than two.

- **BREAKING: the schedule launch bodies are validated too — it was the fourth
  launch surface, and the one where a bad value is permanent.** #1189 made every
  agent-launch body `.strict()` and value-checked, and covered three surfaces.
  `POST /api/agents/{scope}/{name}/schedules` and `PUT /api/schedules/{id}`
  freeze exactly these fields onto `package_schedules` and replay them at every
  fire, so a defect there is not one mis-executed run, it is a wrong run forever
  with a `201` as the only receipt. Three gaps, all closed against the run
  route's existing rules: `connection_overrides` values lacked `.min(1)`, and
  the pin is applied with a truthy check, so an empty id was skipped without a
  trace and every fire fell through to actor-fallback or died with
  `412 must_choose_connection`; neither schema was `.strict()`, so an unknown
  field was silently stripped; and `dependency_overrides` values were never
  checked, because a schedule resolves through `resolveEffectiveInput` +
  `validateInput` and never calls the parser the agent route gets that gate from
  — so an unresolvable value froze onto the row and failed at every fire instead
  of at the write. `minLength: 1` on `connection_overrides` is now documented at
  the three run surfaces as well: the Zod has always enforced it, and the spec
  said plain `{ "type": "string" }`.

  **Why this is BREAKING and not a fix: `.strict()` makes read-modify-write a
  `400`.** The spec's `Schedule` response component has 26 properties;
  `updateScheduleSchema` accepts 11 of them (`name`, `cron_expression`,
  `timezone`, `input`, `enabled`, the four `*_override` fields,
  `connection_overrides`, `dependency_overrides` — plus `actor`, which is not a
  response field). The other 15 are now refused BY NAME: `id`, `packageId`,
  `userId`, `endUserId`, `orgId`, `applicationId`, `last_run_at`, `next_run_at`,
  `createdAt`, `updatedAt`, `actor_name`, `actor_type`, `running_runs`,
  `unread_count`, `last_run_number`. A third-party client that does the obvious
  thing — `GET /api/schedules/{id}`, flip `enabled`, `PUT` the object back —
  previously had those keys stripped and got a `200`; it now gets a `400` on
  `id`. In-repo callers are unaffected: `useUpdateSchedule`
  (`apps/web/src/hooks/use-schedules.ts`) destructures `id` into the path and
  sends only the remaining fields as the body. Send only the fields you mean to
  change.

- **BREAKING: the launch body is validated. An unknown field is a `400`, not a
  silent drop.** The three launch surfaces handled an undeclared field three
  different ways: `POST /api/runs/remote` refused it (`.strict()`),
  `POST /api/runs/inline` stripped it (a non-strict `z.object`), and
  `POST /api/agents/{scope}/{name}/run` — which had no schema at all, only a
  `c.req.json<T>()` cast — ignored it and answered `201`. The last one is the
  failure that matters: the release above removed `config` from that body with
  no alias and no deprecation window, so a CLI, SDK or CI job still sending it
  got an accepted run executing with parameters nobody asked for, with no
  error, no log and no echoed field. Silently dropping a value the caller sent
  is how a run does something other than what was asked — the rule
  `assertFieldsUnlocked` already states, and the one `run_and_wait` was fixed
  on in the same release. Each surface now owns a `.strict()` schema for its
  own fields, and `parseRequestInput` receives an already-validated body
  instead of re-reading the request.

  Three observable changes, all on the way in:

  - an unknown field, or a declared field of the wrong type, is `400`
    `validation_failed` on all three surfaces;
  - a malformed JSON body is `400` instead of being swallowed into `{}` and
    launched as an input-less run (the `c.req.json().catch(() => ({}))`
    dialect `readJsonBody` was written to replace — the launch body was its
    last user in the API);
  - `dependency_overrides` on `POST /api/runs/inline` is `400`. It was
    accepted there and then dropped: `triggerInlineRun` never forwarded it, so
    a caller pinning a dependency got a run that ignored the pin.

  An empty body is still a valid launch (a run whose input resolves entirely
  from stored values sends none), and every documented field is unchanged.

- **`generation` is documented on the inline launch surfaces.** It was accepted
  and honoured by `POST /api/runs/inline` and `/inline/validate` but absent
  from the spec, so no generated client could reach it. The agent-run body is
  now registered in the Zod<>OpenAPI comparison, which is what turns that kind
  of drift into a failing check.

- **An agent declares ONE parameter schema, `input`. `config` is gone.** An
  AFPS manifest used to carry two — `input`, asked on every run, and `config`,
  set once at setup. Whether a value is asked every time or stored once is a
  deployment policy, not a property of the package, so it moved out of the
  portable format and into the platform: stored values plus per-field locks on
  `application_packages.input_settings`. AFPS 0.3 removes the field
  (afps-spec#16); `schema_version` still accepts any `0.x`, so a manifest that
  still carries `config` keeps validating — the platform simply ignores it.

  Input now resolves in four layers, last wins: author `default` keywords ->
  the application's stored values -> a schedule's frozen values -> the caller's
  input. A LOCKED field is refused from the last two with 400
  `locked_input_field` rather than silently dropped.

  This closes a real gap. `POST /runs` is gated by
  `requirePermission("agents", "run")` and nothing else, and the body accepted
  `config_override` with NO per-key check — so anyone who could run an agent
  could overwrite any stored value. Delegating an agent with fixed parameters,
  an admin pinning `days = 30` before handing it to their team, was not
  actually possible.

- **The platform prompt loses its `## Configuration` section.** Those values now
  render under `## User Input`. This changes the prompt sent to every agent.

- **The "configuration required" badge is gone.** With a single schema, an
  unfilled required field is simply asked at launch.

- **Migration `0040` folds every dropped column into its `input` counterpart
  before dropping it**, so no row loses a parameter: `application_packages.config`
  becomes `input_settings.values`, and `package_schedules.config_override` and
  `runs.config` merge into the respective `input`. On a key collision `input`
  wins, the same rule the manifest merge applies.

  **The manifest half was a separate, manual pass.** The DDL runs automatically
  at boot; rewriting manifests and `{{config.x}}` prompt references was done by
  `scripts/migrate-config-to-input.ts --apply`, which could only run afterwards
  because it read the renamed column. Until it had run, published agents still
  carried `{{config.x}}`, which the renderer resolves to the empty string with
  no error. That script was single-use and has since been deleted; nothing in
  the tree declares a manifest `config` section any more.

- **Three endpoints now report malformed JSON as `validation_failed` instead of
  `invalid_request`.** Two on `runs-events.ts` and one on `runs.ts`, as a side
  effect of routing their bodies through `readJsonBody`. The HTTP status is
  unchanged and no first-party client branches on the code, but `runs-events` is
  runtime-facing wire surface, so a third party matching on the string will see
  the new value.
- **`LOG_LEVEL` now reaches sidecar containers.** It was missing from
  `SIDECAR_OPERATOR_ENV_KEYS`, which made every `logger.debug` in the sidecar
  permanently unreachable under `RUN_ADAPTER=docker` and `firecracker`. Turning
  those diagnostics on is the point of the fix, so note the flip side: a host
  already running `LOG_LEVEL=debug` will now get debug output from sidecar
  containers where it previously got none. The default is `info` in both
  `.env.example` and `docker-compose.yml`.

- **A malformed `SYSTEM_INTEGRATIONS` entry now aborts boot instead of being
  skipped** — `initSystemIntegrations` logged an error and `continue`d past an
  invalid entry, a duplicate integration id, or a duplicate client id. The
  platform then came up looking healthy while serving a silently reduced
  offering, and the consequence surfaced somewhere else entirely: a dropped
  membership reads as "Integration 'X' is not installed in this application", a
  dropped client as "Administrator must register OAuth client credentials
  for …". Both blame application state for what is a typo in an env var, and
  both are found by whoever tries to connect — not by whoever deployed. A
  duplicate client id is worse than a drop: client ids are one global keyspace
  (a connection's `client_ref`), so the loser's connections would pin a ref
  that resolves to another integration's credentials, and there is no safe
  winner to pick. All three now throw at boot.

  **Operators: an upgrade against a pre-existing bad `SYSTEM_INTEGRATIONS`
  refuses to start.** That is the point — the deployment was already broken,
  just not where it was visible — but it means the fix belongs before the
  rollout, not after. The error names the entry's position in the array
  (`entry #2`), its `id` when the value survived far enough to be readable, the
  exact failing path (`clients[1].auth_key: …`) and, for a nested failure, the
  offending client by its own id, so a one-line env var does not have to be
  read by counting braces. Client secrets and system `client_id`s are redacted
  from the message, so it is safe to paste into a ticket.

### Removed

- **Three columns that were written and never read**, with their writers
  (migrations `0044` and `0045`). The `last_refresh_failure_at` columns on
  `model_provider_credentials` and on `integration_connections` were stamped
  beside `refresh_failure_count` on
  every transient refresh failure; it is the COUNTER that drives the
  `needs_reconnection` escalation, and the timestamp was never a term in that
  predicate, appeared in no DTO and in no query, and was read only by the
  integration tests asserting its own write.
  `model_provider_pairings.consumed_from_ip` was written by `consumePairing`
  and read by nothing — its "for audit" justification never held, because
  `cleanupExpiredPairings` DELETEs the row an hour past expiry and the audit
  entry written at redeem time omits the IP, so the trail it was meant to leave
  was erased and the record that survives never carried it. All three had been
  kept on the premise that they held real data already collected. Forward-only
  and cheaply so: none was an input to any decision.

- **`presentation: "primary"`, and everything behind it.** The
  `publish_document` argument, the `documents.presentation` column, its partial
  unique index `uq_documents_run_primary`, its CHECK constraint, the
  `X-Document-Presentation` ingestion header, and the derived run-DTO field
  `primary_document_id` are all gone (migration `0042`).

  It conflated two different questions — how important a file is, and whether
  the UI opens it — and forced at most one per run, which made the producing
  agent arbitrate a presentation decision that was never its call: an agent that
  wrote three peer files had to crown one or leave the run looking empty.

  What replaced it is derived from what the run produced, computed client-side
  and applied identically on the run page and in the chat: **0 produced files →
  nothing is featured; exactly 1 → it is shown by default; N → all listed, none
  opened, the user picks.** Only files with `purpose = 'agent_output'` whose own
  `run_id` is this run count — never an input, and never a file chained in from
  an earlier run via `appfile://` (which is listed in the run's container while
  still carrying `purpose: 'agent_output'`, because an earlier run produced it).
  Nothing server-side stores or computes it, which is why the dropped column
  needed no replacement pointer: there is no second place left to go stale when
  a file is deleted, expires, or is detached. In the chat the rule additionally
  waits for a settled run, because a run publishing three files emits them one
  at a time and a mid-stream count of 1 is not the final count.

  A `presentation` argument sent by a stale caller is ignored rather than
  rejected — losing a real deliverable over a dead argument would be the worse
  failure — and a runtime image older than the platform may still send
  `X-Document-Presentation`, which the ingestion route reads as nothing and
  never answers `400` to.

- **Dead declarations the new gate surfaced.** ~500 superfluous `export`
  keywords (types and values used only inside their own file), plus a handful
  of declarations that had no reader at all once the re-export was dropped —
  `createTestSession`, `parseSSEStream`, `patchProcessExit`, `seedOrgProxy`,
  `connectLoginBlock`, `getSystemPackagesByType`, `hasExternalDb`, `hasS3`,
  `itRequiresRedis`/`Docker`/`S3`/`Postgres`. No runtime behaviour changes.

- **Dependencies no source file imports.** `apps/web` declared 14
  `@radix-ui/*` packages plus `ajv`, `ajv-formats`, `class-variance-authority`,
  `clsx`, `cmdk` and `tailwind-merge` that belong to (and are declared by)
  `@appstrate/ui`; `apps/api` declared `ajv-formats`, `semver` and the
  deprecated `@types/ioredis` stub; the root manifest duplicated `ajv`,
  `@types/json-schema` and `@types/semver` already declared by
  `@appstrate/core`; `packages/db` declared `@better-auth/drizzle-adapter`
  and `@appstrate/runner-pi` declared `ajv`. Only `@appstrate/runner-pi` is
  published, and it never imported `ajv`, so installs get one fewer transitive
  package.

- **Every `config` wire field, with no alias and no deprecation window.**
  `config` on the run / inline-run / remote-run bodies; `config` and
  `config_override` on the Run resource; `config_override` on schedules;
  `config` on the installed-package listing and on `GET .../run-config`;
  `--config` on the CLI; and the error code `invalid_config`, replaced by
  `invalid_input` and joined by `locked_input_field` and
  `locked_required_field_empty`. `PUT /api/agents/{scope}/{name}/config` is now
  `PUT /api/agents/{scope}/{name}/input-settings`.

  `detect:breaking` reports "no changes" for all of it because the OpenAPI
  baseline was regenerated in the same commit. CI will not flag any of the
  above — this list is the record.

- **Twelve unscoped package endpoints are gone.** `GET`, `PUT` and `DELETE` on
  each of `/api/packages/agents/{id}`, `/api/packages/skills/{id}`,
  `/api/packages/integrations/{id}` and `/api/packages/mcp-servers/{id}`. Use
  the scoped forms instead — `/api/packages/agents/{scope}/{name}`, and so on
  for the other three types.

  Every package identifier Appstrate produces is `@scope/name`
  (`buildPackageId()` returns that unconditionally, and `0000_init.sql` is
  squashed), so no unscoped id has ever existed to address. But "unreachable"
  is too strong and is why this is a release note rather than only a source
  comment: the routes took a single-segment path parameter, so a client that
  percent-encoded a scoped id — `encodeURIComponent("@scope/name")` →
  `%40scope%2Fname` — got a working request. No in-repo or first-party consumer
  did this (`apps/cli`, `apps/web`, `e2e`, `runtime-pi`, `docs`, the GitHub
  Action, `cloud` and `connect-helper` all return zero hits), so the exposure is
  third-party integrations only. These are API-key-authenticated public routes
  removed without a deprecation window; if you call them, switch to the scoped
  form.

### Fixed

- **`appstrate run` validates the resolved input against the agent's schema
  again.** The `config` → `input` collapse (#1179) deleted the CLI's validation
  and replaced it with nothing: at `v1.0.0-beta.51` the site read
  `validateConfig(config, configSchema)` and exited with a field summary, and
  afterwards it was a bare `resolveLocalInput(...)` with no validator at all.
  The docstring claimed "the bundle's own `required` check sees the truth";
  there is no such check — the runtime reads `input.schema.required` only to
  print the word "required" beside the field. So a required field answered
  nowhere reached the model as an empty render, and a wrong-typed or
  out-of-enum value launched the container and burned tokens instead of failing
  fast, which is exactly the local/remote parity #1179 set out to deliver.
  `validateLocalInput` calls the same `validateAgainstSchema` the server's
  `validateInput` wraps, so the same (input, schema) pair reaches the same
  verdict on both sides. An agent declaring no `input.schema` accepts anything,
  so the gate is a no-op there rather than a rejection.

- **A `charset` parameter no longer routes a binary download through the text
  decoder.** `isTextLikeMimeType` tested for `;charset=` BEFORE looking at the
  media type, so an OOXML spreadsheet type answered with a `charset=utf-8`
  parameter appended took the lossy `fatal:false` text decode — the OOXML
  corruption class this resolver was rewritten to prevent.
  The docblock defended the order with "an OOXML container carries no charset",
  which is an assumption about upstream servers rather than an invariant: one
  that blanket-appends a charset defeats it. The charset rule now applies only
  when the base media type is ambiguous. A third local MIME parser in the same
  file goes with it: it did not lowercase, and its output fed an exact-literal
  comparison against `application/octet-stream`, so an upstream answering
  `Application/Octet-Stream` was treated as unambiguous — magic-byte sniffing
  was skipped and the stored file kept the mixed-case string as its `mime`.

- **A graceful shutdown is no longer pinned to its full 10s cap by a job that
  is only counting down.** `LocalQueue.shutdown()` waits for `activeJobs` to
  reach zero, and a job sleeping between retry attempts counted as active — its
  `run()` awaits its own retry timer. So a single permanently-failing job (a
  ledger replay whose org was deleted, say) held the count above zero for its
  entire retry schedule and delayed every restart by the full cap. `shutdown()`
  now abandons jobs with nothing in flight, and the retry path refuses to
  schedule or resume once shutting down — abandoning is this queue's documented
  semantics, since in-memory jobs do not survive the process and a retry that
  has not started has nothing to lose. Retry timers are `unref`'d, matching the
  existing rationale for the drain and cron intervals. Found by diagnosing a
  test flake rather than by raising its deadline: no test deadline changed.

- **CLI output redirected to a file no longer contains terminal escape codes.**
  `@clack` gates only an extra newline on CI and writes `cursor.up` /
  `erase.down` unconditionally, so `appstrate install > install.log` wrote
  control sequences into the file. The spinner now branches on `isTTY`, like
  the CLI's own colour policy, and emits plain lines otherwise. In the same
  pass, five more command modules (`doctor`, `models`, `internal`, `logout`,
  `self-update`) take the `CommandIO` sink instead of writing to the process
  globals, every direct `clack.*` call outside `lib/ui.ts` is gone, and
  `no-console` is an ESLint rule over `apps/*/src` and `packages/*/src` rather
  than a convention enforced by review — it was enabled nowhere, and one real
  offender had survived in `lib/self-update.ts`.

- **Sixteen endpoints' documented request bodies did not match the Zod that
  validates them.** The OpenAPI gate locked ~42 documented request bodies to the Zod
  that validates them and checked none of the rest, so a launch surface could
  drift from its published body with every gate green. `verify-openapi.ts` §4b
  now fails when a documented request body is neither registered against its
  Zod nor exempt with a stated reason (16 are, each with one), mirroring what
  §7b already did for responses. The drift it surfaced: the package `PUT`
  bodies required `manifest` + `content` although the handler explicitly
  supports content-only and manifest-only saves; `POST /api/packages/agents`
  required `content` where its skill and integration siblings do not; six
  documented fields were missing their length constraints; fields carrying a
  `default:` were marked `required` (Zod's default output view marks a
  `.default()` field required, which is wrong for a request body — the
  conversion now uses `io: "input"`); and two module routes (`webhooks` rotate,
  `smtp-config/test`) had no spec entry at all. The generated document is
  otherwise byte-identical: the header-block and `{values, locked_fields}`
  de-duplication in the same pass changed no wire shape.

- **One Ajv instance, so the per-run validator cache behaves.** `apps/api` stood
  up a second instance with its own `compileCached`, and the two had diverged:
  core wraps `compile` in `try/finally` with `removeSchema` and evicts FIFO,
  while the `apps/api` copy did neither — so its registry grew unbounded in a
  long-lived process, and a schema carrying `$id` compiled twice from two
  objects would throw. This is the per-run hot path. Both behaviours are now
  pinned by tests from either caller.

- **A file attached in the chat now becomes an input of the inline run it
  triggers.** It did not, for two independent reasons that had to be fixed
  together: the chat system prompt never told the model that a top-level
  `context_files` argument existed, so it had no way to pass the attachment on;
  and the shared `run_and_wait` launch client
  (`packages/core/src/run-and-wait-client.ts`) read only the canonical
  `context_files` name and dropped the legacy `context_documents` spelling
  before the HTTP call — an allowlist builds the launch body, so a model that
  reached for the argument under its pre-#1177 name, from an earlier turn or a
  stale tool listing, watched it disappear with no `400` from anywhere. The run
  started anyway, with no error and no file — the agent simply worked without
  the attachment the user had just given it. The client now canonicalizes the
  retired argument name to `context_files`; the HTTP route itself no longer
  knows the old spelling at all, and answers `400` to it.

- **Two indexes the schema declared but production never had** (#1182) —
  `idx_runs_package_started` and `idx_runs_schedule_id` were absent from the
  production database. They were the only two missing of the 132 indexes the
  schema declared when production was audited — 0039 has since dropped 18,
  leaving 114 — so every query planned around them had been running without
  them. Migration `0041_restore_squash_indexes.sql` creates both, guarded with
  `IF NOT EXISTS` because every database created FROM the squash already has
  them and the whole pending batch runs in one transaction — an unguarded
  `already exists` would abort the deploy for nearly every install.

  **Why nothing looked wrong.** `0000_init.sql` is a SQUASH and production
  predates it. Drizzle replays only the entries past a database's watermark,
  so for a database older than the squash `0000_init` is history, never
  pending work: anything the squash introduced by itself — rather than through
  a forward migration production also ran — silently never arrived. The
  bookkeeping was healthy throughout (39 rows, no gap), which is exactly why
  this went unnoticed; no migration was skipped and no record was wrong, only
  DDL was missing. The class is structural, not a one-off: the next squash
  reopens it for every index, constraint and default it introduces.

  **New operator check.** `DATABASE_URL=… bun scripts/check-index-drift.ts`
  reports every index the schema declares that a live database lacks and exits
  non-zero; `DATABASE_URL` is its only input, so it runs from a jump host with
  nothing but a production connection string. It diffs against the snapshot
  matching that database's OWN migration watermark, not the newest on disk (a
  database with migrations pending legitimately lacks the indexes they add),
  and refuses rather than guess when the watermark matches no journal entry.
  NAMES only — an index present under the expected name with lost uniqueness
  or a lost partial predicate reads as present. Run it against production
  after a squash. `apps/api/test/unit/migration-index-parity.test.ts`
  pins the rest in CI: it replays the journal into a throwaway PGlite and fails
  if the latest snapshot declares an index no SQL in the journal creates, then
  drops these two to model the production population and re-runs 0041 against
  it — both must come back, and the partial one must come back partial.

  **The rule this leaves behind:** a `DROP INDEX` must verify the SURVIVING
  index against the live database before dropping anything. Neither the TS
  schema nor `0000_init.sql` is evidence that an index exists in production —
  migration 0039 dropped `idx_runs_package_id` on the grounds that
  `idx_runs_package_started` covers it, and that cover was itself absent from
  production at the time.

- **An absent `client_secret` registered a PUBLIC OAuth client nobody asked
  for, and put `client_secret=` on the wire** — `POST /api/integrations/{packageId}/auths/{authKey}/oauth-clients`
  declared `client_secret: z.string().default("")`, and the storage encoder
  read that emptiness back as "this is a public client". So an admin who
  selected `client_secret_basic` and forgot to paste the secret got `201` and a
  registered public client, and the failure arrived much later, from the
  provider: the token request went out carrying `client_secret=` — the
  parameter PRESENT but empty, which is not the same thing as absent — and
  Dropbox answers that with `invalid_client`. This was a real customer
  incident, and every layer of it was an inference nobody had written down.
  A public client is now DECLARED, never inferred — sending
  `token_endpoint_auth_method` as `"none"` says the app has no secret at the
  provider, which is a statement the platform cannot make on the admin's
  behalf. Both directions of the pair are guarded — `"none"` with a secret is
  refused (the caller resolved a credential and then said it would not be
  used), and a secret-based method, or no method at all (which means "the
  manifest's method applies"), without a secret is refused too. The same rule
  now governs the env-sourced half of the
  surface: a `SYSTEM_INTEGRATIONS` client is declarable in exactly the same
  terms, and refusing there is a boot crash rather than a `400`.

  **Breaking for anything that registers a public client the old way.** A
  request that omitted `client_secret`, or sent `""`, and relied on the
  platform inferring a public client now gets `400` instead of `201`; add
  `"token_endpoint_auth_method": "none"` and drop the secret. On the update
  route the rules differ deliberately, because absence there means PRESERVE:
  omitting `client_secret` still leaves the stored secret untouched (the rotate
  form submits an empty input whenever only the redirect URI changed, so the
  two must stay distinguishable), while an EXPLICIT empty string clears the
  stored ciphertext and is accepted only together with
  `token_endpoint_auth_method: "none"`.

- **A refresh that answered `200` with no `access_token` was recorded as a
  success — and disarmed every later check** — `performRefreshTokenExchange`
  substituted the caller's CURRENT access token when the response body carried
  none (`access_token: raw.access_token ?? opts.accessTokenFallback`). The
  refresh then "succeeded": it re-persisted the very token it existed to
  replace, cleared `needsReconnection`, and reset the failure streak. Worse,
  such a body carries no `expires_in` either, so the row lost its `expiresAt`
  — after which neither the proactive refresh lead window nor the streak
  escalation could ever fire again. A dead credential stayed marked healthy,
  indefinitely, and the only symptom was the agent's own upstream `401`s.
  Producers of that body are real: IdPs that answer `200 {"error":"invalid_grant"}`,
  captive-portal JSON, a bare `{}`. The fallback is gone; such a response now
  fails and increments the streak like any other refresh failure.

  **New failure class for operators**: connections against a provider with that
  behaviour will start reporting refresh failures and flip to
  `needsReconnection` where they previously reported nothing. They were already
  broken — this is the first release in which that is visible. The RFC 6749 §6
  case is untouched and deliberately so: an omitted `refresh_token` still means
  "keep the one you have", which non-rotating providers (Google, Slack, GitHub)
  depend on.

- **A run whose pinned version was deleted mid-flight silently executed the
  mutable draft** — `getRunEffectiveAgent` fell back to the live draft when the
  `package_versions` snapshot named by `runs.version_ref` was gone, with a
  `logger.warn` as the only trace. That fallback decided two things it had no
  business deciding: the run token's authorization set (what the sidecar may
  reach) and the run's output contract (what counts as success), both
  re-derived from a definition the run never agreed to. The internal run-token
  guards now answer `409 run_definition_gone` and name the deleted version and
  the remedy — re-publish it, or start a new run against the current
  definition — and finalize fails a run that would otherwise have landed on
  `success` against a contract nobody could read. A run that already terminated
  non-success keeps its own, more specific cause.

  Deleting the AGENT mid-run is a different state and stays benign: `runs.package_id`
  is `ON DELETE SET NULL` precisely so the run row survives for observability
  and billing, so such a run still finalizes on whatever status the runner
  declared, with output validation skipped because there is no contract left to
  validate against. The internal guards report it as `409 run_agent_deleted`,
  with a remedy that does not pretend re-publishing a version would help. The
  two states are distinct values in the result type so they cannot be collapsed
  by accident — collapsing them would mark every in-flight run of a deleted
  agent `failed`, a fabricated verdict about work that may have completed fine.

- **Every connect-run failure collapsed into one opaque `500`** — the hosted
  connect form returned `internal_error` whether the login tool had rejected
  the user's own password, the deployment could not run a connect-run at all,
  or the login simply took too long. Nothing in that response told the user
  whether to retype something, wait, or call an administrator. Failures are now
  typed by audience: a rejection the LOGIN TOOL itself reported ("wrong
  password", "MFA required", "captcha") comes back as `400` carrying the tool's
  own diagnostic, clipped so a runaway upstream body cannot be pasted wholesale
  into an API response; a backend that cannot host a sidecar-only workload
  comes back as `503 connect_unavailable`; a login that outlives the timeout
  comes back as `504 timeout`. Everything else on that channel stays an opaque
  `500` on purpose — `POST /api/integrations/connect/submit` is reachable by
  someone who is not a member of the organization, and sidecar-internal
  messages can carry host paths, namespaces and env-var names. For the same
  reason the `503` says "contact your administrator" rather than naming
  `RUN_ADAPTER`; the operator-facing remedy is logged at the throw site
  instead, where the operator is the one reading.

- **`GET /internal/integration-credentials` answered `200` with an empty
  payload for three states where a credential was expected** — the sidecar
  reads an empty payload as "this integration declares no `delivery.http`
  auths, skip the MITM listener entirely" and boots the run anyway. So a
  connection that had been deleted or unshared since kickoff, an `auth_key` the
  run's pinned manifest version no longer declares, or credentials that no
  longer decrypt all produced a run that started with zero credentials and an
  agent reporting a phantom upstream outage against a fleet of uncredentialed
  `401`s. An empty payload now means one thing only: the integration declares
  no auth. The three broken states fail instead — `404` when there is no
  connection to resolve (nothing exists to flag, so deliberately not a `410`),
  `409 integration_auth_undeclared` when the frozen manifest version does not
  declare the connection's auth (the credential is intact and may be valid
  under another version, so it is deliberately NOT flagged `needsReconnection`
  — a `410` there would destroy a working connection over a manifest edit), and
  `410` when the credential is genuinely dead. A `410` from either endpoint now
  also stamps the run's `metadata.degraded_integrations[]`, so the finished run
  shows a reconnect banner instead of the gap living only in the agent's
  transcript.

## Released before v1.0.0-beta.52

The changes below shipped in `v1.0.0-beta.51` or an earlier release. Most were
already recorded here at that tag, accumulated under a single `[Unreleased]`
heading across several releases; a few were reconstructed from the code
afterwards because they had shipped with no entry at all. Either way this file
cannot attribute them to individual versions;
`git log v1.0.0-beta.N-1..v1.0.0-beta.N -- CHANGELOG.md` is the authority for
any given release.

### Security

- **The agent bundle export now requires each dependency type's read scope** —
  `GET /api/agents/{scope}/{name}/bundle` gated on `agents:read` alone. That
  covers the root agent, whose files the export narrows to `manifest.json` +
  `prompt.md`, but a dependency goes into the archive as its ENTIRE stored file
  map: a bundle carrying a skill hands out exactly the bytes
  `GET /api/packages/skills/{id}/files[/content]` serves, which #1123/#1124
  settled need `skills:read`. This route was the last looser door to the same
  content — a credential `403`'d on the file explorer was served the identical
  bytes here. The guard now runs against the ASSEMBLED bundle rather than the
  root manifest, so transitive dependencies are covered by construction and an
  unrecognised type fails closed. It gates on SCOPE, not visibility:
  dependency resolution stays org-scoped, so a bundle can still reach a skill
  that is not installed in the calling application, exactly like the run it
  mirrors.

  **Behaviour change for scoped credentials.** A credential holding
  `agents:read` but NOT `skills:read` now gets `403` where it used to get
  `200`, on both `?source=draft` and the published export, whenever the agent
  declares a skill dependency. In practice that is a scoped API key or OIDC
  token — every org role (owner, admin, member, viewer) carries both scopes, so
  no dashboard user is affected. An agent with no skill dependency is still
  exported to an `agents:read`-only key. Audit the scopes of any key that
  exports bundles from CI before upgrading.

- **Package file responses are never served from a fresh browser cache** —
  `Cache-Control: private, max-age=300` on the file explorer routes let a
  browser serve authenticated, tenant-scoped, RBAC-gated artifact bytes for
  five minutes with zero server contact. A revoked `<type>:read`, a member
  removed from the org, or a package uninstalled from the application all left
  the cached `200` being handed out until it expired, and `Vary` cannot rescue
  that — revocation changes no request header. Every response on both routes is
  now `private, no-cache`, which was already the behaviour for drafts,
  dist-tags, semver ranges and yanked versions. `no-cache` still permits the
  304 round-trip; it only forbids serving without one, and forcing that
  round-trip re-runs `hasPackageAccess` and the read-permission guard on every
  hit. **The trade**: a repeat view of the same file now pays a conditional
  request instead of reading the local cache. That revalidation answers a
  version's 304 from one DB read, with no storage GET and no unzip.

- **Package `GET` routes now enforce a read permission (#1123)** — every
  `GET` under `/api/packages` was gated on `hasPackageAccess` alone, which
  answers "is this package installed in this application, or a system
  package?" and nothing about what the caller may do. An API key scoped
  **without** `skills:read` could read a skill's manifest and its full
  `SKILL.md` (the detail route serves the authored `content`), and pull the
  published ZIP through `/{scope}/{name}/{version}/download`. Every `GET`
  on the router now requires the matching `agents:read` / `skills:read` /
  `integrations:read` / `mcp-servers:read`, and `/{version}/download`
  additionally goes through `hasPackageAccess` like the rest of the surface —
  it previously served artifact bytes for packages not installed in the
  calling application.

  **The read-permission change is breaking for API keys.** No org role loses
  access through the new RBAC guard (every role, down to `viewer`, holds all
  four read scopes), but a key minted without the matching `*:read` scope now
  gets `403` where it used to get `200`. Separately, the download visibility
  fix affects every caller: a package not installed in the calling application
  now returns `404`, including for org-role sessions. Audit issued key scopes
  before upgrading.

### Added

- **Opt-in observability module (#847)** — OpenTelemetry moves out of core
  behind the `@appstrate/core/telemetry` façade into a workspace module
  `@appstrate/module-observability`. Core ships zero OTel footprint; add the
  module to `MODULES` and set `OTEL_ENABLED` to activate tracing/metrics.

### Changed

- **The schedule worker runs schedules in parallel** — `concurrency: 1` with a
  `max: 5/min` limiter made every schedule in every organization queue behind
  one worker, so a single long run stalled everyone else's due schedules and the
  five-per-minute cap was reached by five tenants firing on the hour. It is now
  `{ concurrency: 10, limiter: { max: 30, duration: 60_000 } }`
  (`apps/api/src/services/scheduler.ts`), where the limiter is a global abuse
  backstop rather than a serialization mechanism. Recorded here after the fact:
  this shipped with no changelog entry, and `git log` places it before
  `v1.0.0-beta.49`.

- **`@appstrate/core` released as 6.2.0** — 6.1.0 was already published to npm,
  so the four export subpaths added since (`./package-files` and
  `./mcp-server-meta` from #1118, `./model-generation` from #1099, `./url` from
  #1122) could not be resolved by out-of-tree consumers installing from npm,
  even though the code ships in the tarball. Additive only, so a minor;
  `CORE_VERSION` moves with it. **Maintainers**: bump `cloud` and
  `connect-helper` to `^6.2.0` right after the `core@6.2.0` tag is pushed —
  leaving them at 6.1.0 makes the next core release compute a delta of 2 and
  hard-fail the lockstep gate.

- **Inline `run_and_wait` manifests are concise without becoming limited** —
  callers may omit AFPS boilerplate and provide only a task-specific
  `display_name`; the shared client derives the canonical name and fills
  runtime/output defaults before the existing full validation boundary. Any
  supplied field remains an exact override, including `runtime_tools: []` and
  complete deterministic schemas. The chat prompt prefers `run_and_wait` for
  launch-and-wait flows while keeping the fire-and-forget `runInline` and
  `runAgent` operations fully discoverable and invokable.

### Removed

- **`source_code` from the package create/update contract** — the
  `sourceFileName` plumbing behind it has been unreachable since the `tool`
  package type was dropped: no route config declared it, so `source_code` was
  never on the wire and sending one in a request body did nothing. The
  published OpenAPI spec stops advertising a field that never existed at
  runtime, which `detect:breaking` reports as 27 response-field removals.

  **Sending one is now a `400`, not a silent strip.** This entry originally
  said the body was still accepted and the key stripped by non-strict Zod, and
  that no runtime behaviour changed; both stopped being true when the three
  package JSON body schemas were made `.strict()`. A retired name must fail
  loudly (`docs/NO_TRANSITIONAL_CODE.md` §1). See **BREAKING: the package JSON
  bodies are `.strict()`** under _Unreleased_ → _Changed_ for the refusal and
  what else it refuses.

### Fixed

- **Saving an integration destroyed its `INTEGRATION.md`** — `draft_content` is
  overloaded for integrations: the importer stores the bundle's
  `INTEGRATION.md` when it ships one and the manifest text when it does not,
  with nothing on the row saying which. The package editor authors a manifest
  and has no documentation field, so it always wrote the manifest form —
  opening a documented integration and pressing Save, with no edit, replaced
  its documentation with its own manifest JSON. The integration then stopped
  contributing its agent-facing docs to every agent's platform prompt, and the
  file explorer served that manifest under the name `INTEGRATION.md`, the entry
  it pre-selects. Version restore and package fork produced the same corruption
  by other routes. All four write paths now agree on which entry the column
  mirrors, and the explorer declines to show a manifest copy over a real
  stored file.

  **Operators: existing rows are not repaired automatically.** The file
  explorer is fixed at read time — the real `INTEGRATION.md` is still intact in
  object storage and is served again immediately. The platform prompt is not:
  an integration whose column was already clobbered keeps contributing no
  documentation to agent runs until its row is repaired. Re-importing the
  integration's AFPS archive, or restoring a published version that ships the
  doc, rewrites the column correctly. No backfill migration ships with this
  release.

- **`POST /api/packages/import-bundle` skipped agent integration validation
  entirely** — bytes `POST /api/packages/import` refused imported cleanly
  through it and froze a broken selection into an immutable version. The same
  checks now run there as a pure-read preflight before the first write: one
  invalid agent aborts the whole bundle, and each field error names the
  offending `@scope/name@version`.

- **The publish-time integration check read the integration author's draft
  manifest, not the version the agent pinned** — an agent pinned to `^1.0.0`
  was refused at publish the moment that integration's author dropped
  `default_tools` from their _draft_, even though the run would have resolved v1
  and worked. The check now judges the manifest at the version the pin resolves
  to. A pin that resolves to nothing is left unjudged rather than rejected — that
  run already fails upstream with `dependency_unresolved` (422).

- **The publish-time check read a local integration's mcp-server catalog from
  that package's draft** — a `source.kind: "local"` integration takes its tool
  catalog from a separate `mcp-server` package, and the spawn resolver reads it
  at the version `source.server.version` resolves to. The validator called
  `fetchMcpServerManifest`, which reads `packages.draft_manifest`. Both
  directions were wrong: a tool the mcp-server author had only in their draft
  passed publish and then registered nothing at boot, and a tool present only in
  the published version was refused. Freeze points now call
  `resolveMcpServerForSpawn` — the resolver the spawn path itself uses.

- **An integration entry that was both empty and mis-scoped reported one error
  at a time** — `{ tools: [], scopes: ["bogus"] }` returned `no_tools_selected`
  alone, hiding `scope_not_in_catalog` until the next republish. Both are
  reported in one pass.

- **A model provider credential could become impossible to delete** —
  `GET /api/models` dropped every model whose credential could no longer serve
  inference (a revoked OAuth refresh token, or a stored secret that no longer
  decrypts). Since `org_models.credential_id` is `ON DELETE RESTRICT`, that
  produced a deadlock seen in production: the model was invisible in the UI, so
  it could not be detached, so its credential answered 409 `credential_in_use`
  forever. Such a model is now LISTED with a new `needs_reconnection` field on
  `OrgModel`, marked in the models table and in every picker, and still
  deletable — detaching it is what frees the credential. The write and runtime
  paths stay fail-closed: it cannot be selected in a picker, cannot become the
  organization default (409 `model_needs_reconnection`), is refused by the chat
  model resolver, and still resolves to null for inference. The `metadata_only`
  query parameter on `GET /api/models` is removed: a row must be decrypted to
  know its liveness, so the parameter no longer skipped any work.

- **A raw credential starting with a scheme name was silently corrupted before
  it reached the upstream (#988)** — `normalizeAuthScheme` ran on the RESOLVED
  `Authorization` value, after credential injection, so its
  `/^(Bearer|Basic|Token)(?=[^\s])/i` matched any secret whose first bytes spell
  a scheme name and injected a space mid-token: `basically_a_key_123` went out
  as `basic ally_a_key_123`, `tokenlive_sk_123` as `token live_sk_123`. The
  upstream answered 401 and nothing logged the rewrite, so a platform-side
  mutation looked like the user's credential being invalid. Two live paths could
  put a bare secret there: an integration declaring `credential_header_name:
"Authorization"` with no prefix, and a model writing `Authorization:
"{{api_key}}"` through the free-form `api_call` headers surface. The repair
  now runs on the caller TEMPLATE before substitution, anchored on `{{`
  (`Bearer{{access_token}}` → `Bearer {{access_token}}`), which covers the
  authoring defect it exists for with no false positives — a template is never a
  secret. The post-injection pass is gone from both entrypoints; it could never
  have repaired the declarative path anyway, since
  `buildInjectedCredentialHeader` builds `${prefix} ${token}` itself and so
  always had its space. There, the pass could only ever corrupt.

- **63 system packages shipped fixes production never served (#928)** —
  production logged 63 `level:50` "System package content changed without a
  version bump" errors at every boot since beta.39. The guard is correct — it
  refuses to overwrite a published, immutable version — and the consequence was
  that source changes to those packages were inert in production, including
  #907 (clickup/gmail/github MCP tool-policy sync) and #927
  (`clickup_download_task_attachment`): both shipped, neither ever live. Which
  packages drifted was measured, not inferred: `zipArtifact` is deterministic
  (sorted keys, fixed mtime), so each committed archive must still equal its
  bytes at the commit that minted its version. Byte-comparing all 66 gives 63
  drifted and 3 clean, and the 3 clean ones are exactly the 3 production does
  not report. Each of the 63 gets a patch bump, so `syncCanonical` (highest
  semver) makes the corrected content canonical on the next boot. Nothing is
  destroyed: the immutable `1.0.0` rows stay for anything pinned to them, and
  the sync prunes no versions. **Note for operators**: an install that pinned an
  explicit `version_id` keeps resolving the old row until re-pinned; installs
  that never pinned (`version_id` NULL, the default) pick up the new version
  automatically.

- **The test harness ran two post-incident guards as no-ops (#989)** — the
  harness called `mod.createRouter?.()` straight off each discovered module, so
  `init(ctx)` never ran and modules with a no-context fallback served every test
  request against a degraded baseline. For chat that meant the #968/#971
  admission gate answering `null` (fail-open) and the #965 document teardown
  resolving to a no-op, so any test that believed it exercised either guard
  exercised nothing and would have stayed green if the guard were deleted.
  Production was never affected — `_modules.set(...)` runs only after
  `await mod.init(ctx)` returns, and `registerModuleRoutes` iterates `_modules`
  exclusively. The preload now runs the same topo-sorted init pipeline as
  production, and with the harness at parity the chat fallback has no remaining
  consumer: `buildChatPlatformDeps(ctx)` takes a required context and
  `createRouter()` throws instead of serving a baseline that looks like it
  works.

- **`POST /api/packages/mcp-servers` published manifests no schema had ever
  accepted (#987)** — mcp-server is the only package type whose create reaches
  the `parsePackageUpload` branch, and that branch skipped validation two ways:
  a `manifest.json` missing or malformed inside the uploaded archive was
  swallowed into `undefined` by a non-throwing parser, and `manifest` was
  optional in the JSON body. Either way `createOrgItem` synthesized a
  `{version, name, $schema, type}` stub and `createVersionSafe` snapshotted it
  into `package_versions.manifest` — a published, immutable row failing
  `mcpServerManifestSchema` on `manifest_version` and `server`. The same
  corruption was reachable with a perfectly valid manifest of the WRONG type:
  `validateManifest` dispatches on the manifest's own root `type`, so a `skill`
  manifest posted to the mcp-server route validated happily and `createOrgItem`
  then rewrote `type` to the route's type AFTER validation. Manifest validation
  on create is now unconditional, and one direction-aware gate
  (`validateManifestForRoute`) rejects a route/manifest type mismatch with a
  `manifest.type` field error on create and on `PUT` supplying a manifest — the
  stored direction (`PUT` carry-forward, publishing an existing draft) keeps
  tolerating drift, because #983 settled that already-persisted artifacts are
  tolerated on read and a gate there would make a legacy drifted draft
  permanently un-publishable. The `type` stamping left `createOrgItem` for a
  pure `buildStoredManifest` that throws on divergence; `forkPackage` — the one
  caller whose sources can legitimately disagree, reading an immutable
  published snapshot — keeps the repair, now explicit and logged.
  **Behavior change for integrators**: an archive without a valid
  `manifest.json`, or a JSON body without `manifest`, is now a `400` instead of
  a silently stubbed package, and the JSON body's `version` field is gone (it
  was only ever read by the fallback that fired when `manifest` was absent).

- **Two contract holes: forks minted un-normalised manifests, stale modules
  booted silently (#974, #973)** — a fork is a READ that MINTS: it copies an
  already-published (immutable, therefore unrepairable) manifest into a brand
  new draft row, draft files, version row and ZIP. It copied verbatim, so a
  `runtime_tools` id the platform has since retired was regraved into an
  artifact minted today. The manifest is now normalised ONCE, before the draft
  row is written, so the four sinks can never disagree; the drop is structural
  (no Zod re-parse), so a source with nothing to drop keeps its key order and
  materialises no defaults, leaving publish dedup (#896) untouched. A source
  invalid for any OTHER reason is logged, never rejected: manifests today's
  validator refuses do sit in the catalog — the provider→integration migration
  (#481) left `type: "provider"` rows behind (the write direction that could
  still mint new ones is closed in #987) — and a gate would make them
  permanently un-forkable.

  The module→platform half of the contract is invisible to `tsc` for an
  out-of-tree module, and it fails silently: core 6.0.0 made
  `checkUsageAllowed`'s `subscription` flag required, and a 5.x caller omitting
  it reports a subscription turn as platform-funded. The loader now reads the
  `@appstrate/core` range from a module's own `package.json` and checks it
  against the platform's `CORE_VERSION` at boot. **Operator-facing**: the new `MODULE_CONTRACT_ENFORCE`
  var defaults to `warn` (log the mismatch, boot anyway) — only because this
  build ships core 6.0.0 while npm still serves 5.0.0, so no out-of-tree module
  can declare `^6.0.0` yet. The intended end state is `fail`; set
  `MODULE_CONTRACT_ENFORCE=fail` once every module you load has been
  republished against the published major.

- **Self-host: hosted connect portal broken out of the box (#905)** — no
  distribution path ever provisioned `CONNECT_SESSION_SECRET`: the installer
  didn't generate it and no compose template forwarded it, so the integration
  "Connect" button 503'd on every `appstrate install` deployment (dev, which
  reads `.env.example` directly, kept working). The installer now generates the
  secret on every tier, upgrades backfill it into existing `.env` files via the
  standard merge, all five compose templates forward it with a `:?` loud-fail,
  and a lockstep guard test (`install-secret-lockstep.test.ts`) fails the build
  if a generated secret is ever missing from a template again (both drift
  directions). **BREAKING for hand-managed deployments**: the env schema now
  requires `CONNECT_SESSION_SECRET` (boot fails without it — the hosted portal
  is the primary connect surface, not an optional feature). CLI-managed
  installs are migrated automatically on upgrade; operators who manage `.env`
  by hand must add `CONNECT_SESSION_SECRET=$(openssl rand -hex 32)` before
  deploying this version. The now-unreachable 503 response is removed from the
  `initiateIntegrationConnect` OpenAPI contract.

- **`api_upload` never exposed on `@appstrate/google-drive` (#881)** — the
  integration tool catalog listed only `api_call`, so the agent editor's tool
  picker never offered `api_upload` and importing an agent that selected it
  failed with `unknown_tool`, even though the sidecar advertises the tool at
  runtime for every auth declaring `upload_protocols`. The catalog now surfaces
  the companion, and the spawn resolver grants the `api_call`/`api_upload` pair
  from either name (upload chunks are dispatched through the sibling api_call
  tool, so a half-selection is never valid). No manifest change was required —
  `upload_protocols` was already in its documented `_meta` location.

- **Multi-auth `api_call` tools collided on one name (#881)** — an integration
  opting several auths into `_meta["dev.appstrate/api"]` exposes one tool per
  auth (`api_call__{authToken}`), but the sidecar collapsed every def onto the
  bare `api_call` name. The two registrations collided and `McpHost` silently
  disambiguated the second to `{ns}__api_call_2` — a name no catalog advertises
  and no agent can select. Trusted defs now keep the auth suffix through
  `McpHost`, and every auth of a serverless integration shares its allocated
  namespace. The agent-side upload extension pairs an `api_upload` tool with
  its `api_call` sibling by marker key scoped to that namespace, instead of a
  globally ambiguous key or a tool-name rewrite. Privileged api capability
  markers are stripped from non-trusted MCP descriptors so a third-party server
  cannot impersonate the sibling and receive upload chunks. Long AFPS auth keys
  now use one shared bounded token across the platform and portable runtime;
  persisted raw long-key selections/defaults/hidden names remain accepted and
  are canonicalised at the boundary. Declared synthetic names also take
  canonical precedence over same-named native MCP tools, avoiding `_2`
  runtime-only names that the catalog cannot select.

- **`hidden_tools` bypassed synthetic API tools (#881)** — the in-process
  `api_call`/`api_upload` registration now applies the same runtime
  `hidden_tools` filter as local and remote MCP integrations. Hiding
  `api_upload` therefore removes it from both the platform catalog and the
  final agent-facing MCP surface; hiding `api_call` also removes its dependent
  upload companion so no orphan capability is advertised.

- **Digit-leading integration scopes aborted the run (#881)** — a package
  published under a scope starting with a digit (`@1password/connect` is a
  valid AFPS id) produced a `1password_connect__api_call` name that the MCP
  tool-name pattern rejected, so the trusted registration path failed the
  integration and killed the run. The namespace half of the pattern now
  matches the slug alphabet (digit-leading allowed); the tool half is
  unchanged.

- **Phantom "selected tool unavailable" warning (#881)** — the sidecar's
  no-silent-degradation guard compared the agent's full tool allowlist against
  the count of the integration's own MCP tools that survived registration. The
  synthetic `api_call`/`api_upload` tools are served by a separate in-process
  server and were never counted, so any agent selecting them alongside a native
  tool got a spurious warn breadcrumb. They are now discounted from the
  requested set.

- **Transparent egress for `delivery.env` integrations (#850, #779)** — the
  sidecar no longer drops egress for integrations that inject credentials via
  `delivery.env`; the per-run proxy path is applied transparently.
- **OIDC cross-context PKCE resume (#852)** — the end-user OAuth flow survives
  a cross-context resume (invite-signup state mismatch) instead of failing the
  PKCE exchange.
- **`PUT /api/models/:id` enforces the model-alias invariants (#875)** — the
  update route now runs the same alias checks as create on the effective
  post-update state (explicit label, body-`model` protocol, no
  oauth-subscription credential), closing a bypass where a row could be
  flipped to `aliased` — or re-pointed to an oauth credential — into a state
  creation rejects. The subscription chat resolver also fail-closes on a
  legacy aliased oauth row instead of executing its hidden binding.
- **`maxTokens < contextWindow` enforced on the effective model state (#875)**
  — `POST`/`PUT /api/models` used to check the token-budget invariant only
  when both fields rode in the same payload; a lone `maxTokens` override could
  exceed the catalog (or stored) `contextWindow`, or a `modelId`/credential
  change could swap the catalog defaults under a kept override. Both routes
  now validate the effective pairing (payload → stored override → live
  catalog) before writing.

### Security

- **The agent runtime image ships only the bundled entrypoint, not the platform
  sources** — the image copied its own build inputs into the runtime stage
  (every `@appstrate/*` workspace `src/` tree, `runtime-pi/mcp/`, the
  `runtime-pi/*.ts` bootstrap files), all of which `bun build` had already
  inlined into `dist/entrypoint.js`, the ENTRYPOINT. They were dead weight that
  happened to be readable, and a confused agent read them and acted on what it
  found. No secret was exposed and the zero-knowledge boundary held. **This is
  not a confidentiality boundary** — the public `SECURITY.md` documents the same
  design in more detail. What changes is what the sandbox can read _without
  egress_. The bundle is deliberately NOT minified: `--minify-whitespace`
  was tried and reverted, because collapsing 1023 lines to 2 destroys the line
  and column of every production stack trace, and all it bought was hiding the
  per-module `// packages/core/src/…` banners. Concealment is not what this
  change is for.

- **Full-codebase security review remediation (#855, #863)** — 9 P0 + 15 P1 +
  12 systemic findings closed (SSRF `guarded-fetch` + bounded unzip hardening
  in `@appstrate/afps-shared`, among others), followed by a DRY/KISS/YAGNI
  audit-follow-up pass.

### CLI

- **Runner download progress + `runner uninstall` (#845)** — the CLI streams
  the daemon binary download with progress and adds a `runner uninstall`
  command.

### Documentation

- **Firecracker execution backend (#844)** — surfaced across the user-facing
  docs.

### Changed

- **A declared integration that exposes no callable tool now fails, instead of
  degrading silently** — BREAKING for agents in that state. Declaring
  `dependencies.integrations["@scope/x"]` while selecting no tool used to boot
  the run with nothing callable from it, announced only by a `warn` in the
  platform run log that never reached the model's context — leaving the agent to
  improvise unauthenticated HTTP from bash. The state is now refused in two
  places, with two different shapes.

  **Publishing and importing** — `POST /api/packages/agents/{scope}/{name}/versions`,
  `POST /api/packages/import`, `POST /api/packages/import-bundle` — answer
  `400 validation_failed` naming `integrations_configuration.<id>.tools`. That
  is the one moment the artifact is still editable, since a published version
  is immutable.

  **Creating** — `POST /api/packages/agents` — still answers `201`. The empty
  state is legal as a draft and the editor's flow passes through it; what
  changed is that the route no longer takes its usual initial version snapshot
  from a manifest publishing would refuse (a skip that `createVersionSafe` has
  always performed for a missing or invalid `version`). The draft is created,
  the author ticks a tool, and the first version is cut on publish.

  **At run boot** it aborts the run as a backstop. Draft `PUT`s are not gated
  at all.

  A **self-contained** bundle is judged too. Its integrations are not in the
  registry yet, so a DB-only validator hit "not installed → skip silently" and
  waved the agent into an immutable version; the catalog is now
  `incoming ∪ already-installed`, and the agent's `dependencies.integrations`
  spec is resolved against the catalog that will exist after import — including
  forward-only version creation, yanks, dist-tags and `latest` movement. Keying
  by package id alone, or preferring any carried match over a newer installed
  one, would judge a manifest the runtime will never use. The same lookup covers
  the mcp-servers a local integration references; system packages remain
  canonical even when a bundle carries a same-named manifest.

  The gate also tests CALLABILITY, not selection length. `default_tools: ["x"]`
  where `x` sits in `hidden_tools`, or is absent from the resolved mcp-server, is
  a non-empty selection that registers nothing; the effective selection is
  intersected with the same `resolveIntegrationToolCatalog` result the subset
  check uses. When the surface is genuinely unknown at publish time — a remote
  integration that enumerates nothing — the intersection is skipped rather than
  guessed.

  The runtime backstop stays necessary regardless: versions published before
  this gate existed are still runnable, and a draft can be run straight from
  the editor without ever being published.

  Blast radius: an absent `tools` key still inherits the integration's
  `default_tools`, which 59 of the 65 system integrations declare — for those,
  only an explicit `[]` is affected. The six that declare **no** `default_tools`
  are the exception, and they are widely used, so an absent `tools` key is
  enough to trip the gate there: `@appstrate/gmail-mcp`,
  `@appstrate/github-mcp`, `@appstrate/notion-mcp`, `@appstrate/clickup-mcp`,
  `@appstrate/canva-mcp`, `@appstrate/github-git`. Every one of them ships a
  populated `tools_policy` (7–91 tools), so the gate is always satisfiable from
  the editor — there is no manifest it can refuse without offering a fix. An
  agent in this state was already non-functional against that integration; it
  now fails loudly instead of silently.

  **Before deploying**, run `bun scripts/audit-empty-integration-selections.ts`.
  It lists every affected artifact and distinguishes active targets from
  explicitly selectable drafts/history. The exit code is 1 only when a normal
  application default or an enabled schedule targets the broken artifact;
  selector-only findings remain warnings, so an in-progress draft or immutable
  historical version cannot permanently jam the rollout gate. It calls the
  runtime's own resolvers rather than approximating them in SQL — a SQL version
  shipped first and was wrong three ways: it read the integration's draft
  `default_tools` instead of resolving the agent's pin, it ignored mutable drafts
  even though an installed package makes every artifact selector-runnable (and
  the editor explicitly runs the draft), and it ignored `dependency_overrides`.
  The audit now calls the same callability validator as publish/import, including
  the resolved nested mcp-server catalog and `hidden_tools`.

  This also corrects a documented falsehood — `tools` absent and `tools: []`
  were described as equivalent in the docs, the `ManifestIntegrationEntry`
  TSDoc and the LLM-facing MCP tool instructions. They never were: absent
  inherits, `[]` overrides.

- **Single Pi execution engine (#875)** — agent runs AND oauth-subscription
  chat (Claude Pro/Max via `claude-code`, ChatGPT via `codex`) all execute on
  the one Pi engine (`@mariozechner/pi-coding-agent`); the per-provider
  "official binary" run path and the Claude Agent SDK chat engine are removed.
  Pi's SDK emits each provider's subscription request shape natively — the
  platform forges nothing; the sidecar's oauth `/llm` mode is a pure
  bearer-swap (model aliases are rejected for oauth-subscription providers).
  Codex becomes chat-usable. The `#849` Claude-engine structured-output fix is
  superseded (that engine no longer exists; structured output flows through
  the Pi `output` runtime tool).
- CI action bumps: `docker/setup-buildx-action` 4.1.0→4.2.0 (#857),
  `actions/cache/restore` 4.2.4→6.1.0 (#858),
  `github/codeql-action/upload-sarif` 4.36.2→4.36.3 (#859),
  `actions/github-script` 7.0.1→9.0.0 (#861).

<!-- prior unreleased entries -->

### Added

- **Proxy-upload mode for S3 storage (#829)** — with `S3_PUBLIC_ENDPOINT`
  unset, upload URLs are now signed against `APP_URL`
  (`PUT /api/uploads/_content`) and the platform streams the body to the
  bucket server-side, so S3/MinIO can stay fully private (no published S3
  port, no second public FQDN). The installer's Docker-aware default tier
  moves from Tier 3 (bundled MinIO) to Tier 2 (filesystem storage) — MinIO
  adds no capability on a single node once serving is app-domain. The proxy
  sink now also binds the token's **exact declared size** (a completed body
  shorter than declared is rejected and rolled back, parity with the signed
  `Content-Length` of direct presign) and re-checks the **token expiry while
  the body streams** (a slow-trickled body can no longer hold the socket
  past the token window).

  **⚠ Behavior change for existing S3 deployments with `S3_PUBLIC_ENDPOINT`
  unset**: presigned URLs no longer fall back to `S3_ENDPOINT` — uploads
  route through `APP_URL` instead. Bytes now transit the platform (and your
  reverse proxy: check its body-size limit, see
  `examples/self-hosting/README.md` → Production Considerations), and
  `APP_URL` must be the instance's real public URL. To keep the previous
  direct-presign behavior, set `S3_PUBLIC_ENDPOINT` to your public S3
  endpoint. The platform warns at boot when proxy mode is active in
  production with a loopback `APP_URL`.

- **Inline file inputs on `runAgent` (#630)** — file-typed input fields now
  also accept RFC 2397 `data:<mime>;name=<filename>;base64,<payload>` URIs
  (≤4 MiB decoded) alongside `upload://` references. The bytes are written to
  the run workspace as a document with the same magic-byte MIME validation as
  staged uploads, and the payload is stripped from the persisted run input
  (compact `data:<mime>;name=<doc>;base64,` marker). JSON-only clients (MCP
  `invoke_operation`) can run an agent with a small file in a single call —
  no `createUpload` + signed PUT round-trips.

- **Unified memory surface (Letta-style `pin` / `note`, #273, ADR-011/012/013)** —
  `runs.state` + `package_memories` merged into a single `package_persistence`
  table with first-class `(actor_type, actor_id)` scope (`member` / `end_user`
  / `shared`). Two orthogonal attributes `(key, pinned)` collapse the previous
  `kind` enum into 3 quadrants (archive / pinned memo / pinned named slot).
  - System tools `@appstrate/note@1.0.0` (append archive) and
    `@appstrate/pin@1.0.0` (upsert named slot — `key="checkpoint"` is just
    one slot among `persona`, `goals`, `user_preferences`, …) replace the
    retired `@appstrate/add-memory` and `@appstrate/set-checkpoint`.
  - Always-on MCP tool `recall_memory` registered on the sidecar alongside
    `provider_call` / `run_history` / `llm_complete`.
  - REST API: `GET /api/agents/{scope}/{name}/persistence?kind=pinned|memory`
    plus targeted `DELETE` variants. Legacy `/memories` routes and the
    `memories:read|delete` permission are removed.
  - `RunResult.pinned: Record<string, PinnedSlot>` is the single wire-format
    surface; the temporary `RunResult.checkpoint` / `checkpointScope`
    top-level mirrors were dropped in #288.
  - Frontend: a single Memory tab on agent + run detail with two collapsibles
    (Pinned / Archive) and a scope filter (`All` / `Shared` / `Mine`).
- **AFPS Runtime extracted as `@appstrate/afps-runtime` (#227)** — portable,
  open-source bundle runner shipped as a workspace package (64 TS files):
  bundle loading + validation + SRI integrity, Ed25519 detached signing
  with trust-chain verification, conformance suite (L1–L4), event sinks
  (Console / File / HTTP / Composite) with Standard Webhooks HMAC and
  CloudEvents, Mustache rendering, credential providers (env / file /
  appstrate-backed), and a portable `afps` CLI (`run`, `test`, `sign`,
  `verify`, `keygen`, `inspect`, `render`).
  - New multi-package `.afps-bundle` format (`docs/architecture/BUNDLE_FORMAT_SPEC.md`):
    bundles an agent + its skills/tools/providers in a single artefact with
    Merkle-root integrity (per-file `RECORD` SRI → per-package SRI →
    bundle-level SRI on the canonical map). Endpoints:
    `GET /api/agents/:scope/:name/bundle` (export with `X-Bundle-Integrity`,
    `application/zip`) and `POST /api/packages/import-bundle` (accepts both
    `.afps-bundle` multi-package and legacy single-package `.afps`).
  - `apps/api/src/services/adapters/` shrinks ~1676 → ~1080 LOC (−35%) by
    delegating prompt assembly, stream parsing, lifecycle, reducer, runtime
    env contract, and signature policy to `@appstrate/afps-runtime`.
  - `tool-output@2.0.0` (breaking) — schema injected into `parameters.data`
    for constrained decoding, `replace-on-emit` semantics replace the prior
    deep-merge, run-level mismatch fails the run instead of warning.
- **Unified runtime protocol — single ingestion surface (#227 Parts 7–14)** —
  every run (platform container, remote CLI, GitHub Action) now POSTs
  HMAC-signed CloudEvents to `POST /api/runs/:runId/events` and
  `/events/finalize`. `AppstrateEventSink` is the sole writer.
  - DB migration 0006 — new columns on `runs` (`run_origin`,
    `sink_secret_encrypted`, `sink_expires_at`, `sink_closed_at`,
    `last_event_sequence`, `context_snapshot`) plus the new
    `credential_proxy_usage` table.
  - `POST /api/runs/remote` mints sink credentials (one-time secret,
    AES-256-GCM, 32-byte base64url); `PATCH /api/runs/:runId/sink/extend`
    refreshes the TTL.
  - LLM cost ledger renamed `llm_proxy_usage` → `llm_usage` with `source`
    enum (`proxy` | `runner`) and partial unique indexes per source.
    `aggregateRunCost` → `computeRunCost`; `finalizeRun` is the sole writer
    of `runs.cost`.
- **Runtime-pi on official MCP SDK (#281)** — agent tooling is **MCP-only**.
  Three canonical first-party tools (`provider_call`, `run_history`,
  `llm_complete`) replace the legacy `appstrate_<slug>_call` family. New
  `@appstrate/mcp-transport` workspace package adapts the MCP SDK to the
  AFPS tool format (`createMcpServer`, `createInProcessPair`,
  `createMcpHttpClient`).
  - Sidecar mounts `/mcp` (Streamable HTTP, stateless) alongside `/health`
    and `ALL /llm/*` (kept for in-container Pi SDK chat completion
    streaming). Tool descriptor poisoning hardening (Unicode strip,
    schema-property recursion) per CyberArk / Invariant Labs advisories.
  - Zero-knowledge enforcement: after MCP bootstrap, `runtime-pi` deletes
    `process.env.SIDECAR_URL` so even the bash extension cannot discover
    the sidecar. The legacy `/proxy` and `/run-history` HTTP routes are
    fully retired — runners 1.x are not compatible with this branch.
  - `SIDECAR_MAX_REQUEST_BODY_BYTES` (default 10 MB) and
    `SIDECAR_MAX_MCP_ENVELOPE_BYTES` (default 16 MB) configurable; loud-fail
    at boot on invalid values; structured 413 errors carry
    `{ reason, scope, limit, actual, envVar, hint }`.
- **Authorized devices for CLI (#269)** — full lifecycle for `cli_refresh_tokens`.
  - Phase 1: head-of-family metadata (`device_name`, `user_agent`,
    `created_ip`, `last_used_ip`, `last_used_at`) — UA / device_name never
    re-captured at refresh (immutability of identity).
  - Phase 2: cookie-only user-facing endpoints `/api/auth/cli/sessions`,
    `/sessions/revoke`, `/sessions/revoke-all` (backing
    `appstrate logout --all`) plus a Devices preferences page.
  - Phase 3: org-scoped admin routes
    `GET/DELETE /api/orgs/:orgId/cli-sessions[/:familyId]` gated by the new
    module-owned RBAC resource `cli-sessions: read | delete` (owner +
    admin grants). Audit-log reasons distinguish `user_revoked`,
    `user_revoked_all`, `org_admin_revoked`.
- **Channel-aware CLI install + self-update (#270, closes #249)** —
  build-time `__APPSTRATE_INSTALL_SOURCE__` stamp lets the CLI dispatch
  upgrades correctly per channel.
  - `appstrate self-update [--release X] [-f|--force]` — curl channel does
    in-place upgrade with minisign + SHA-256, bun channel hints toward
    `bun update -g`.
  - `appstrate doctor [--json]` — detects every `appstrate` on `$PATH`,
    dedupes by realpath, displays the channel each was stamped with.
    Hidden subcommand `__install-source` exposes a stable JSON contract
    (`{ version, source, schema: 1 }`).
  - Bootstrap script + Commander `preAction` hook warn on dual install,
    persist ack at `~/.config/appstrate/dual-install-ack.json` keyed on
    sorted realpaths (re-arms when the set changes).
  - Channel matrix and recipes in `docs/cli/upgrades.md`.
- **Connect — OAuth/credentials hardening (#279)** — three findings closed.
  - Symmetric revocation handling: shared `parseTokenErrorResponse`
    between `handleOAuthCallback` and `forceRefresh`, RFC 6749 §5.2
    `invalid_grant` classification, typed `OAuthCallbackError`.
  - Scope validation: `parseTokenResponse` returns `scopeShortfall`
    (granted ⊊ requested) and `scopeCreep` (granted ⊋ requested) — short-
    fall flags `needsReconnection`, creep is logged without blocking.
  - Versioned encryption envelope: credentials now stored as
    `v1:<kid>:<base64(iv|authTag|ciphertext)>` with multi-key keyring
    (`CONNECTION_ENCRYPTION_KEY_ID` + `CONNECTION_ENCRYPTION_KEYS`). Legacy
    v0 raw-base64 envelope is fully retired.
- **OpenAPI coverage holes closed (#285, closes #284)** — `GET /api/library`
  added, all 5 verbs on `/api/credential-proxy/proxy` documented, and
  `verify-openapi` gains a static Code ⊆ Spec analyser that parses
  `apps/api/src/index.ts` to enforce ADR-004 ("OpenAPI = source of truth").
- **API surface polish (#280)** — `x-mutually-exclusive` extension on
  cursor-paginated endpoints, SSE `id:` field per HTML SSE spec for
  `Last-Event-ID` resume, additive `RunError` shape (`code`, `context`,
  `timestamp`) aligned with JSON-RPC 2.0 §5.1, 5 new
  `CanonicalRunEvent` variants (`run.started`, `run.succeeded`,
  `run.failed`, `run.timedout`, `run.cancelled`), credential-proxy
  response headers documented (`X-Stream-Request`, `X-Run-Id`,
  `X-Truncated`, `X-Truncated-Size`).
- **Self-hosting closed mode (#228)** — env-driven invitation-only deployments.
  - `AUTH_DISABLE_SIGNUP=true` blocks new account creation; pending
    invitations and platform admins still pass through (resolves the
    Infisical-style "invitation breaks when signup is disabled" pitfall).
  - `AUTH_DISABLE_ORG_CREATION=true` restricts `POST /api/orgs` to
    platform admins; org-less users see a "Waiting for invitation" page.
  - `AUTH_PLATFORM_ADMIN_EMAILS` declarative allowlist (no UI, no
    migration, IaC-friendly).
  - `AUTH_ALLOWED_SIGNUP_DOMAINS` email-domain allowlist with invitation
    override for external contractors.
  - `AUTH_BOOTSTRAP_OWNER_EMAIL` (+ `AUTH_BOOTSTRAP_ORG_NAME`) auto-creates
    the root organization on first signup of the configured email.
  - `bun apps/api/scripts/bootstrap-org.ts --owner=… --name=…` for explicit
    ops bootstrap with idempotent JSON output.
  - `appstrate install` integration: interactive prompt asks for the
    bootstrap admin email (Tier ≥ 1, fresh installs only); non-interactive
    via `APPSTRATE_BOOTSTRAP_OWNER_EMAIL=… curl|bash` for IaC. When set,
    the closed-mode trio is written into the generated `.env`.
  - Post-install action note: when bootstrap is configured, the installer
    prints the exact `<APP_URL>/register` link the operator must open.
  - `RegisterPage` reads `AUTH_BOOTSTRAP_OWNER_EMAIL` from `__APP_CONFIG__`
    and pre-fills + locks the email field, plus a banner explaining why,
    so the operator only has to pick a password (typo-proof bootstrap).
  - After signup, the bootstrap owner is routed through the rest of
    onboarding (`/onboarding/create` auto-skips since the org already
    exists, landing on the model-config step) so they can configure
    their first model, providers, and invite teammates.
  - The display-name field is also pre-filled (still editable) by
    deriving a sensible name from the locked email
    (`john.doe@acme.com` → "John Doe"), so the operator only has to
    type a password to complete signup.
  - Full guide in `examples/self-hosting/AUTH_MODES.md`.
- Health check for main application container in Docker Compose
- Named Docker networks with data tier isolation (`appstrate-data`, `appstrate-public`)
- Shared `tsconfig.base.json` with strict settings across all packages
- `test` and `lint` tasks in Turborepo pipeline
- Root `bun test` script
- Explicit `exports` field in `@appstrate/connect` and `@appstrate/shared-types`
- RFC 9457 `errors[]` array populated on every 400 validation response so a
  single round-trip lists every problem (manifest, config, input, providers)
  instead of surfacing them one at a time.
- `POST /api/runs/inline/validate` runs preflight in `accumulate` mode,
  returning the full list of validation errors in one response.

### Fixed

- **Presigned upload URLs rejected plain PUTs (#630)** — `createUpload`'s
  signed S3 URL embedded a placeholder `x-amz-checksum-crc32=AAAAAA==`
  (AWS SDK ≥3.729 default checksum behaviour signing the empty presign body),
  so S3 refused the upload unless the client reverse-engineered the real
  base64 CRC32 header. Presigning now opts out of request-checksum
  calculation: a plain PUT with the returned headers works. Integrity is
  unchanged — size and magic-byte MIME are still enforced at consume. The
  `createUpload` / `runAgent` OpenAPI descriptions now document the full
  upload→run recipe (and the stale `multipart/form-data` body on `runAgent`
  was removed — the endpoint is JSON-only).

### Changed — AFPS 2.0 conformance pass (2026-05-26)

- **System-package manifests** migrated to AFPS 2.0.2 canonical vocabulary: 6 manifests renamed `tools` → `tools_policy` per §7.8 (`integration-clickup-mcp`, `integration-github-mcp`, `integration-gmail-mcp@2.0.0`, plus three local-test fixtures); 6 manifests migrated from `{{credential.<field>}}` to Arazzo-canonical `{$credential.<field>}` placeholder grammar per §7.6/§7.7 (`integration-freshdesk`, `-teamwork`, `-twilio`, `-woocommerce`, `-wordpress`, `-zendesk`).
- **Integration credential wire** (`/internal/integration-credentials/*`) dual-emits AFPS 2.0 canonical snake_case (`auth_key`, `auth_type`, `authorized_uris`, `scopes_granted`, `delivery_plans`, `expires_at_epoch_ms`, `header_name`, `header_prefix`, `allow_server_override`) alongside deprecated camelCase aliases for one release window.
- **`IntegrationSpawnSpec`** carries a `sourceKind: "local" | "remote" | "api"` peer discriminant (replaces the synthetic `server.type: "http"` sentinel that collided with AFPS `mcpServerTypeEnum`).
- **OpenAPI** `AgentDetail.dependencies` gained the `mcp_servers` group; `library.packages` gained the `mcp-server` group.
- **Frontend**: `mtls` (AFPS 2.0.1 §7.2) handled by `FieldsConnectModal` via new `client_cert` / `client_key` fallback + multi-line textarea heuristic for PEM paste + new i18n labels (fr/en).
- **`required_identity_claims`** (§7.4) now enforced in both `oauth2-strategy` and `login-strategy`; missing required claims abort the connection before persistence.
- **OAuth discovery** (`packages/connect/src/oauth-discovery.ts`) now projects `code_challenge_methods_supported` and `userinfo_endpoint` from the discovery document; precedence is manifest > discovery > default `["S256"]` for PKCE methods.
- **New `mcp-server` runtime image** `appstrate-mcp-runner-uv` for AFPS 2.0.2 / MCPB 0.4 `server.type: "uv"`.
- **`INTEGRATION.md`** content surfaced to the agent at runtime via the platform-prompt's `### API Documentation` subsection (§3.5).
- **Bundle metadata** `BundleMetadata` dropped the `x-${string}` index signature (AFPS 2.0 §10.1 removes `x-*` in favor of `_meta` reverse-DNS namespacing).

### Documentation

- New ADR-015 (AFPS 2.0 sidecar MCP surface) supersedes ADR-003 + ADR-014; banner warnings on ADR-007 + ADR-013.
- New `docs/architecture/AFPS_2_0_INTEGRATIONS.md` covers `auths` multi-method, `mtls`, OAuth discovery, `identity_claims`, `scope_catalog`+`implies`, `delivery.{http,env,files}`, `source.kind`, `tools_policy`+`hidden_tools`, `_meta`, Arazzo `connect.login`, migration from 1.x.
- `README.md`, `AGENTS.md`, `CLAUDE.md`, `docs/guides/writing-an-integration-with-connect.md` rewritten / updated for AFPS 2.0 vocabulary.

### Changed

- Pinned Docker images to specific versions (postgres:16.8, redis:7.4, minio RELEASE.2025-03-12)
- Main Dockerfile now runs as non-root `bun` user in production
- ESLint `no-unused-vars` upgraded from `warn` to `error`
- All workspace packages extend shared `tsconfig.base.json`
- Enabled TypeScript type-checking on `runtime-pi` (previously disabled via `noCheck: true`)
- **BREAKING (API contract)**: `parseBody` helper — used by ~80 call sites
  across ~22 route files (core routes + `webhooks` and `oidc` modules) — now
  emits `code: "validation_failed"` instead of `code: "invalid_request"` on
  body-validation failures, and populates `errors[]` with every Zod issue
  instead of setting the top-level `param` field on the first one. Clients
  that branch on `code === "invalid_request"` or read `body.param` for
  body-validation errors must be updated to handle
  `code === "validation_failed"` and read the per-field `errors[]` array.
  Non-body validation errors (auth, app context, rate limits) continue to
  use their existing codes unchanged.
- **BREAKING (API contract)**: `validateAgentReadiness` now emits
  `code: "invalid_config"` for config-schema failures instead of the legacy
  `config_incomplete`, aligning with the inline-preflight stage that already
  used `invalid_config`. The field name and message are unchanged. Clients
  branching on `code === "config_incomplete"` must be updated.
- `validateAgentDependencies` parallelises provider checks via `Promise.all`
  across `isProviderEnabled`, `getProviderCredentialId`, and
  `getConnectionStatus`. The pre-existing check-type precedence (enabled →
  profile → credential → status → scope) is preserved; within each check
  type, the thrown error still follows `providers` iteration order. Happy-
  path latency is reduced.
- `ValidationFieldError` entries now carry an optional `title` (human-
  readable). Throwing wrappers (`validateAgentReadiness`,
  `validateAgentDependencies`, inline-preflight fail-fast) use it so the
  `Problem.title` field keeps its historical wording (e.g. "Empty Prompt")
  instead of surfacing the machine code.

### Removed

- **Sidecar pre-warming pool** — empirical measurement after #406 (parallel
  agent+sidecar boot with MCP retry) showed the agent's own Bun cold start
  fully masks warm-image sidecar boot, so pre-warming bought no user-visible
  latency. Cold-pull protection (20–45 s on first run after deploy) is now
  handled by `DockerOrchestrator.initialize()` calling `ensureImage()` for
  both images at API boot. Removed: `apps/api/src/services/sidecar-pool.ts`
  (~280 LoC), `POST /configure` endpoint, `CONFIG_SECRET` auth, standby
  network (`appstrate-sidecar-pool`), replenish loop, `preConfigured` flag,
  `SIDECAR_POOL_SIZE` env var, and host-port bindings on the sidecar
  container (agents reach the sidecar via the `sidecar` DNS alias on the
  run network — no host port needed). Sidecars are now spawned per-run with
  all runtime config injected via env vars at container start.
- **Pre-prod legacy purge (#288)** — five surgical removals exploiting the
  absence of production data on this branch (net −312 LOC, 36 files):
  - v0 credential-encryption envelope (raw-base64 fallback) — only the v1
    versioned envelope remains.
  - `RunResult.checkpoint` / `checkpointScope` top-level mirrors —
    `RunResult.pinned: Record<string, PinnedSlot>` is the single surface.
    The DB column `runs.checkpoint` is preserved for the per-run snapshot
    consumed by the `run_history` MCP tool.
  - CLI `LEGACY_PROJECT_NAME` install fallback (#167 pre-fix shim).
  - `legacyHashRedirects` prop and its 4 consumers.
  - `normalizeProviderInitialState` legacy draft repair.
- **Architectural redundancies collapsed (#290)** — net −90 LOC across
  10 files, zero behaviour change: `enrichOneSchedule()` removed (single
  Promise.all path via `enrichSchedules`), `proxyLlmCall()` returns
  `Response` directly (drop `ProxyCallResult` indirection), package
  config is sourced exclusively from `CONFIG_BY_TYPE` (drop standalone
  `SKILL_CONFIG` / `TOOL_CONFIG` / `AGENT_CONFIG` / `PROVIDER_CONFIG` and
  duplicate `TYPE_TO_CONFIG`).
- **Modernization audit cleanup (#291)** — 5 findings.
- Legacy run reducer + `LoadedBundle` mono-package surface (#247) —
  hot-path resolvers (`ToolResolver` / `SkillResolver` / `ProviderResolver`)
  natively consume `Bundle` multi-package; one canonical digest API
  (`canonicalBundleDigest(bundle)`).
- Legacy `/proxy` and `/run-history` HTTP routes from the sidecar — agents
  reach those capabilities exclusively via MCP `tools/call` now (hard
  break, no soft-deprecation).
- Invalid `preserve-caught-error` ESLint rule

### Security

- Non-root container execution for main application image
- Network isolation between data services and public-facing services
- **Versioned credential encryption envelope (#279)** — credentials stored
  as `v1:<kid>:<base64(iv|authTag|ciphertext)>` with multi-key keyring
  enabling rotation windows (active key embeds the kid, retired keys held
  for decrypt-only). Legacy v0 envelope retired.
- **MCP tool descriptor poisoning hardening (#281)** — `sanitiseTextField`
  strips Unicode hidden characters (zero-width, RTL/bidi, BOM,
  Hangul/Khmer fillers, C0 controls); `sanitiseToolDescriptor` recurses
  through `inputSchema.properties` to mitigate Full-Schema Poisoning
  (CyberArk / Invariant Labs advisories). Limits enforced: tool desc
  ≤ 2048 B, param desc ≤ 512 B, schema ≤ 8192 B.
- **Pi image hardening (#227 Part 14)** — image size 877 MB → 313 MB
  (−64%); `unzip` apk dropped (fflate in-process), explicit UID/GID
  (`pi`=1001, sidecar `nobody:nobody`), `COPY --chown` instead of bulk
  recursive chown.
