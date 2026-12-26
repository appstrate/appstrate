# Model Aliases (LLM-gateway alias pattern)

Issue: appstrate#727

A **model alias** exposes a model under an Appstrate-branded vanity name (e.g.
`appstrate-medium`) while the real backing model (e.g. `deepseek-chat` on some
provider) stays hidden server-side. This is the same pattern LiteLLM, Portkey,
OpenRouter, and Kong call a _model alias_ / _virtual model_: a public name with
a private binding, rewritten on the inference data path.

## What an alias hides — and from whom

The product requirement is: **an organization must not learn which vendor backs
a platform (aliased) model.**

State it in the form that can actually be delivered — _the platform does not
disclose it_ — never as _the org cannot find out_. An agent can ask the model
who it is, and can fingerprint its tokenizer, its latency, its refusal style.
No amount of plumbing closes that, so a doc promising it would be promising
something false. What IS deliverable, and what the rest of this page describes,
is that no Appstrate surface hands the backing over.

There are two threat models against that requirement.

- **Threat A — the dashboard / API caller.** A user reading `/api/models`, a run
  detail, or calling `/api/llm-proxy/*` must not be HANDED the backing
  provider/endpoint/model id. **Partially closed, and it cannot be fully
  closed.** The read projection leaves only the alias identity plus the portable
  generation-support vector (see `projectAliasedModel`); every binding, pricing
  and catalog field is `null`. But a caller who can send arbitrary prompts
  through the gateway identifies the vendor anyway, and a structural oracle in
  the gateway's own routing identifies the protocol family before any prompt is
  sent. Written out in full under
  "[Threat A — what alias masking actually buys](#threat-a--what-alias-masking-actually-buys)".
- **Threat B — the run.** An aliased run's loop runs in the platform process
  and speaks the backing's own protocol to the platform LLM proxy, which holds
  the binding. Agent-written code runs in a sandbox, whose launch spec carries
  no model id, provider or credential. What remains is what the run's own
  surfaces carry and what the model's behaviour gives away.

Threat B splits in two, and keeping the halves apart is what makes the
requirement writable at all: **what the platform discloses** to a run versus
**what an observer can infer** from the model's own behaviour (irreducible).
Both are written out under
"[Threat B in two tiers](#threat-b-in-two-tiers)" at the end of this page.

## The run path

An aliased run's loop (`apps/api/src/services/run-launcher/in-process.ts`)
builds its Pi model in the backing's own protocol and dialect, under the **alias
id**, and sends every inference call, in process, to the run mount of the
platform LLM proxy (`/internal/llm-proxy/*`, `createRunLlmProxyRouter` in
`apps/api/src/routes/llm-proxy.ts`). That mount answers only a request this
process dispatched (`isInProcessDispatch`): the same path over a socket is a
`404`, run token or not. It serves the model recorded on the run
(`runs.model_id`, the alias) through the same core as the public gateway
(`services/llm-proxy/core.ts`), so the alias is swapped exactly as described
below for the gateway, and the call is metered there. The loop holds the
backing's dialect in memory only; it is handed to no tool and to no sandbox.

On `google-generative-ai`, whose URL names the model, the Pi model carries the
**backing's id** instead, because Pi shapes a Gemini request from it, and the
alias travels as a segment of the proxy's URL (`llmProxyClientTarget`,
`packages/runner-pi/src/llm-proxy-routes.ts`). That id stays in memory like the
dialect: the transcript and the error texts name the alias
(`PiRunnerOptions.modelName`).

## How resolution works

The alias **is** the registry `id`. Resolution (`org-models.ts`
`resolveModel`/`loadModel`) always returns the _real_ binding to the executor;
the alias never reaches upstream. Two layers hide the backing from users:

1. **Read projection** (`projectAliasedModel`) — strips the binding, pricing,
   context window, provider-native generation mappings, and every other
   identifying catalog field from user-facing reads. It keeps only the
   normalized portable generation support vector required for safe UI controls;
   unknown support is projected as unsupported. Reasoning levels are NOT the
   backing's (its set fingerprints the family — DeepSeek V4 takes
   `off/low/high/max`): a reasoning alias always offers Pi's default set
   `off, minimal, low, medium, high`, and that is what every surface validates
   against (`/api/models`, `resolveModel`). The run
   clamps the chosen level to the backing's nearest with Pi's
   `clampThinkingLevel` (`clampToBackingLevel`, applied to the plan only — the
   run row keeps the requested level); the chat's Pi session clamps against
   the backing record it is given. A backing Pi keeps no record of (a gateway model) takes no
   `minimal` (`buildPiModel`), so both send it `low`. Nor is `reasoning.off`
   (what level `off` puts on the wire) projected: like the level set, it would
   fingerprint the backing. The temperature/reasoning support bits still narrow
   the set of possible backing models, an accepted limitation of making aliases
   configurable without revealing their exact binding. The create response of
   `POST /api/models` keeps the full shape.
2. **Inference-path handling** (`@appstrate/core/model-swap`) — one path. The
   platform **LLM gateway** PROXIES — its caller, an API caller of
   `/api/llm-proxy/*` or a run's loop on `/internal/llm-proxy/*`, already speaks
   the backing's protocol — so it calls the real model, named in the request body
   or in the upstream URL as the protocol has it, and rewrites real→alias on every
   response branch, including the cached body.

The usage ledger (`llm_usage`) keeps the real id privately in `real_model` for
billing/audit; the module-facing service accessor (`listLlmUsage`, exposed as
`PlatformServices.usage.list`) never projects `real_model`/`api`.

## Who pays

The model is resolved first, by the cascade, which is actor-free. Who pays then
follows from the model's **configuration** (`model_configs`, `services/model-configs.ts`):
a catalog family, or a (provider, endpoint) for a gateway (`baseUrlOverridable`), as the
organization offers it; it may hold several of one family, each with its own side. A
configuration holds the connections
(`model_provider_credentials.config_id`) and the models (`org_models.config_id`); a
model has no connection of its own.

1. a built-in model: the platform key (`billed_to: system`);
2. an organization model: the first live connection of its configuration that is not
   [set aside for its quota](#when-a-quota-is-exhausted), in the order
   `rankCandidates` gives (`services/model-providers/credential-chain.ts`): a
   subscription before an API key, then the oldest, then the lowest id (`compareServingOrder`,
   `apps/api/src/services/model-providers/credential-chain.ts`). A configuration is provided by
   exactly one side (`model_configs.provided_by`), and only that side's connections
   are candidates (`connectionFitsSide`): the organization's for `organization`, the
   payer's own for `members`; a connection of the other side serves nothing. A
   connection counts only when it serves the model (`servesModel`: same family, the
   model in its provider's offer unless the provider is a gateway or not restricted
   to its offer). A `members` configuration serves nothing without a payer, and holds
   no alias. A background call (schedule, API key, end user) is paid by the organization
   only, never by the schedule's creator: a `members` configuration refuses it with
   `model_credential_required`. `billed_to` is `user` or `org` after the connection that serves.
   A suspended connection (`model_provider_credentials.suspended`, set by whoever may edit
   it) stays a candidate but serves nothing (`connectionState` answers `suspended`): the
   next one serves, and it is never counted as dead. A run served by organization API keys
   resolves its connection at each call, so it moves on at once; a run pinned to a personal
   connection ends when that connection is suspended.

Three choices hold this together. A configuration belongs to the organization, never to a
space. There is no organization switch forbidding personal connections: a `members`
configuration exists only when a holder of `models:write` creates one. A configuration
cannot move from `organization` to `members` while it holds organization connections or an
alias (409, `updateModelConfig`).

When no candidate is live: a dead organization candidate makes the model unavailable
(`needs_reconnection: true`); otherwise the model resolves with no connection and
`requireBoundModel` refuses the call (`409 model_credential_required`, its message
worded after the configuration's side and whether the call has a payer). An alias and
the LLM proxy (`viaProxy`) never take a subscription: a subscription run's loop calls
the provider itself with the token, and nothing there rewrites a body. Making a custom model of an `organization` configuration the organization
default requires a live organization connection in it
(`409 model_org_connection_required`, or `409 model_needs_reconnection` when the
only one is dead); a model of a `members` configuration may be the default, served
to each member by their own connection and refused to calls without a payer.

The payer is the user whose own connections serve a `members` configuration, or nobody. Only a user
principal pays: `requestPayerUserId(c)` returns the caller's user id when
`isUserPrincipal(c)` holds (`apps/api/src/lib/principal.ts`), `null` otherwise. Each
door computes it once per request and passes it down.

- a session, CLI, MCP instance token, or a run that acts for them (a chat message is one): that user;
- an API key, a third-party OAuth token, an end user or an OIDC end-user token: nobody;
- a schedule: nobody, whoever wrote it or is its actor, so it is served by an
  organization connection or refused;
- a child run (`start_run`): the payer its parent was launched with, whatever model
  the parent runs on (`HostedRunTreeScope.payerUserId`);
- a run's own model calls: `runs.payer_user_id`, the payer its launch door computed,
  recorded at launch only when that member's own connection serves the run and NULL
  otherwise. It is the one fact every later door compares against: a run's personal
  connection requires its owner to match it, on the LLM proxy and on the run's
  OAuth token door alike. An organization connection has no owner to match: the OAuth door
  serves an organization subscription to any run of the organization pinned to it
  (`runs.model_credential_id`).

`GET /api/models` reads this for the caller: `billed_to` is `system`, `org` or `user`
after the connection that would serve the caller, `null` when none does;
`needs_reconnection` is true when none is live and one of them is dead.

The public LLM proxy (`/api/llm-proxy`) never serves a subscription (`viaProxy`
skips oauth2 credentials), so `billed_to` describes runs and chat. A run's proxy
calls on a member-paid model keep the personal credential it launched with
(`runs.model_credential_id`, `loadRunModel`) while it still belongs to the
model's configuration, serves the model and its configuration is still provided by
`members`; a launch credential that no longer belongs to the recorded payer
(`runs.payer_user_id`) returns no model, and one removed mid-run, or the configuration switched to the organization
(`provided_by`), makes `loadRunModel` return no model:
the run ends instead of falling back to another payer. Any other run is served
as the model is now. A payer changes mid-call only through an administrator's act on
the configuration or its connections. The run's token door (`resolveRunOAuthToken` /
`refreshRunOAuthToken`, `services/model-providers/token-resolver.ts`) gives a
subscription's token only to a run pinned to it. A personal
subscription also requires the run's recorded payer (`runs.payer_user_id`) to be
its owner, so a run launched with an API key never gets it. An organization
subscription serves any run of its organization pinned to it
(`runs.model_credential_id`). A token the run's loop already holds is reused for up
to 30 seconds (`OAUTH_TOKEN_REREAD_MS`, `@appstrate/runner-pi`), as for a revocation.

A run resolves its model once, before the `beforeUsage` gate, and its context
reuses that resolution. What a call costs the organization (`credential_source`)
cannot change between admission and spend: a model's payer follows from the model
itself, and a chat message's proxy calls are resolved for the same user.

`llm_usage.credential_id` (uuid, no foreign key) records the credential that
served a call as a run pins it (NULL for a platform key or an alias); a written
row keeps it after the credential is deleted. `credential_source` keeps three
values, `MODEL_PAYERS` in `@appstrate/core/model-payer`: `system` (the platform's),
`org` (the organization's credential) and `user` (a member's own credential).
`llm_usage.payer_user_id` and `runs.payer_user_id` (text, no foreign key, NULL =
not recorded) name the member whose credential paid: set exactly when
`credential_source` is `user`. Rows written before a payer was recorded keep NULL,
and nothing backfills them.

### When a quota is exhausted

A connection whose provider reports an exhausted quota, credit or spend limit is **set aside**
(`services/model-providers/quota-set-aside.ts`): it yields to the next candidate until its time comes
(`pickServing`, `services/org-models.ts`). Only the order changes. The candidates stay those of the
configuration's side, so the payer never does, and when every one is set aside the first still
serves: a set-aside alone refuses no call.

- **What reports it**: a `402`, or a `429` that names a quota code or announces a wait of more than a
  minute (`readExhaustedQuota`, `@appstrate/core/model-quota`). Any other `429` is a throttle. On the
  LLM proxy, also an error that names one inside a `200` reply (OpenAI Responses' `response.failed`
  and `error` events).
- **What does not**: a refusal of a credential that was replaced since the call was sent, and a limit
  told in prose alone, such as Anthropic's `400` for the spend limit an organization sets itself in its
  console: no other connection takes over from it.
- **Scope**: the whole connection, or the called model alone when the provider's limit may be that
  model's.
- **Duration**: the wait the provider announces, 7 days at most; one hour when it announces none.
- **What lifts it before**: a call that succeeds on the connection, for the model called and for the
  whole connection (its other models stay set aside). On the LLM proxy its reply must end without an
  error; on a subscription its status is enough. Reconnecting the connection, giving it a new key,
  resuming it after a suspension or deleting it forgets everything.
- **Where it is kept**: the platform cache only (Redis, or the process's memory without it), never the
  database. An entry that is lost is learned again from one refused call. When the time comes, a
  model already resolved keeps the other connection until it leaves the resolved-model cache (30 s).

The call that meets the refusal depends on the door:

- **the LLM proxy** (`proxyLlmCall`) resolves the preset again and sends the same call to the
  connection that serves now, before any byte is relayed: the caller sees one reply. Each connection is
  called at most once, unless its key is replaced meanwhile, and only one of the `credential_source`
  the call was admitted for. When none is left, the last refusal is relayed. An error inside a `200`
  reply is relayed too, and only the next call changes connection;
- **a run pinned to its connection**, a subscription or a member's API key, never changes connection.
  It ends with `model_error.reason` `quota_exhausted`, and the next launch is served by the next
  connection;
- **a chat turn on a subscription** ends the same way, and the next message is served by the next
  connection.

## Error surfaces: synthesize, never scrub

Success responses are rewritten by **exact field** (`model`, `message.model`,
`response.model`, and Google's `modelVersion`) — generated content is never
touched. Error surfaces are different: provider error bodies are free-form prose
that can name the backing anywhere (model id, hostname, provider vocabulary).
For an aliased model they are therefore **never forwarded at all** — each
boundary REPLACES them with a neutral synthesized envelope
(`syntheticAliasErrorBody`):

```json
{
  "type": "error",
  "error": {
    "type": "upstream_error",
    "message": "Upstream model error (status 502)",
    "model": "<alias>",
    "code": 502
  }
}
```

`code` repeats the status as a number: Google's SDK skips an error frame that
has none. It is absent when no status is known.

The alias is a STRUCTURED field, never part of `message`. An operator still
reads which model failed; the sentence a classifier consumes carries nothing
org-controlled. (`529` above became `502`: the status is projected before it is
disclosed — see the status table below.)

This is a whitelist by construction — a scrub would be a blacklist where every
forgotten surface is a new leak.

On the **gateway** (`/api/llm-proxy/*`, and a run's `/internal/llm-proxy/*`),
which proxies a real upstream response:

- **Non-2xx upstream bodies** → envelope at the upstream status, projected by
  `projectAliasUpstreamStatus`; the original body goes to server logs (truncated).
- **`Proxy-Status`** → `received-status` repeats the response's own status, so a
  provider's `529` reads `502` in both. A `2xx` the gateway answers as a `502` (a
  body that is not JSON, or that carries an error) reads `502` there too. The
  status the provider sent goes to server logs.
- **Mid-stream SSE error frames** (Anthropic `type:"error"`, OpenAI-family
  and Google standalone top-level `error`, OpenAI Responses `response.failed`/
  `response.incomplete` with a nested `response.error`) → replaced in-stream,
  with the status the frame reports when it reports one as a number (Google).
  Frames carrying `choices` are content and stay on the exact-field path.
- **Anything else in an SSE stream**: only what SSE defines leaves, with data that
  is a JSON object or `[DONE]`. A bare error body (Google's SDK reads one mid-stream),
  an HTML page or prose is replaced by one error frame, at the status it reports,
  or 502 when it reports none. Comments are emptied, and an `event:`, `id:` or
  `retry:` line that holds the upstream id is dropped.
- **Response headers** → reduced to the shared allowlist
  (`LLM_PASSTHROUGH_RESPONSE_HEADERS`: content-type, retry/RateLimit family,
  x-request-id); `server`, `cf-ray`, `anthropic-*`, `openai-organization`, …
  fingerprint the backing and are dropped.
- **Locally-synthesized messages** (protocol mismatch, SSRF refusal,
  OAuth-subscription rejection, credential label fallback) name the alias only;
  the backing detail is server-log-only.

**Retry survives the replacement.** The caller, an API caller or a run's loop,
still gets an HTTP response: the upstream status is the response's own status,
and `retry-after` / `RateLimit*` survive in `LLM_PASSTHROUGH_RESPONSE_HEADERS`. A
client's normal retry logic works unchanged. See `syntheticAliasClassifierMessage`
for why the message carries the status integer, which costs no opacity (a status
describes the transaction, not the vendor), and why the ALIAS, which does not, is
kept out of that same string.

Non-aliased models keep the upstream's error bodies verbatim: relayed by the
platform LLM proxy for an API-key run, or received from the subscription provider
by an OAuth run's loop, which calls it directly.
The synthesized-error cost applies only to aliases, whose contract is precisely
that opacity. The trade-off: aliased callers lose upstream error detail (e.g. a
provider's "max_tokens too large" prose); the detail remains in server logs.

## Constraints

- **Any protocol the LLM proxy serves.** An alias's backing shape is its
  credential's provider shape, a `ModelApiShape`: `anthropic-messages`,
  `openai-completions`, `openai-responses`, `openai-codex-responses`,
  `mistral-conversations` or `google-generative-ai`. Of these,
  `openai-codex-responses` never backs an alias in practice: it is an
  OAuth-subscription shape (see the next constraint) and the platform LLM proxy
  does not serve it, so the real backing set is five. The caller of an alias
  speaks its backing's protocol.
- **Where the caller names the alias.** In the body's `model`, except on
  `google-generative-ai`, where the URL names the model:
  `/api/llm-proxy/google-generative-ai/{preset}/v1beta/models/{model}:streamGenerateContent`.
  `{preset}` is the Appstrate model id, an alias or not. `{model}` is the slot
  Google's SDK fills: the proxy ignores it and calls the preset's own model. That
  streaming method is the only one served.
- **API-key credentials only.** A subscription run's loop calls the provider
  itself with the token and nothing rewrites its body, so an alias on an oauth-subscription credential is **rejected**
  at creation and at update (`oauth_provider` violation — the `POST` and `PATCH`
  handlers of `/api/models` share the same invariant check), fail-closed at run launch
  (`assertOauthRunNotAliased`), and refused by the subscription chat resolver
  (such a row falls to the LLM gateway, which rejects
  oauth-subscription models with an alias-safe message).
- **Explicit label required.** An alias must carry a label — the auto-derived
  label would name the backing model and survive the projection.

## Creating an alias

### 1. System (built-in) models — `SYSTEM_PROVIDER_KEYS` env

Add `"aliased": true` and an explicit `"label"` to a nested model entry. The
entry `id` is the public alias.

```jsonc
[
  {
    "id": "appstrate-deepseek",
    "providerId": "deepseek",
    "apiKey": "sk-...",
    "models": [
      {
        "id": "appstrate-medium", // public alias the user/agent sees
        "modelId": "deepseek-chat", // real upstream id (hidden)
        "label": "Appstrate Medium", // REQUIRED for aliases
        "aliased": true,
      },
    ],
  },
]
```

A misconfigured alias (no label) is **skipped and logged** at boot rather than registered
half-working.

### 2. Custom (DB) models — `POST /api/models`

```jsonc
{
  "label": "Appstrate Medium", // REQUIRED for aliases
  "modelId": "deepseek-chat", // real upstream id (hidden)
  "config_id": "<uuid>", // the model configuration of an API-key provider
  "aliased": true,
}
```

The dashboard exposes no toggle to _create_ an alias (operator-only, by design);
`POST /api/models` or `PATCH /api/models/{id}`, and `SYSTEM_PROVIDER_KEYS`, are the two paths. Aliased
custom rows can be deleted in the UI but not edited (the projected binding can't
round-trip — edit via the API or env).

## Deployment ordering

An alias is served by the platform alone: the swap, the error synthesis and the
metering all run in the LLM proxy, and a run's loop reaches it in process (§ The
run path). No runtime image takes part, so aliases add nothing to the version
contract between the platform and its sandbox images (`SIDECAR_IMAGE`,
`RUNNER_IMAGE_PI`; `docs/ENV.md`).

## Threat A — what alias masking actually buys

"The org cannot learn the vendor" is not a property anyone may rely on. What follows is the honest boundary.

### Status: the platform does not disclose the backing. It cannot conceal it.

**Vendor identity is not cryptographically or structurally concealed from a
caller who can send arbitrary prompts through an aliased model.** It is not a
matter of a leak still to be plugged — there is no version of this design in
which it is concealed, because the thing being hidden is the identity of the
system generating the text, and the caller is reading the text.

The order of magnitude, so nobody has to guess: published text-only
fingerprinting (LLMmap, USENIX Security 2025) identifies **42 model versions at
over 95% accuracy within 8 interactions**, using nothing but the response
strings — no headers, no timing, no token counts. Passive stylometry, with no
chosen prompts at all, separates five major vendors at 95%+. Against that, a
field rewrite on the response body is not a weak defence; it is not a defence.
Of the twelve published attack families in that literature, exactly **one** —
reading an identifying field out of the response envelope — is defeated by
hiding response fields. The other eleven read the generated text, the timing, or
the token boundaries.

So the requirement is stated the way the top of this page states it: **the
platform does not hand the backing over**. Not: the org cannot find out.

### What IS masked

Real, and worth keeping — each of these is a place the vendor's name would
otherwise appear in an Appstrate surface for free:

| masked                     | where                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| backing model id           | `projectAliasedModel` nulls `modelId`; `swapResponseModelJson` rewrites `model` and `modelVersion` |
| provider id / display name | `projectAliasedModel` nulls `providerId` / `provider_name`                                         |
| endpoint hostname          | `projectAliasedModel` nulls `base_url`; the gateway originates the upstream call                   |
| rate card / context window | `projectAliasedModel` nulls `cost`, `contextWindow`, `maxTokens`                                   |
| protocol family on the DTO | `projectAliasedModel` nulls `apiShape` (but see the oracle below)                                  |
| provider error prose       | replaced wholesale by `syntheticAliasErrorBody` — never forwarded                                  |
| vendor response headers    | reduced to `LLM_PASSTHROUGH_RESPONSE_HEADERS`                                                      |
| vendor status codes        | projected by `projectAliasUpstreamStatus`, in the response and in its `Proxy-Status`               |

Two routes on `/api/models`, both reachable with `models:write` (an
admin/owner grant, or an API key minted with the scope), keep the same promise:

- **`PATCH /api/models/{id}` projects its response.** Without the projection, a
  no-op `PATCH {"enabled":true}` would answer with `providerId`,
  `provider_name`, `base_url`, `apiShape`, `contextWindow` and `cost`: the
  system-model refusal rejects env-declared models and says nothing about a
  DB-row alias. The asymmetry with `POST` is deliberate: a create response
  echoes a binding the operator has just sent, an update response would disclose
  one the caller never held.
- **`POST /api/models/{id}/test` refuses an alias** with a 400, before any
  fetch. A test issues a live `GET {realBaseUrl}/models` on the platform
  credential and returns `{ ok, latency, status }`: for an alias that is the
  backing's own round-trip time and upstream HTTP status, plus an unmetered
  spend of a platform credential. The dashboard hides the button for aliased
  rows to match.

### What is NOT masked

Ordered by how cheap the attack is. The first item needs no prompt at all.

1. **The `apiShape` route-family oracle — structural, pre-prompt, ~5 requests.**
   The gateway mounts one route per protocol family from `LLM_PROXY_ROUTES`
   (`packages/runner-pi/src/llm-proxy-routes.ts`) — `openai-completions`,
   `openai-responses`, `anthropic-messages`, `mistral-conversations`,
   `google-generative-ai`.
   `resolvePresetForOrg` (`apps/api/src/services/llm-proxy/core.ts`) rejects a preset whose real
   `apiShape` is not the route's, so posting the same alias id to each route in
   turn answers "wrong family" (400) on all but one. The 400's _message_ is
   masked for an alias — `LlmProxyModelApiMismatchError` deliberately omits
   `actual` — but masking the message does not mask the **signal**: 400-versus-
   proceed is itself the answer, and five families are separated in at most
   five requests (four, then inference by elimination). The repo's own
   `apps/api/test/integration/routes/llm-proxy.test.ts` asserts both halves of
   that oracle, one test apart, while believing it closed.
   `projectAliasedModel` nulling `apiShape` on the DTO does not touch it. **The
   permission required is `llm-proxy:call`, which is an ordinary
   organization-role grant** (members and guests,
   `apps/api/src/lib/permissions.ts`) — not an admin capability.

2. **Response body fields outside `model`.** `rewriteModelRealToAlias`
   (`packages/core/src/model-swap.ts`) rewrites keys literally named `model`
   and Google's `modelVersion`, at three fixed locations (top level, `message`,
   `response`). `modelVersion` becomes the alias whatever it says, since Google
   often answers a dated version of the id requested. Every other key
   in a 2xx body is forwarded verbatim, including ones that name the vendor
   outright by their own key name: OpenAI's `system_fingerprint` and
   `service_tier`, the `id` prefix (`chatcmpl-` vs Anthropic's `msg_`), and
   DeepSeek's top-level `prompt_cache_hit_tokens` — which the metering code
   already reads (`apps/api/src/services/llm-proxy/openai.ts`), so it is
   known to arrive. Google's `candidates` and `usageMetadata` are as telling.
   These are the cheap ones, and they are gifts: they identify the vendor with
   no statistics and no chosen prompts.

   Closing them is a **denylist over a set nobody can enumerate** — that set is
   a property of the vendors' live APIs, not of this source. It is worth
   trimming the known gifts anyway; it is not worth believing the trim is a
   boundary.

3. **SSE frame structure.** The gateway proxies the upstream stream. Anthropic
   emits `message_start` / `content_block_delta` / `message_delta`; the OpenAI
   families emit `chat.completion.chunk` objects with `choices[].delta`; Google
   emits `candidates[].content.parts`. The
   event names and the frame shape are the protocol, and they are not rewritten.
   This is a restatement of (1) that does not even need the probe requests.

4. **Inter-token timing.** Time-to-first-token and sustained inter-token latency
   are stable per backing at a given load. Nothing in the proxy path normalises
   them, and normalising them would mean buffering the stream, which is the
   feature.

5. **Tokenizer boundaries.** `usage.input` for a controlled probe string is a
   tokenizer fingerprint — a fixed probe tokenizes to a different integer under
   each vocabulary, and a handful of probes separates the families. The count is
   load-bearing for billing on this path exactly as it is for a run
   (see tier 2 below): it cannot be withheld.

6. **Stylometry and direct interrogation.** The caller can ask the model who it
   is, and can fingerprint refusal style, formatting tics, and system-prompt
   behaviour. This is item (1) of the LLMmap result and needs no platform
   surface at all.

Items 3–6 are the same irreducible tier as
"[Threat B in two tiers](#threat-b-in-two-tiers)" §Tier 2, reached through a
different door. The split in that section — _what the platform discloses_ versus
_what an observer can infer_ — is the right frame for Threat A too, and this
section is that frame applied to the gateway/dashboard caller.

### Market context

**No commercial LLM gateway claims vendor opacity.** OpenRouter, LiteLLM,
Portkey, Cloudflare AI Gateway, Kong, Braintrust, Vercel AI Gateway and AWS
Bedrock all disclose the upstream vendor — most of them advertise it as a
feature, because "you can see and choose the provider" is what a gateway sells.

The most instructive case is Bedrock, because AWS built the industry's most
complete normalisation layer and then documented its limit. The Converse API
works, in AWS's own description, by **dropping most model-native fields by
default** — and AWS then shipped `additionalModelResponseFieldPaths`, an escape
hatch that reads arbitrary JSON Pointers into the vendor's untouched native
response. The normalised view is a convenience, not a boundary, and the vendor's
own payload is still there behind it. That is the same shape as this design's
`model`-only rewrite, with a decade more engineering behind it.

Nobody sells this property. That is evidence about the property, not about the
competition.

### So what is alias masking FOR?

It is worth having. It is not worth misdescribing.

**Good for:**

- **Casual inspection.** The dashboard, the model picker and the run detail show
  `Appstrate Medium`, not `deepseek-chat`. The overwhelming majority of users
  never probe anything, and for them the abstraction simply holds.
- **Dashboard and API hygiene.** A vendor name does not appear in a payload a
  customer's own tooling stores, screenshots, or pastes into a ticket.
- **Not leaking a vendor name by accident.** The real value: a customer's logs,
  a run's error surface, an exported artefact — none of them acquire a vendor
  name because a field happened to ride along. The error-synthesis and header-
  allowlist work in this document is what buys that, and it buys it reliably.
- **Product framing.** Appstrate can re-point `appstrate-medium` at a different
  backing without breaking a caller's configuration. That is a real capability
  and it is independent of whether the old backing was identifiable.

**Not good for:**

- **Contractual or compliance non-disclosure.** If a customer contract, a
  subprocessor list, or a regulatory position depends on the vendor being
  unknowable to the customer, this mechanism does not provide it and no
  extension of it will. That has to be handled in the contract.
- **Defence against a motivated adversary.** An org member with `llm-proxy:call`
  and an afternoon identifies the backing. Assume any org that wants to know,
  knows.
- **Any security property.** Nothing in the platform's authorization or tenancy
  model may be built on the assumption that the backing is secret.

### Tracked: the `apiShape` oracle is not closed

Closing item (1) above is a **product-visible API change** and is deliberately
NOT shipped in the change that made this page honest. The two candidate designs,
what each breaks, and the recommendation are in the design note immediately
below. It is open work, not a decision already taken.

#### Design note — closing the route-family oracle (not implemented)

Two options, both real, neither free.

**Option 1 — refuse aliases on the vendor-shaped gateway routes.**
`resolvePresetForOrg` gains an alias check before the `apiShape` comparison and
rejects any aliased preset with a single neutral error, identically on every
route. Files: `apps/api/src/services/llm-proxy/core.ts` (the check),
`apps/api/src/openapi/paths/llm-proxy.ts` (document the refusal),
`apps/api/test/integration/routes/llm-proxy.test.ts` (the existing masking test
becomes a refusal test).

- Closes the oracle completely: every route answers the same thing, so there is
  no signal to difference.
- **Breaks**: aliased models stop working through `/api/llm-proxy/*` entirely —
  the direct API path, `appstrate run` against a remote instance, and the
  GitHub Action. A run's loop is served by the same core on
  `/internal/llm-proxy/*`, so the check has to leave that mount out or runs lose
  aliases too. That is a capability removal, not a hardening.

**Option 2 — serve one closed client dialect on the gateway.** Mount a single
alias route speaking `pi-messages` — pi-ai's own vendor-neutral protocol, a
closed event union, not a `ModelApiShape` — and refuse aliases on the
vendor-shaped routes.
Files: `apps/api/src/routes/llm-proxy.ts` (mount), a new gateway-side
`pi-messages` backend that terminates the call and re-originates it against
the backing, plus the same three files as Option 1.

- Closes the oracle **and** items (2) and (3): a closed event union carries no
  vendor vocabulary and no vendor frame shape, by construction rather than by
  denylist.
- **Breaks**: every existing gateway caller of an aliased model must change
  protocol — they currently speak the backing's own dialect and would have to
  speak `pi-messages`.
- Leaves items (4)–(6) untouched, as any design does.

**Recommendation: Option 2, staged** — mount the `pi-messages` alias route
first, migrate callers, and only then refuse aliases on the vendor-shaped
routes, so the capability is never absent.

**Do not do either one silently.** Both change what an existing API caller can
do, so both need the API-versioning and deprecation path, not a patch release.

Until then, this page says the oracle is open, because it is.

## Threat B in two tiers

Collapsing these two is what made the requirement unwritable in the first
place, because they are different kinds of claim. The first is a property of
this codebase, enumerable from its source. The second is a property of talking
to a language model at all, and no plumbing anywhere touches it.

### Tier 1 — what the platform discloses

An aliased run's loop is the platform process itself (§ The run path). What it
holds of the backing — the dialect its Pi model is built with, the real model id
the LLM proxy swaps in — stays in that process. What leaves it toward the run:

| what                             | where                                                          | effect                                           |
| -------------------------------- | -------------------------------------------------------------- | ------------------------------------------------ |
| the alias id                     | `runs.model_id` (`run-pipeline.ts`), the model the run records | the public alias the caller already chose        |
| the response body the loop reads | the LLM proxy's answer, `model` rewritten to the alias         | the same residuals as Threat A items (2) and (3) |

A sandbox's launch spec carries nothing of the model: no id, provider, dialect, limit or credential.
Agent-written code runs in a runner the sidecar starts, and reaches the model
only through what the model writes.

### Tier 2 — what an observer can infer (irreducible)

None of the following is closed, and none of it will be. An organization
running an agent controls the agent's prompt, its tools and the code it runs, so
it can measure the model itself.

- **Ask it.** An agent can simply ask the model who it is. It can also
  fingerprint the shape of a refusal, the house style of a system-prompt
  leak attempt, or the tics of a long generation.
- **Time it.** Time-to-first-token and sustained throughput are stable enough
  per backing, at a given load, to separate candidates.
- **Count its tokens.** This is the one that is easy to miss, because it looks
  like accounting rather than identity. Every call reports its `usage`, and
  `usage.input` for a controlled prompt _is_ a tokenizer
  fingerprint: a fixed probe string tokenizes to a different integer under each
  vocabulary, and a handful of probes separates the families outright. Nothing
  here touches it, and nothing should: the count is load-bearing
  on both sides of the boundary — the loop sizes its next compaction from
  it, and the platform prices `llm_usage.cost_usd` from it. Withholding it
  would break compaction and billing to buy an inference the org can also get by
  asking the model to count.
- **Read the limits.** The context window and output limit are the backing's
  real numbers: the loop compacts by them and a sandbox's sidecar receives
  them, so a pair can be looked up in a public catalog. It
  narrows the candidate set. It does not close it, and it tells an observer
  nothing the token counts above do not already.
- **Read the modality vector.** The read projection publishes it on purpose,
  and it narrows the set too.

That is the honest boundary this page opened with, and it is the reason the
requirement is stated the way it is: the platform does not disclose the backing.
It cannot make an organization unable to find out.
