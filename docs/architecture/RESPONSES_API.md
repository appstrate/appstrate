# Responses API

`/api/responses` serves a saved agent in the wire format of OpenAI's Responses API, so that an
official OpenAI client reaches it unmodified: `baseURL` is `<platform>/api` and the key an Appstrate
API key. It is a second wire format over the run: it starts with the same launch, reads the same
transcript under the same rules and cancels with the same cancel. It stores nothing of its own.

| Route                             | Is                                                            |
| --------------------------------- | ------------------------------------------------------------- |
| `POST /api/responses`             | `POST /api/agents/{scope}/{name}/run`, then a read of the run |
| `GET /api/responses/{id}`         | `GET /api/runs/{id}` with its transcript                      |
| `POST /api/responses/{id}/cancel` | `POST /api/runs/{id}/cancel`                                  |

Code: `apps/api/src/routes/responses.ts` (guards and transport), `apps/api/src/services/responses/`
(`request.ts` reads a request, `references.ts` the items it names by id, `items.ts` projects the transcript, `response.ts` builds the object,
`follow.ts` follows a run, `held-body.ts` keeps the connection, `error.ts` the refusals, `schema.ts`
the wire format, from which the OpenAPI schemas are derived).

## Who may call

The guards are those of the run routes, in their order, and the launch shares its rate limit. A
create also asks for `runs:read` before anything starts, since its answer is a read of the run. A
credential bound to a space, an API key or an end user's token, needs no header; any other sends
`X-Space-Id`, as on every space route. The operations are kept out of the MCP catalog: a model launches a run with `start_run`.

## The request

- `model` is `@scope/name`, or `@scope/name@<version>` with the selectors of the launch: a version, a
  dist-tag, a range or `draft`.
- `input`, a text or a list of messages, becomes the agent's input: the user messages that end the
  list, joined by a blank line, go to its `message` field, and what precedes them to its `history`
  field, a list of `{ role, text }`. Tool calls and reasoning are dropped, images and files refused.
  An `item_reference`, the way a client sends back an item of a stored response, is first replaced by
  the item it names (`references.ts`): the item's id names its run, which is read as
  `GET /api/responses/{id}` reads it, so an item of a run the caller may not read is a missing one.
  The agent's own schema then judges the whole, as at any launch. An agent that declares no `message`
  is refused, and so are earlier messages when it declares no `history`.
- `previous_response_id` is the launch parameter of that name (`RUN_TREES.md`), and `input` then holds
  the new message alone.
- `stream` and `background` choose the answer, below.

Every other parameter is refused by name with `400 unsupported_parameter`, unless it is null, empty,
or the one value an agent behaves as anyway: it is then accepted and changes nothing. The two tables of
`request.ts`, `HONOURED_PARAMETERS` and `IGNORED_PARAMETERS`, are the only list: the request schema,
closed, and the OpenAPI document are built from them, and a test holds them equal to the parameters of
the official client. A name they do not hold is refused whatever its value, so a new parameter of the
format is refused until somebody decides what it means here.

## The response

| Field                  | From the run                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | its id                                                                                                                                 |
| `status`               | `pending` → `queued`, `running` → `in_progress`, `success` → `completed`, `failed` and `timeout` → `failed`, `cancelled` → `cancelled` |
| `error`                | `server_error` with the platform's reason and the run's error, when `failed`                                                           |
| `model`                | the agent and the version that ran                                                                                                     |
| `usage`                | the run's recorded token usage; `reasoning_tokens` is always 0, the platform not counting them apart                                   |
| `previous_response_id` | the run it continues                                                                                                                   |
| `output`               | what the caller may read of its transcript                                                                                             |

An output item is a text the agent wrote (`message`) or a tool call (`mcp_call`, whose `server_label`
is the integration's namespace). The system prompt, the task, reasoning and the platform's
steps are no items. What the run delivered with `output` is the last
message, as JSON text. An item has the same id, content and place in the stream, in the final response and in
a later read: `projectOutput` makes all three, and the live transcript sends a message only once the
one before it can be read.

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
