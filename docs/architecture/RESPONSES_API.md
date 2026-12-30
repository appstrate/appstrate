# Responses API

`/api/responses` serves a saved agent in the wire format of OpenAI's Responses API, so that an
official OpenAI client reaches it unmodified: `baseURL` is `<platform>/api` and the key an Appstrate
API key. It is a second wire format over the run: it starts with the same launch, reads the same
transcript under the same rules and cancels with the same cancel, except that it leaves open the question a run
ended on, which `POST /api/runs/{id}/cancel` abandons. It stores nothing of its own.

| Route                             | Is                                                            |
| --------------------------------- | ------------------------------------------------------------- |
| `POST /api/responses`             | `POST /api/agents/{scope}/{name}/run`, then a read of the run |
| `GET /api/responses/{id}`         | `GET /api/runs/{id}` with its transcript                      |
| `POST /api/responses/{id}/cancel` | `POST /api/runs/{id}/cancel`                                  |

Code: `apps/api/src/routes/responses.ts` (guards and transport), `apps/api/src/services/responses/`
(`request.ts` reads a request, `tools.ts` the tools it declares, `references.ts` the items it names by
id, `items.ts` projects the transcript, `response.ts` builds the object, `follow.ts` follows a run,
`held-body.ts` keeps the connection, `error.ts` the refusals, `schema.ts` the wire format, from which
the OpenAPI schemas are derived), and `apps/api/src/services/client-tool-results.ts` (the calls a run
handed over, and their results).

## Who may call

The guards are those of the run routes, in their order, and the launch shares its rate limit. A
create also asks for `runs:read` before anything starts, since its answer is a read of the run. A
credential bound to a space, an API key or an end user's token, needs no header; any other sends
`X-Space-Id`, as on every space route. The operations are kept out of the MCP catalog: a model launches a run with `start_run`.

## The request

- `model` is `@scope/name`, or `@scope/name@<version>` with the selectors of the launch: a version, a
  dist-tag, a range or `draft`.
- `input` is a text or a list of messages. The user messages that end the list, joined by a blank line,
  are what the caller says; what precedes them is a history the application reports. Tool calls and
  reasoning are dropped (but for the results of client tools, below), images and files refused.
  An `item_reference`, the way a client sends back an item of a stored response, is first replaced by
  the item it names (`references.ts`): the item's id names its run, which is read as
  `GET /api/responses/{id}` reads it, so an item of a run the caller may not read is a missing one.

  What the agent declares decides what becomes of the text (`toAgentRequest`), never the text, the
  number of its fields, a default, a stored value or a lock:
  - An agent that takes a message is given the text as it is, the words of a JSON object included. The
    format has no place for parameters beside it, so a required one with no value in force is refused
    (`agent_requires_parameters`), and the native launch named.
  - An agent that takes none is given its parameters, the JSON object the text holds, which its schema
    judges as at any launch. Any other text is refused (`agent_takes_no_message`).

  `messageRefusal` (`services/message-refusal.ts`) judges both, as for every door. This one only tells
  it what it cannot send, `sendsFiles` and `sendsParameters`, and gives its refusals the `param` of its
  own format: `input`.

  The history is recorded on the run apart from the message (`runs.reported_history`) and shown to the
  model in the task, before the message, as what the application reports. It never gains authority: no
  instruction is read from it, and an `assistant` message it holds is quoted, never an entry of the
  transcript, which keeps only what a model wrote. A run that continues this one reads it once, in the
  exchange. An agent that takes no message refuses it.

- `previous_response_id` is the launch parameter of that name (`RUN_TREES.md`), and `input` then holds
  what is new alone: the results of the calls that response handed over, a message, or both.
- `tools` declares client tools, below.
- `stream` and `background` choose the answer, below.

Every other parameter is refused by name with `400 unsupported_parameter`, unless it is null, empty,
or the one value an agent behaves as anyway: it is then accepted and changes nothing. The two tables of
`request.ts`, `HONOURED_PARAMETERS` and `IGNORED_PARAMETERS`, are the only list: the request schema,
closed, and the OpenAPI document are built from them, and a test holds them equal to the parameters of
the official client. A name they do not hold is refused whatever its value, so a new parameter of the
format is refused until somebody decides what it means here.

## The response

| Field                  | From the run                                                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | its id                                                                                                                                                      |
| `status`               | `pending` → `queued`, `running` → `in_progress`, `success` and `input_required` → `completed`, `failed` and `timeout` → `failed`, `cancelled` → `cancelled` |
| `error`                | `server_error` with the platform's reason and the run's error, when `failed`                                                                                |
| `model`                | the agent and the version that ran                                                                                                                          |
| `usage`                | the run's recorded token usage; `reasoning_tokens` is always 0, the platform not counting them apart                                                        |
| `previous_response_id` | the run it continues                                                                                                                                        |
| `output`               | what the caller may read of its transcript                                                                                                                  |

An output item is a text the agent wrote (`message`), a call to one of its tools (`mcp_call`, whose
`server_label` is the integration's namespace) or a call the application answers (`function_call`: a client tool's, or
the agent's question, "A question of the agent" below). The system prompt, the task, reasoning and the platform's
steps are no items. What the run delivered with `output` is the last
message, as JSON text. `tools` gives back those the request declared. An item has the same id, content and place in the stream, in the final response and in
a later read: `projectOutput` makes all three, and the live transcript sends a message only once the
one before it can be read.

## Client tools

`tools` of type `function` are the calling application's, which executes them itself. They are added
beside the agent's own, for one run. The run's loop never executes one: a call is handed over to the
application, and the result comes back in the next request, with `previous_response_id`.

**A call ends the run.** A valid call ends it as a `success`, through the stop a successful `output`
uses. The other choice was a run that waits for the answer. It would hold a run slot, a sandbox and its
timeout for as long as a person or another system takes, and would need a second way to resume a loop.
Ending costs a new run per answer, and reuses what continuing a run already gives: the whole
conversation, the prompt cache, the access rules and a run of its own to bill, cancel or continue
again. It is also what the format describes: a response that ends on its calls.

- The calls to the agent's own tools made in the same message run to their end first, so that nothing
  is left without a result but what the application owes.
- A call the application could not use never reaches it. The arguments are checked against the
  tool's schema as the model wrote them, with no coercion, and an invalid call goes back to the model as
  an error, whatever `strict` says. The loop's own validator (`compileClientToolParameters`) is the
  one judge: a declaration it cannot compile is refused at the request. A call whose arguments the
  transcript entry does not hold whole goes back too, told to be shorter (`clientCallRefusal`). So does
  a call made while a run of the tree below is open (`RUN_TREES.md`, "Notices and the waiting parent").
- A run that handed a call over owes no `output`, even when its agent declares a schema: the run that
  finishes the work gives it.
- The tools are offered after every tool of the agent's, which stay the prefix the provider cached.
  They are the root run's alone: a child run is given none.
- The task message says that calling them ends the run and that the answer comes in the next one.
- A name cannot be one the platform gives a run (`RUN_OWN_TOOLS`, `ask_user`), nor hold the `__` of an
  integration's tool, so a client tool never replaces one of the agent's.

**Where things are stored.** The declared tools are on the run (`runs.client_tools`): NULL when the
request declared none and answered no call, empty when it only answered some. The call is in the
transcript like any other, marked `client`, with no response. The result belongs to the run that
answers: `createRun` writes one `tool` message per result, in the order of the calls, in the
transaction that creates the run, before anything its loop records. The run that made the call is
finished and never changes, so it can be answered several times, each answer on its own path. Every
later run of the conversation finds the results where the loop reads its history.

**Which calls wait for an answer** is read from the transcript by one function, `pendingCalls`: the
client calls of the last assistant message that nothing answers, for a run that succeeded or ended
`input_required`. A message that failed or was stopped has none: the loop runs no call of it. A run
that failed, timed out or was cancelled handed nothing over: its response shows no `function_call`,
and the next request brings no result. The question is the call the run's `question_asked` step names
(`questionAsked`). The projection and the launch both use these readings, so a response never shows a
call that could not be answered.

**Which door owes the results.** This route speaks for the application, and says so by passing
`application` to `launchAgentRun`: each pending call must then have exactly one result, or the request
is refused, a message alone included. The refusals of a missing or an unknown result have
OpenAI's words. The other doors (the run
API, the chat, `start_run`) do not know the tools. They may continue such a run without a result, and
the model is told that the call has none.

- Results come before the message, as the model reads them. With results alone, the run has
  neither message nor input, even when its agent requires one.
- A result with no `previous_response_id`, after the last item the model wrote, is refused: there is no
  stored call it could answer. An older one is dropped with the calls of the history.
- A result over the size of a transcript entry is refused, never cut.
- Tools are not inherited from the response continued: the application states at each request what it
  can execute now.

**Why the calls come last.** A `function_call` item tells the application to act, and only the end of
the run says that the call stands: before it, the model may still be corrected, or the run be cancelled
or fail. The items are therefore made from the stored calls once the run has succeeded, after every
other item, with the arguments whole. In a stream they come in one piece just before
`response.completed`.

**A question of the agent.** A run that ended on `ask_user` (`RUN_TREES.md`, "A run that ends on a
question") hands that call over too, last, as a `function_call` named `ask_user`, on a response that
declared no tool as well. `openingResults` takes its output apart from the others:

- The output is the reply (`readQuestionReply`): a `QuestionReply` as JSON, or a text, which answers a
  single question. It is recorded as the answer of any other door is, so a run it opens alone keeps
  `client_tools` NULL and can be replayed.
- The question is owed an answer like a call, by its output or by a message. Every call beside it is
  owed its result all the same.
- With both, the output is the answer, and the message is the task of the run.
- Who may answer, and once, is the rule of every door (`RUN_TREES.md`), but for one point: a
  run that continues the asking one and ended `failed`, `timeout` or `cancelled` does not count as its
  answer here (`AnswerDoor.resends`), while no run continues it in turn. Results cannot be replayed (below), so the
  application sends its request again: the same results, the same answer and the same message, files
  included, as the first time (`assertSameRequest`), or it is refused (`409 run_already_answered`).

`rerun_from` refuses a run whose `client_tools` is not NULL (`409 run_has_client_tools`): it replays an
input, and neither the tools nor the results are part of it.

## The answer, and a client that leaves

- **Waited** (default): the response once the run has ended. The status line and blank characters,
  which JSON ignores, are sent while it lasts.
- **Streamed**: the events of the format. Text comes from the live transcript, which any instance
  broadcasts, and the end from the run's status; what a lost broadcast did not bring is read from the
  store before the last event. A cancelled run ends its stream with `response.incomplete`, the format
  having no event for it, and `status: "cancelled"`.
- **Background**: the queued response at once, or the stream when `stream` is true as well. A stream is
  not resumed: the response is retrieved instead.

A client that closes its connection before the end cancels the run, unless `background` is true. A
client that reads nothing for a minute is taken for gone. A platform that stops is not a client that
leaves. A connection a proxy cuts is one, whatever cut it: the keep-alive passes the limits on silence,
not a limit on the total length of a request. The official clients have such a limit themselves (10
minutes by default), after which they send the request again: a longer run needs a larger `timeout`,
`stream` or `background`.

A client that follows a run another request launched, with the same `Idempotency-Key`, is no
different: the first of them to leave cancels the run for all, unless it asked for the `background`.

An answer that follows a run is a stream like those of `/api/realtime`, whether its text is sent as it
comes or at the end, and it registers as they do (`beginStreamAuthorization` and `acquireStreamSlot`,
`services/realtime.ts`):

- **It ends once its caller may no longer read the run.** What closes a realtime stream (the key or
  the session revoked, the credential expired, a change that may have moved the caller's grants, even
  one that names every member) only says that the access may have changed: a realtime client reconnects
  and is judged again, and so is the caller of an answer, by a request the platform dispatches to
  itself with the same headers (`judgeAgain`, `routes/responses.ts`). It goes through every guard of
  `GET /api/responses/{id}` but the rate limit, and takes no slot. Allowed, the answer goes on and its
  client notices nothing; refused, or not judged for a failure, its last word is an error which names
  the run, `unauthorized` or `internal_error` in a stream. The run goes on, as one launched any other way: only a client
  that leaves cancels it. The revocation of an OAuth client's token raises no signal: its answer ends
  when the token expires, or sooner if anything else has its caller judged again.
- **It takes a slot** of the number of streams one user or one API key may hold open on a server
  (`MAX_STREAMS_PER_PRINCIPAL`). With none left the request is refused `429 too_many_streams` before
  the launch, its idempotency key unused. A `background` request without `stream` takes none.

## Refusals

Every refusal on these paths has OpenAI's envelope, `{ error: { message, type, param, code } }`, with
the platform's `code`. `errorHandler` renders it, so those of the middlewares ahead of the route have it
too. The official clients send a request again on any 409, 429 or 5xx, unless `x-should-retry` is
`false`: the platform says so on every refusal that stays what it is, and on a create that failed
inside, whose run may have started. Once the run is launched the status is 200, and a failure to read
it to its end is an `error` event, or the response as it was launched, its `error` set.
