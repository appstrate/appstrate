// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { MAX_STREAMS_PER_PRINCIPAL } from "../../lib/realtime-limits.ts";
import { MAX_TOOL_DECLARATIONS_BYTES } from "../../lib/tool-limits.ts";
import { IGNORED_PARAMETERS, RETRIEVE_PARAMETERS } from "../../services/responses/request.ts";
import { functionToolsSchema } from "../../services/responses/tools.ts";
import { REQUEST_ID_ONLY_HEADERS, STD_RESPONSE_HEADERS } from "../headers.ts";
import { responseStreamSchema } from "../sse-events.ts";

const RESPONSE = { $ref: "#/components/schemas/Response" };
const ERROR = { $ref: "#/components/schemas/ResponseError" };
/** The request's id again, where the official clients read it. */
const CLIENT_REQUEST_ID = { "x-request-id": { $ref: "#/components/headers/RequestId" } };
const ANSWER_HEADERS = { ...STD_RESPONSE_HEADERS, ...CLIENT_REQUEST_ID };

function refusal(description: string) {
  return {
    description,
    headers: {
      ...REQUEST_ID_ONLY_HEADERS,
      ...CLIENT_REQUEST_ID,
      "x-should-retry": {
        description:
          "`false` on a refusal that stays what it is, which the official clients read before they send a request again.",
        schema: { type: "string", enum: ["false"] },
      },
    },
    content: { "application/json": { schema: ERROR } },
  };
}

const retryLater = (description: string) => {
  const { headers, ...rest } = refusal(description);
  return {
    ...rest,
    headers: { ...headers, "Retry-After": { $ref: "#/components/headers/RetryAfter" } },
  };
};

const UNAUTHORIZED = refusal("No valid credential.");
const FAILED = refusal("Unexpected server error (`internal_error`).");

/** The parameters accepted at one value only, as the description lists them. */
const ONLY_VALUES = Object.entries(IGNORED_PARAMETERS)
  .flatMap(([name, rule]) =>
    "only" in rule ? [`\`${name}\`: \`${JSON.stringify(rule.only)}\``] : [],
  )
  .join(", ");

/** The parameters that are accepted and change nothing, each with the values it is accepted at. */
const IGNORED = Object.fromEntries(
  Object.entries(IGNORED_PARAMETERS).map(([name, rule]) => {
    const instead = "instead" in rule ? ` Instead: ${rule.instead}.` : "";
    const description =
      "only" in rule
        ? `Changes nothing: accepted when it is \`${JSON.stringify(rule.only)}\`, what an agent does anyway, or null or empty.${instead}`
        : `Not supported: accepted when it is null or empty, which changes nothing.${instead}`;
    return [name, { description }];
  }),
);

const { $schema: _dialect, type: _array, ...TOOLS } = z.toJSONSchema(functionToolsSchema);

const responseId = {
  name: "id",
  in: "path" as const,
  required: true,
  schema: { type: "string" },
  description: "The id of the response, which is the id of its run.",
};

const EXAMPLE = {
  id: "run_cm1abc123def456",
  object: "response",
  created_at: 1768473000,
  completed_at: 1768473004,
  status: "completed",
  model: "@acme/support@1.2.0",
  output: [
    {
      type: "message",
      id: "msg_run_cm1abc123def456_4821_0",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Your order left this morning.", annotations: [] }],
    },
  ],
  previous_response_id: null,
  background: false,
  usage: {
    input_tokens: 1210,
    input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
    output_tokens: 18,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 1228,
  },
  error: null,
  access_programs: null,
  incomplete_details: null,
  instructions: null,
  metadata: {},
  parallel_tool_calls: true,
  store: true,
  temperature: null,
  text: { format: { type: "text" } },
  tool_choice: "auto",
  tools: [],
  top_p: null,
  truncation: "auto",
};

/** What the official clients may send on a retrieve, each at the one value it is accepted at. */
const RETRIEVE_QUERY = Object.entries(RETRIEVE_PARAMETERS).flatMap(([name, rule]) =>
  "only" in rule
    ? [
        {
          name,
          in: "query" as const,
          required: false,
          schema: { type: "string", enum: [rule.only] },
          description: "Accepted at this value alone, which changes nothing.",
        },
      ]
    : [],
);

export const responsesPaths = {
  "/api/responses": {
    post: {
      operationId: "createResponse",
      tags: ["Responses"],
      summary: "Create a response with a saved agent",
      description:
        "Launch a saved agent and answer in the format of OpenAI's Responses API: `openai.responses.create()` and `openai.responses.stream()` of the official clients work unmodified. It is the launch of `runAgent`, with its permission (`agents:run`), its refusals, its `Idempotency-Key` and its rate limit, which both share; `runs:read` is asked for as well, since the answer is a read of the run.\n\n" +
        "**Answer.** By default the response once the run has ended, however long it lasts: the headers and blank characters are sent meanwhile, so that no proxy cuts a silent connection. With `stream: true`, the events of the response as they happen. With `background: true`, the queued response at once. Once the run is launched the status is `200` whatever happens to the run: `status` and `error` tell it.\n\n" +
        "**Your own tools.** `tools` declares functions your application executes, beside the agent's own tools, which Appstrate executes. A call to one ends the run: the response is `completed` and its `output` ends with a `function_call` item per call. Execute them, then send one `function_call_output` per call, with the item's `call_id` and the response's id as `previous_response_id`: the agent goes on from there. A message may follow the outputs. Every call must have its output (`400`), even when a message is sent. Declare `tools` again in each request: they are not inherited.\n\n" +
        "**A question of the agent.** An agent that asks its person a question ends the run on it: the last item is a `function_call` named `ask_user`, its `arguments` holding the `questions`, whether tools were declared or not. Answer with the call's `function_call_output`, whose `output` is a body of `answerRun` as JSON (`answers` or `skipped`) or, for a single question, a text; or with a message. The calls beside it still each need their output. It is answered once, by the one the run waits for; the answer can be sent again when the run it started failed, timed out or was cancelled.\n\n" +
        "**Leaving.** A client that closes its connection before the end cancels the run, unless `background` is true. The official clients give up after 10 minutes by default and send the request again: raise their `timeout`, stream, or work in the background for a longer run.\n\n" +
        "**Access withdrawn.** The answer ends once its caller may no longer read the run: the credential revoked or expired, the membership or the role that read it lost. Its last word is an error which names the run, `unauthorized` in a stream. The run goes on. A change that leaves the caller this access does not interrupt the answer.\n\n" +
        `**Other parameters.** One that the platform does not honour is refused by name (\`400 unsupported_parameter\`) unless it is null, empty, or what an agent does anyway (${ONLY_VALUES}); it then changes nothing. A parameter this schema does not declare is refused whatever its value. A tool of another type than \`function\` is refused so too. The model settings, the instructions and the tools Appstrate executes are the agent's.`,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        { $ref: "#/components/parameters/AppstrateVersion" },
        { $ref: "#/components/parameters/IdempotencyKey" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["model", "input"],
              properties: {
                model: {
                  type: "string",
                  description:
                    "The saved agent, `@scope/name`, and optionally the version to run: `@scope/name@<version, dist-tag, range or draft>`. Without one, its latest published version.",
                },
                input: {
                  description:
                    "What the user says: a text, or a list of messages, whose last user messages are then the text, joined by a blank line. What the agent declares decides how it is read.\n\n**The agent takes a message** (`message` of `getAgentPackage`): the text is its message, as it is. Its parameters keep their default or stored values; when a required one has none, the call is refused (`400 agent_requires_parameters`): launch the agent with `runAgent`. The messages before are given to the agent as what the application reports, and recorded as the run's `reported_history`.\n\n**It takes none**: the text is the JSON object of its parameters, `{}` included, which its input schema judges. Any other text, or earlier messages, are refused (`400 agent_takes_no_message`, which says what to send).\n\nTexts only; tool calls and reasoning items are accepted and dropped.\n\nWith `previous_response_id`, the `function_call_output` items that answer the response's calls, first; without it, one that follows the last item the model wrote is refused. An `item_reference` stands for the item of an earlier response it names, which the caller must be able to read (`404 not_found`).",
                  anyOf: [
                    { type: "string" },
                    { type: "array", items: { type: "object", additionalProperties: true } },
                  ],
                },
                previous_response_id: {
                  type: ["string", "null"],
                  minLength: 1,
                  description:
                    "The response to continue, under the refusals of `previous_response_id` on `runAgent`. `input` then holds only what is new: the outputs of the response's function calls, the message, or both.",
                },
                stream: { type: ["boolean", "null"], description: "Answer with events." },
                background: {
                  type: ["boolean", "null"],
                  description: "Let the run go on without the client.",
                },
                tools: {
                  type: ["array", "null"],
                  ...TOOLS,
                  description: `The functions the application executes itself, at most ${MAX_TOOL_DECLARATIONS_BYTES / 1024} KiB together. The agent is given them after its own tools.`,
                },
                ...IGNORED,
              },
              additionalProperties: false,
            },
            example: { model: "@acme/support", input: "Where is my order?" },
          },
        },
      },
      responses: {
        "200": {
          description:
            "The response, or its events with `stream: true`. One that has not ended and holds an `error`, as the `error` event of a stream, says that the run was launched and was not followed to its end: retrieve it.",
          headers: {
            ...ANSWER_HEADERS,
            "Idempotent-Replayed": { $ref: "#/components/headers/IdempotentReplayed" },
            RateLimit: { $ref: "#/components/headers/RateLimit" },
            "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          },
          content: {
            "application/json": { schema: RESPONSE, example: EXAMPLE },
            "text/event-stream": { schema: responseStreamSchema() },
          },
        },
        "400": refusal(
          "An unsupported parameter, a tool declaration the platform cannot give the agent, an `input` it cannot read, a function call left without its output or an output no call waits for, no space named, or a text the agent cannot be given: it takes no message (`agent_takes_no_message`), needs one that is not blank (`message_required`), at most 256 KiB with the earlier messages, each counting 64 bytes beside its text (`message_too_large`), or requires a parameter that has no value (`agent_requires_parameters`); or parameters its schema refuses (`validation_failed`).",
        ),
        "401": UNAUTHORIZED,
        "402": refusal("Usage refused by a billing module, as on `runAgent`."),
        "403": refusal("Insufficient permissions, as on `runAgent`, or no `runs:read`."),
        "404": refusal(
          "No such agent in the space, one switched off there (`agent_not_active_in_space`), no such version, or no such response to continue or item to reference: a run the caller cannot read is indistinguishable from a missing one.",
        ),
        "409": refusal(
          "The conflicts of `runAgent`, among them those of `previous_response_id`. Only `idempotency_in_progress` passes by itself.",
        ),
        "410": refusal("A file the input names has expired (`upload_expired`)."),
        "413": refusal("The request body is too large."),
        "422": refusal(
          "The same `Idempotency-Key` with another request (`idempotency_conflict`), or the published version to run cannot be loaded: its archive is missing or corrupt (`version_artifact_unavailable`) or too large once expanded (`package_archive_unreadable`), a dependency pin resolves to no published version (`dependency_unresolved`), the stored bundle is malformed (`bundle_invalid`) or fails the signature policy (`bundle_signature_invalid`).",
        ),
        "429": retryLater(
          `Rate limited, with the launches of \`runAgent\`; the organization's launch rate (\`org_run_rate_limited\`) or concurrent runs (\`org_run_concurrency_exceeded\`) are at their limit; or \`too_many_streams\`: the user (their sessions together) or the API key already holds ${MAX_STREAMS_PER_PRINCIPAL} realtime streams and followed responses on this server. No run was launched. A \`background\` request without \`stream\` is never refused for it.`,
        ),
        "500": refusal(
          "Unexpected server error. The run may have been launched, so no client is asked to retry.",
        ),
        "503": retryLater("The platform is starting or stopping: no run was launched."),
      },
    },
  },
  "/api/responses/{id}": {
    get: {
      operationId: "getResponse",
      tags: ["Responses"],
      summary: "Retrieve a response",
      description:
        "The run as a response, finished or not, whoever launched it and however: its output is what the caller would read in the run's transcript, reasoning excluded, what the run delivered with `output` as its last message, and the calls it handed over to the application as `function_call` items.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        { $ref: "#/components/parameters/AppstrateVersion" },
        responseId,
        ...RETRIEVE_QUERY,
      ],
      responses: {
        "200": {
          description: "The response.",
          headers: ANSWER_HEADERS,
          content: { "application/json": { schema: RESPONSE, example: EXAMPLE } },
        },
        "400": refusal(
          "An unsupported parameter: a response is retrieved whole, never as events (`stream`).",
        ),
        "401": UNAUTHORIZED,
        "403": refusal("No `runs:read`."),
        "404": refusal("No such run, or one the caller cannot read."),
        "429": retryLater("Rate limited."),
        "500": FAILED,
      },
    },
  },
  "/api/responses/{id}/cancel": {
    post: {
      operationId: "cancelResponse",
      tags: ["Responses"],
      summary: "Cancel a response",
      description:
        "The cancel of the run (`cancelRun`), in the background or not. A response that has already ended is answered as it ended, and a question it ended on stays open. A caller who may cancel the run and not read it gets no output.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        { $ref: "#/components/parameters/AppstrateVersion" },
        responseId,
      ],
      responses: {
        "200": {
          description: "The response: cancelled, or as it had ended.",
          headers: ANSWER_HEADERS,
          content: {
            "application/json": {
              schema: RESPONSE,
              example: { ...EXAMPLE, status: "cancelled", output: [], usage: null },
            },
          },
        },
        "400": refusal("The request names no space, or carries a header its credential may not."),
        "401": UNAUTHORIZED,
        "403": refusal("No `runs:cancel`."),
        "404": refusal("No such run, or one the caller cannot read."),
        "409": refusal(
          "The run has already ended, and the caller may not read it (`not_cancellable`).",
        ),
        "500": FAILED,
        "503": retryLater("The platform is stopping."),
      },
    },
  },
};
