# Changelog

All notable changes to `@appstrate/core` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `@appstrate/core/agent-message` (new subpath): the message a person gives an agent for one run, a text, files, or both. `readAgentMessage` reads what an agent's manifest declares in `_meta["dev.appstrate/interaction"].message` (`AgentMessageDeclaration`: `required`, `attachments`), `null` when it takes none. `findInvalidInteractionMeta` is the write rule of that extension, and `findUnknownInteractionMembers` lists the members this version does not read. `launchMessageSchema` (`LaunchMessage`) is what a launch brings, `RecordedMessage` (`RecordedMessageFile`) what a run records, `ReportedMessage` a line of the history an application reports. `isBlankMessage` tells a message that says nothing, `judgeMessage` why an agent cannot be given one (`AgentMessageRefusal`), and `AGENT_MESSAGE_MAX_BYTES` bounds its text and the reported history together (#2964).
- `@appstrate/core/transcript` exports `fitConversationEntry`: the size rule of a stored entry of a conversation with the assistant. The texts of its `user` entry are never cut; the rest is fitted as `fitTranscriptEntry` does (#2964).
- `@appstrate/core/storage` exports `UPLOAD_LIFETIME_SECONDS`: how long a staged upload serves until a launch takes it (#2964).
- `formatErrorStack` (`@appstrate/core/errors`): the stack of an error for a log, a failed query's without its parameters. `FAILED_QUERY` is what Drizzle's message for one opens on.
- `createLogger` (`@appstrate/core/logger`) takes an optional second argument, where the lines go; stdout without it.
- `@appstrate/core/mcp-result-file` (new subpath): the file a remote MCP tool answers as base64 inside its JSON, at the paths an integration declares in `_meta["dev.appstrate/files"]`. `resultFileTools` reads the declaration (`ResultFilePaths` per tool), `findInvalidFilesMeta` is its write rule, `embedResultFile` turns the answer into an embedded resource. `IntegrationSpawnSpec` (`@appstrate/core/sidecar-types`) gains the optional `resultFiles`.
- `@appstrate/core/naming` exports `toWellFormedName`: a name `encodeURIComponent` takes, its unpaired surrogates replaced.
- `SchemaWrapper` (`@appstrate/core/form`) takes `message_field`, the property that holds what a person says to the agent, and `mapAfpsToRjsf` gives it a `textarea` when it is a plain string (#2903).
- `@appstrate/core/run-branch` (new subpath): `branchEnd`, the run a branch ends on when several runs continue the same one, which the chat and the Journal of a run both follow (#2892).
- `@appstrate/core/transcript` exports `PROPOSAL_ANSWERED_REASON`: the `reason` of the `reprompt` step a chat turn opens on when the platform starts it because the person answered a change of settings their assistant proposed (#2884).
- `@appstrate/core/integration` exports `platformOwnName`: the platform's own name of a tool, given that name or the exposed one that `platformToolName` builds; another integration's tool keeps its whole name (#2884).
- `integrationManifestSchema` (`@appstrate/core/integration`) accepts `delivery.http.in: "query"` on an `api_key` or `custom` auth (#2867). It refuses it on `oauth2` and `basic`, and `cookie` everywhere, with a message that gives the header to write instead. `AUTH_TYPE_HTTP_PLACEMENTS` lists the placements of each auth type; `httpPlacementRefusal` gives that message for an unvalidated block (`UNKNOWN_HTTP_PLACEMENT` for a placement that does not exist). The published `schema/integration.schema.json` offers `header` and `query` only.
- `RunStatus`, `runStatusValues`, `TerminalRunStatus` and `terminalRunStatusValues` (`@appstrate/core/run-status`) gain `input_required`: the run ended on a question to the person, neither a success nor a failure. A `Record` keyed on the statuses needs the new key. `reportedRunStatusValues` and `ReportedRunStatus` are those a runner outside the platform may report, without it (#2865).
- `missingRequiredFields` (`@appstrate/core/input-resolution`), read off an agent's detail (`AgentLaunchInput`): the required fields that still have no value, those the caller can fill apart from those the space locks (#2865, #2945).
- `QUESTION_ABANDONED` (`@appstrate/core/run-status`): the `error` of a run whose question was abandoned, which ends it `cancelled` (#2865).
- `QUESTION_LOST` (`@appstrate/core/run-status`): the `error` of a run whose question could not be recorded, which ends it `failed` (#2931).
- `@appstrate/core/transcript` gains the step type `question_asked` (`questionAskedStepDataSchema`, `QuestionAskedStepData`), which the platform records as a run ends on a question: the entry and the id of the call that asks it. `questionAsked` reads the question (`Question`) it names among a run's entries, `questionAt` that of a named call. A question call no such step names was never asked (#2931).
- `projectStartRunPayload` (`@appstrate/core/start-run-client`) gives `question: { questions, how_to_answer }` for a run that ended on a question, from the run's `question.asked`. `START_RUN_HOW_TO_ANSWER` is the sentence, for the model that launched the run; `START_RUN_NOT_YOURS_TO_ANSWER` takes its place when the run's `question` says that its reader may not answer (#2865).
- `saysSomething` (`@appstrate/core/start-run-client`): whether an argument a model wrote says anything; one filled with nothing counts as left out (#2865).
- `start_run` takes `message`, what is said to the agent: a `text`, `files` or both. `shapeStartRun` (`@appstrate/core/start-run-client`) carries it on a `StartRunRequest` of any kind; beside `previous_response_id` it answers a run that asked (#2964).
- `shapeStartRun` (`@appstrate/core/start-run-client`) takes `kind: "answer"`, which `StartRunRequest` gains: `previous_response_id` and `answer`, launched through `answerRun` (#2865).
- `StartRunClientOptions` (`@appstrate/core/start-run-client`) takes `launched`, the run of the call when it was launched before the call was made: `startRunSteps` follows it and launches nothing (#2865).
- `readQuestionReply` (`@appstrate/core/question`) reads a `QuestionReply` a model or an application wrote: the object, its JSON, or a text that answers a single question. `QUESTION_REPLY_FORMS` names these forms for a refusal (#2865).
- A user message of `@appstrate/core/transcript` takes an `agent_answer` part (`AgentAnswerPart`): the reply to an agent the conversation launched, with its questions and its name. `answeredAgentShape` (`@appstrate/core/question`) is its fields (#2865).
- `@appstrate/core/model-generation` exports `chosenModel` and `ModelChoice`: the model and the settings a chat message takes of the conversation's choice, else of the assistant's, as the server and the model picker both read them (#2863).
- `RunStatusChangeParams` (`@appstrate/core/module`) gains the optional `messageSessionId`: the conversation the run is a message of. A consumer that tells anyone of runs leaves such a run out (#2863).
- A user message of `@appstrate/core/transcript` takes a `platform` part (`PlatformPart`), what the platform tells the model before the person's words, and a `reprompt` step the same under `REPROMPT_PLATFORM_KEY`: read with `platformPartOf`, written for the model by `platformPartText` and `platformBlock`, never served (#2863).
- `@appstrate/core/mcp-presentation` exports `memoryChangeSchema` and `MemoryChange`: what a call of a memory tool wrote, recorded beside its response (#2863).
- `@appstrate/core/chat-contract` exports `ChatSendBody`, what `POST /api/orgs/:orgId/chat` takes, and `ChatConversationState`, what a conversation's messages and runs say of it; `@appstrate/core/chat-message` exports `SubmittedChatMessage` (#2863).
- `@appstrate/core/chat-contract` exports `AgentConversationState`, what the last message of a conversation with an agent says of it: its run number, whether it is going, whether it is unread, and the agent. `PlatformServices.chatMessages.agentConversationStates` (`@appstrate/core/module`) answers it by that run (#2945).
- `@appstrate/core/question` (new subpath): a question an agent asks the person its run acts for. `ASK_USER_TOOL_NAME`, `askedQuestions` (`AskedQuestion`) reads its call, `questionReplySchema` (`QuestionReply`, `QuestionAnswer`, `ANSWER_TEXT_MAX_CHARS`) what is answered, `questionReplyShape` its fields for a body that takes others, `chatQuestionReplySchema` (`ChatQuestionReply`) the same with `runId`, the run that asked, as the chat takes it, `questionOutcome` (`QuestionOutcome`) what the transcript keeps of it. A `tool_call` part of `@appstrate/core/transcript` takes `question: true`, and `QUESTION_ANSWERED_REASON` is the `reprompt` step after an answer (#2863, #2865).
- `@appstrate/core/chat-contract` exports `ChatPath`, the path of a conversation on screen, and `MessageVersions`, those of its messages that have several; `ChatSendBody` takes `answer`, `replaces_turn_id` and `head_turn_id`, its `message` is optional, and `TranscriptStreamFrame` of `@appstrate/core/transcript` gains `path_changed` (#2863).
- `@appstrate/core/integration` exports `APPSTRATE_TOOL_NAMES`, `AppstrateToolName` and `isAppstrateToolName`: the tools of `@appstrate/platform` that act in Appstrate as the person a run serves (#2863).
- `@appstrate/core/assistant-limits` (new subpath): `MAX_INSTRUCTIONS`, `MAX_SKILLS` and `MAX_MEMORY_CONTENT`, what a person's assistant holds at most (#2863).
- `@appstrate/core/connect-offer` (new subpath): the redaction of the connect links in a platform tool's result and the offers read from it: `splitConnectPayload`, `splitJsonText`, `offerScopeOf`, `isConnectOperation`, `connectPackageIdOf`, `mergeConnectOffers`, `datedConnectOffers`, `readConnectOffers`, `REDACTED_CONNECT_LINK`, `ConnectOffer`, `OfferScope`. `redactMcpResult` (`RedactedMcpResult`) takes the words that replace a link: `RUN_REDACTED_CONNECT_LINK` for a run, which has nobody to give one to (#2863).
- `@appstrate/core/mcp-spaces` exports `disclosedSpaces`: the spaces a platform tool's result alone tells it read (#2863).
- `@appstrate/core/start-run-client` exports `StartRunArgument`, the name of an argument of `start_run` (#2863).
- `@appstrate/core/model-quota` (new subpath): `readExhaustedQuota` reads a model provider's reply into an `ExhaustedQuota` (`until`, `scope`), or `null` for a throttle that passes by itself. `namedQuotaScope` gives the `QuotaScope` (`connection`, `model`) that a provider's `error` object names, from the codes of `QUOTA_ERROR_CODES` (#1899).
- `MODEL_ERROR_REASONS` and `ModelErrorReason` (`@appstrate/core/model-error`) gain `quota_exhausted`, beside an unchanged category: the failure's text carries a code of `QUOTA_ERROR_CODES`, a 402, or the agent SDK's own sentence for a wait it refuses or for ChatGPT's usage limit. A `Record` keyed on the reasons needs the new key (#1899).
- `@appstrate/core/file-uri` exports `strippedDataUri`, what a run's stored input holds in place of a file sent as an inline `data:` URI, and `strippedDataUriName`, the file's name read back from it.
- `@appstrate/core/storable-text` (new subpath): `isStorableText`, whether PostgreSQL stores a text (no NUL, no unpaired surrogate), `unstorableTextErrors`, one field error per text of a JSON value that it does not, and `UNSTORABLE_TEXT_MESSAGE`, their message.
- `readJsonBody` (`@appstrate/core/request-body`) takes `asReceived`: the top-level fields whose text the route takes as sent.
- `@appstrate/core/client-tools` (new subpath): `clientToolSchema` and `ClientTool`, a tool the application calling an agent declares and executes itself (#2839).
- `RUN_OWN_TOOLS` of `@appstrate/core/integration` is exported: the names of the tools of a run itself (#2839).
- A `tool_call_response` part of `@appstrate/core/transcript` takes `name`, its tool's: set on the result of a client tool, whose call is in the transcript of the run before (#2839).
- A `tool_call` part of `@appstrate/core/transcript` takes `client: true`: the tool is the calling application's. Of a run that succeeded, such a call with no response was handed over to it (#2839).
- `@appstrate/core/form` exports the rule of what a file field takes, which the launch form and the message boxes share: `fileFieldLimits` (`FileFieldLimits`: `multiple`, `accept`, `maxSize`, `maxFiles`), `fileMatchesAccept` (an HTML `accept` attribute) and `fileRefusal` (`type` or `size`).
- `MODEL_API_SHAPES` and `ModelApiShape` (`@appstrate/core/sidecar-types`) gain `google-generative-ai`, Gemini's wire: its URL names the model, its body does not. A `Record` keyed on the shapes needs the new key.
- `AuthResolution` (`@appstrate/core/module`) gains the optional `expiresAt`: when the credential an auth strategy verified stops authenticating on its own. The answer a run holds open ends then.
- `@appstrate/core/retry-after` exports `retryAfterSeconds`: a `Retry-After` header, delay-seconds or HTTP-date, in whole seconds, at most a day or the `maxSeconds` its caller gives.
- `@appstrate/core/skill-uri` exports `isModelInvocable`: whether a skill's front matter lets the model pick it by itself, which `disable-model-invocation: true` forbids (#2763).
- `@appstrate/core/integration` exports `apiCallGrant`: what a tool selection gets of an `api_call`/`api_upload` pair once names are blocked or hidden (`call`, `upload`, and the `lost` names). `selectedApiCallConfigs`, `hiddenToolNames` and `scopesContributedByTools` read it.
- `@appstrate/core/list-query` exports `parseStrictQuery`: a request's query read through a strict Zod object, an unknown parameter or an invalid value being one 400 `invalid_request` naming it.
- `@appstrate/core/start-run-client` exports `withLaunchWarnings`: puts a launch's `warnings` on a `start_run` payload, always as an array.
- `@appstrate/core/platform-types` exports `SANDBOX_ID_RE`, `assertSandboxId` and `assertSandboxStartSpec`: the checks every sandbox backend applies to a start spec.
- `@appstrate/core/skill-uri` exports `SKILL_ARCHIVE_MAX_SKILLS`, the skills one archive request of the package API names at most, and `@appstrate/core/skill-address` exports `skillDirectory`, the directory of a skill below its space, where that archive holds its files.
- `@appstrate/core/start-run-client` exports `shapeStartRun` (checks a `start_run` call's arguments and shapes its launch as a `StartRunRequest`, sending nothing; `childRun: true` shapes a child run's inline manifest, given neither a default `output` schema nor `@appstrate/platform`, `callerArguments` names the arguments the caller's own tool declares besides), which `launchStartRun` uses, and `takeStartRunWait` (takes `wait` off a call's arguments, refusing anything but a whole number of seconds). `truncateStartRunPayload` takes an optional second argument, how the reader of the payload reads the rest of a result.
- `projectStartRunPayload` (`@appstrate/core/start-run-client`) gives `result: { message }` from the run's `final_message` when the run has no `result`.
- `@appstrate/core/start-run-client` exports `CHILD_RUN_CALL`: the least a run gives its `start_run` to launch a child, as JSON text.
- `@appstrate/core/start-run-client` exports `START_RUN_CHAT_RESUME`: what a `done:false` result of `start_run` asks of the chat's model.
- `start_run` takes `previous_response_id`, the finished run to continue (`previousResponseId` on `StartRunRequest`): one of the same agent, or an inline run for `kind: "inline"`, whose body carries it too (`InlineRunBody`, `@appstrate/core/platform-types`). `@appstrate/core/start-run-client` exports `continueRunRule`, when a model passes it.
- `TEXT_SHAPED_MEDIA_TYPES` (`@appstrate/core/mime`) gains `application/x-sql`.
- `@appstrate/core/run-status` exports `CANCELLED_BY_USER`: the `error` of a run a member cancelled, which tells it from a child run its parent run cancelled.
- `TRANSCRIPT_STEP_TYPES` (`@appstrate/core/transcript`) gains `child_run_ended`: runs the run launched with `start_run` ended, and its model was told.
- `TRANSCRIPT_STEP_TYPES` gains `child_run_alert`: a run the run launched still runs, and its model was told that it is silent or almost out of time (#2775). A `Record` keyed on the step types needs the new key.
- `@appstrate/core/transcript` exports `RUNS_ENDED_REASON`: the `reason` of the `reprompt` step a chat turn opens on when the platform starts it because runs the conversation launched ended.
- `@appstrate/core/sidecar-types` exports `SIDECAR_CALLING_RUN_HEADER`, which names the run a request to the sidecar's `/mcp` or `/calls/flush` is made for, by that run's token, when several runs share the sandbox, and `SIDECAR_TOOL_RESULT_MAX_BYTES` (2 MiB), what one tool result weighs at most on the sidecar's `/mcp`.
- `integrationCallRecordSchema` (`@appstrate/core/sidecar-types`) accepts what a local MCP server's call was, `tool` (`name`, `error`), and the outcome `cancelled`, a call its caller stopped. `observedToolNameSchema` refuses a name holding a NUL character, which Postgres cannot store.
- `@appstrate/core/integration` exports `connectToolName` (the login tool of an auth: `connect._meta["dev.appstrate/connect"].tool`, else `connect.tool.name`), which `getConnectToolNames` now reads, `findInvalidConnectMeta` (the unknown keys and wrong types of that `_meta` block, refused on write) and `findUnsupportedRemoteTransport` (the `sse` transport, refused on write).
- `RUN_LAUNCH_WARNING_CODES` (`@appstrate/core/integration`) gains `integration_transport_unsupported`: a declared integration uses the SSE transport.
- `shapeStartRun` and `launchStartRun` (`@appstrate/core/start-run-client`) accept the `start_run` arguments `modelId` and `reasoning_level`, sent as `modelId` and `generation.reasoning_level` and carried by `StartRunRequest` as `modelId` and `generation`. A `modelId` was refused as an unknown argument. The `inlineRunModel` option, the user's choice, wins: an inline call naming another model or level is refused.
- `RUN_LAUNCH_WARNING_CODES` gains `timeout_capped` (`field: timeout`): the agent's `timeout` is above the deployment's ceiling, so the run ends earlier.
- An `unknown_tool` error of `validateAgentIntegrationScopes` lists the tools the integration exposes, and says of `publish_file`, `output` and `read_resource` that no manifest selects them. `validateManifest` says where a dependency's options go when they stand in place of its version range.
- `@appstrate/core/integration`: `excess_scopes` joins `CONNECTION_RESOLUTION_ERROR_CODES` (so `MISSING_INTEGRATION_CONNECTION_CODES` and `READINESS_ERROR_CODES`) and `CONNECT_FLOW_CODES`, and `ConnectionResolutionError` gains `extraScopes`; `ResolutionFieldError` (`@appstrate/core/api-errors`) gains `extra_scopes`. `ConnectionCandidate` gains `extraScopes`, and `candidate_connections[]` items `extra_scopes`, both required. A `Record` keyed on those unions needs the new key (#2744).
- `@appstrate/core/api-access` (new subpath) exports an agent's limit on `api_call`, `integrations_configuration.<id>._meta["dev.appstrate/api"]`: `API_METHODS`, `apiAccessSchema`, `ApiAccess`, `apiAccessValue`, `readApiAccess`, `apiMethodAllowed`, `apiUrlAllowed`, `describeApiAccess`, `apiUploadProtocolsAllowed` and `narrowApiCallSchema`, plus what would take a call past the limit: `METHOD_OVERRIDE_HEADERS`, `URL_OVERRIDE_HEADERS`, `apiOverrideHeader` and `apiUrlNamesMethod` (a `_method` query key, refused by `apiUrlAllowed` under a `methods` limit). `ManifestIntegrationEntry` (`@appstrate/core/dependencies`) gains `api_access`, which `writeManifestIntegrations` removes when undefined, and the agent manifest schema refuses a malformed limit. `ApiCallSpec` (`@appstrate/core/sidecar-types`) gains `apiAccess`.
- `@appstrate/core/integration` exports `judgesExtraScopes` (whether an auth's scope catalog can tell a broader grant), `isIdentityScope` (the OIDC sign-in scopes and Google's `userinfo.email` / `userinfo.profile` aliases) and `scopesUnrequested`: the granted OAuth scopes nobody requested, identity scopes aside. `IntegrationConnectCompletion` (`@appstrate/core/connect-handshake`) gains `scopesUnrequested`.
- `@appstrate/core/sandbox-egress` exports `SANDBOX_EGRESS_MODES` (`open`, `closed`) and `SandboxEgress`: the values of the operator's ceiling on the network of the code an agent runs in its sandbox (`SANDBOX_EGRESS`).
- `@appstrate/core/platform-types` exports the sandbox backend contract: `SandboxBackend` (six members: `initialize`, `shutdown`, `cleanupOrphans`, `startSandbox`, which resolves to the HTTP URL of the sidecar's control port, `stopSandbox`, idempotent, and `listSandboxes`, the ids of the sandboxes the backend currently runs, whoever started them, from which the platform stops those of its finished runs), `SandboxStartSpec` (`id`, `sidecar`, `workspace`, `resources`, `maxLifetimeSeconds`), `SandboxHandle` (`id`, `controlUrl`), `SandboxCleanupReport` (`sandboxes`, `workspaces`), `SandboxResourceCapabilities` (`semantics`, `maxCpu`, `writableRootTmpfsPercent`) and `SandboxBackendRegistration` (`resources`, `appliesWorkspaceTmpfsCap`, `create`). **BREAKING** for a backend module written against an earlier draft of this contract: it must implement `listSandboxes`.
- `AppstrateModule` (`@appstrate/core/module`) accepts `sandboxBackends()`: the sandbox backends a module contributes, keyed by backend id; a duplicate id is a fatal boot error.
- `@appstrate/core/integration` exports `RUNNER_META_KEY` (`dev.appstrate/runner`), `providesWorkspace` (an integration whose manifest declares a workspace mount under `dev.appstrate/workspace` and a sized runner, `_meta["dev.appstrate/runner"].sized: true`: it gives the run its workspace machine) and `isPartOfRun` (runtime-bound, or `providesWorkspace`: active in every space without a placement row and not switchable).
- `@appstrate/core/integration` exports `RUN_LAUNCH_WARNING_CODES` and `RunLaunchWarningCode`: the launch `warnings[]` codes about the run rather than an integration's connections: `skill_scripts_need_sandbox` (`field: skills.<id>`) and `skills_fill_context` (`field: skills`), the skills loaded in the system prompt take more than a quarter of the model's context window.
- The agent manifest schema accepts `skills_configuration` (AFPS §4.5, `@afps-spec/schema` `^0.15.0`) and refuses a key that names no declared skill.
- `@appstrate/core/dependencies` exports `parseManifestSkills`, `writeManifestSkills` and `ManifestSkillEntry` (`id`, `version`, `on_demand`): the skills an agent manifest declares, their range in `dependencies.skills` and their option in `skills_configuration`. `writeManifestSkills` writes `on_demand` only when true and keeps the stored keys it does not model. `writeManifestIntegrations` no longer creates an empty `dependencies` for an empty list, and replaces `dependencies` instead of editing it in place.
- `@appstrate/core/token-budget` exports `estimateTokens` (the offline token estimate of a text) and `CHARS_PER_TOKEN` (3.5), the ratio it uses.
- `@appstrate/core/sidecar-types` exports `REMOTE_INTEGRATION_CONNECT_DEADLINE_MS`: how long a run's remote integration may take to connect and list its tools in the platform's run loop.
- `@appstrate/core/sidecar-types` exports `isDeadOAuthCredentialStatus`: which failure of the platform's OAuth token endpoint means the credential is dead, as the platform's own run loop classifies it.
- `@appstrate/core/sidecar-types` exports the contract of the sidecar's control port, the platform's only way into a sandbox: `SIDECAR_LONG_POLL_MAX_MS` (the longest `wait_ms` its long-poll routes honour); `GET /integrations?wait_ms=` as `SidecarIntegrationsReport`, `SidecarIntegrationReport`, `SIDECAR_INTEGRATION_STATES` / `SidecarIntegrationState` (`starting`, `ready`, `failed`) and `sidecarIntegrationsReportSchema`; `GET /connect/result?wait_ms=` as `SidecarConnectResult` and `sidecarConnectResultSchema`; the workspace gateway as `WORKSPACE_GATEWAY_LIMITS` (`fileMaxBytes`, `pathMaxBytes`, `segmentMaxBytes`, `maxDepth`, `listMaxEntries`, `listMaxMillis` — a listing's time bound —, `listsMax` and `transfersMax` — the listings and the file transfers in flight), `WorkspaceListEntry`, `WorkspaceListResponse` (`GET /workspace/list`) and `WorkspaceWriteResponse` (`PUT /workspace/file`); and `sidecarContainerName`, the container name of a run's sidecar.
- `SidecarLaunchSpec` (`@appstrate/core/sidecar-types`) gains `workspace` (`SidecarWorkspace`, `sidecarWorkspaceSchema`: how the gateway reaches the run's workspace), `runnerResources` (`SidecarRunnerResources`, `sidecarRunnerResourcesSchema`: the run size the sized runner gets), `namespaces` and `maxLifetimeSeconds`, carried by `SIDECAR_WORKSPACE_ENV`, `SIDECAR_RUNNER_RESOURCES_ENV`, `SIDECAR_NAMESPACES_ENV` and `SIDECAR_MAX_LIFETIME_ENV`. `RUNNER_USER` is the user every runner image runs as, and `SIDECAR_WORKSPACE_PIN_PATH` where a sidecar container keeps the workspace volume mounted, read-only, for the sandbox's life.
- `@appstrate/core/sidecar-types` exports the workspace gateway's answers as schemas, so the gateway and the platform read one description: `workspaceListEntrySchema`, `workspaceListResponseSchema` (`GET /workspace/list`), `workspaceWriteResponseSchema` (`PUT /workspace/file`), and `workspaceGatewayFailureSchema` with `WORKSPACE_GATEWAY_ERROR_CODES`, `WorkspaceGatewayErrorCode` and `WorkspaceGatewayFailure` (a failure's `error` code and optional `message`). `WorkspaceListEntry`, `WorkspaceListResponse` and `WorkspaceWriteResponse` are their inferred types.
- `@appstrate/core/mcp-server` exports `RUNNER_BUNDLE_PATH` (`/bundle`) and `RUNNER_CA_PATH` (`/tmp/appstrate-ca.pem`), where the sidecar writes a runner's code and the run CA; `pathsOverlap` (two absolute paths are equal or one holds the other); and `workspaceMountCollision` (the system path or written path a workspace mount equals, holds or sits under, or `null`). `@appstrate/core/integration` exports `findWorkspaceMountCollisions`, the write-path rule refusing an integration manifest whose workspace mount collides with one of them or with a `delivery.files` path.
- `@appstrate/core/integration` exports `declaresSizedRunner` (the runner asks for the run's size, `_meta["dev.appstrate/runner"].sized`) and `requestsProxyNetwork` (the runner asks for outbound access through a forward proxy of its own, `_meta["dev.appstrate/runner"].network: "proxy"`).
- `@appstrate/core/integration` exports what a `local` integration's manifest declares of its server's tools (#2725): `LocalServerCatalogTool` (an entry of `source.server.tools`, with its `input_schema` when that is a JSON object; `getLocalServerTools` answers this type, its `input_schema` left out otherwise), `DeclaredLocalTool` and `getDeclaredLocalToolDefinitions` (the catalog as the tool definitions the server's `tools/list` would answer, or `null` unless the catalog is not empty and every entry declares an `input_schema`), and two build rules: `findInvalidLocalToolSchemas` (an `input_schema` that is not a JSON object) and `findPartlyDeclaredToolSchemas` (a catalog that declares `input_schema` on some of its tools only).
- `UNAVAILABLE_TOOL_REASONS` (`@appstrate/core/sidecar-types`) gains `invalid_definition`: a selected tool the server listed with a definition a run cannot serve. A `Record<UnavailableToolReason, …>` needs the new key (#2722).
- `@appstrate/core/mcp-result` exports `mirrorStructuredContent`: a tool result carrying a `structuredContent` and no `content` gets one text block holding its JSON, the `structuredContent` kept (#2722).
- `@appstrate/core/dashboard-addresses` exports `chatConversationRest` (`chat/<conversation>`, what follows the space segment) and `chatConversationPath` (`/o/<org>/s/<space>/chat/<conversation>`, the space being the conversation's origin space or `all`): a conversation's page, for a server that writes its address where no browser builds it.
- `@appstrate/core/realtime-url` exports `realtimeTranscriptUrl`: the URL of a transcript's stream, `/api/realtime/transcript`, for a run (`{ runId, orgId, spaceId }`) or a conversation (`{ chatSessionId, orgId }`), with the position to resume `after` and a role preview in the query.
- `@appstrate/core/chat-message` exports `submittedChatMessageSchema`: the one user message a person sends to a conversation, whose earlier messages are the server's transcript, never resent. It takes 200 parts at most, and bounds no text: the platform refuses a message past `AGENT_MESSAGE_MAX_BYTES` (#2964).
- `@appstrate/core/realtime-url` exports `realtimeOrgUrl({ orgId, channels?, viewAs? })`: the URL of an organization's realtime stream, `/api/orgs/{orgId}/realtime`, with the channels and a role preview in the query.
- `SseFrame` (`@appstrate/core/sse`) gains an optional `retry`: the reconnection delay in milliseconds a frame's `retry:` field asks for, set by `parseSseFrames` only when the field holds ASCII digits alone (any other value is ignored, as WHATWG specifies). Frames without the field are unchanged.
- `@appstrate/core/dashboard-addresses` (new subpath) exports the space segment (`ALL_SPACES`, `"all"`; the `SpaceId` and `StudioSpace` types; `isSpaceId`, `parseStudioSpace`), the prefixes `orgPrefix` (`/o/<org>`) and `spacePrefix` (`/o/<org>/s/<space>`), `ORG_SETTINGS_SECTIONS` (the organization settings pages, `as const`) with its `OrgSettingsSection` type, `orgSettingsPath` (`/o/<org>/settings/<section>`), `runRest` (`agents/<package>/runs/<run>`, what follows the space segment) and `runPath` (`/o/<org>/s/<space>/agents/<package>/runs/<run>`, the space being a space id or `all`): the dashboard addresses a server writes where no browser builds them (a payment page's return URL, an email's link, a link persisted in a chat transcript), and the pieces the web app's address grammar imports so both write the same pages. `<org>` is an organization's slug or its id: the dashboard opens either and shows the slug, and a link a server stores or sends names the id, which a rename of the slug does not break.
- `_meta["dev.appstrate/oauth"]` of an oauth2 auth accepts `new_connection_params`, a map of strings read through `getAppstrateOAuthMeta`: the authorize parameters a platform sends when the flow creates a connection and never on a reconnect (for example `{ "prompt": "select_account" }`).
- `@appstrate/core/permissions` gains the permission resource `org-agents` (`configure`), the right to edit an agent's organization-level settings (`PATCH /api/org-packages/{scope}/{name}/settings`): owner and admin only, never granted to an API key, as `org-integrations:configure` is.
- `compileCached` (`@appstrate/core/schema-validation`) takes `{ coerceTypes: false }`: a validator that judges the values as they are, cached beside the one that coerces, still the default (#2850).
- `@appstrate/core/validation` reads the input field that holds what a person says to an agent, `_meta["dev.appstrate/interaction"].message_field` (`AGENT_INTERACTION_META_KEY`): `readAgentMessageField`, `null` when the manifest names none or a field its input does not declare, and `findUndeclaredMessageField`, what a path that writes a manifest refuses. `AGENT_READ_META_KEYS` lists the key (#2850, #2865).
- **BREAKING** — `meContextSchema` (`@appstrate/core/me-context`) requires `message_field` (`string | null`) on each agent entry: the input field that holds what a person says to the agent (#2865).
- **BREAKING** — `meContextSchema` (`@appstrate/core/me-context`) requires `message` (`{ required, attachments }`, or `null`) on each agent entry: the message the agent takes (#2964).
- `@appstrate/core/validation` exports `AGENT_READ_META_KEYS`: the `_meta["dev.appstrate/*"]` keys of an agent manifest the platform reads; an import warns on any other key of that namespace.
- The presentation subject of an MCP result (`@appstrate/core/mcp-presentation`) gains an optional `icon`: its manifest `icon` token (for example `lucide:mail`), for a client that draws tokens itself.
- `APPEARANCE_COLORS` (`@appstrate/core/appearance`) gains `transparent`: an explicit colour that draws the icon, emoji or image with no tile colour behind it. `derivedColor` never picks it (nor `neutral`), so every derived hue is unchanged.
- `@appstrate/core/integration` exports `toolKind(annotations)` and `ToolKind`: whether a tool's MCP `ToolAnnotations` claim it reads (`readOnlyHint` and not `destructiveHint`), writes (`destructiveHint: false`) or is destructive (anything else, the MCP defaults).
- `@appstrate/core/integration` exports `INTEGRATION_SOURCE_KINDS` and `IntegrationSourceKind`: the kinds of an integration's `source.kind` (`remote`, `local`, `none`), the one definition `meContextSchema` reads.
- `@appstrate/core/integration` exports `selectsPlatformLog`: whether an agent's integration entries reach the `log` tool of `@appstrate/platform` (declared with no `tools` selection, `*`, or a selection naming `log`), the only way an agent writes its own progress entries (its messages and tool calls are journaled regardless).
- `meContextSchema` (`@appstrate/core/me-context`) gains `unauthenticated_integrations`: the integrations active in the space that declare no auths (AFPS §7.2), in the `{ data, truncated, total }` envelope, each with `integration_package_id`, `name`, `source_kind`, `published` and, when the governing manifest states them, `version` and `default_tools`. Required with `space`, like the other space-level lists. A remote one also carries `tools` (`available`, `pending_approval`, `listed_at`), judged from its server's last stored listing without contacting it, so a caller sees that every tool still awaits approval or that the server was never listed.
- `@appstrate/core/integration` exports `authRequiredScopes` (an auth's `required_scopes`) and `defaultConnectionScopes` (the scopes of a new connection whose kickoff names none: the auth's `required_scopes` plus the scopes of the integration's `default_tools`, those of its third argument, `blockedTools`, left out).
- `@appstrate/core/www-authenticate` exports `SCOPE_TOKEN_RE` (the scope-token pattern, also re-exported by `@appstrate/core/integration`), `parseBearerChallenge`, `BearerChallenge`, `requiredScopesFromChallenge` (the scopes a server asks for on a 401 or a 403 `insufficient_scope`), `sanitiseRequiredScopes` and `MAX_REQUIRED_SCOPES` (the most scopes kept from one challenge).
- `@appstrate/core/chat-turn-metadata` exports the typed resume of a chat turn after a connect card, `appstrateResumeSchema` and `AppstrateResumeMetadata` (`metadata.appstrate.resume` of a user message: `packageId`, `name` of at most 200 characters, `icon` of at most 2048 that `parseIcon` reads, all optional).
- `@appstrate/core/ustar` (new subpath) exports the USTAR writer the sidecar and the platform both use to hand an archive to the Docker Engine's archive API: `buildUstar` (a whole archive), `ustarHeader` (the header blocks of one entry whose content the caller streams), `ustarPadding`, `USTAR_END_OF_ARCHIVE_BYTES`, `splitUstarPath` and `UstarEntry` (a regular file, a directory, or a symbolic link with its `linkTarget`). It refuses an entry a USTAR header cannot state (a NUL in a path or a link target, content on a directory or a link); whether a path is one to write at all stays the caller's. The same subpath decodes what that API answers a `HEAD` with: `ARCHIVE_PATH_STAT_HEADER`, `decodeArchivePathStat` and `ArchivePathStat` (the stat read as UTF-8, its kind from Go's file-mode type bits).
- `@appstrate/core/sidecar-types` exports the bounds of one integration's tools in the sidecar's readiness report (`GET /integrations`), `OBSERVED_TOOLS_MAX_COUNT` (500) and `OBSERVED_TOOLS_MAX_BYTES` (1 MiB of descriptors and fingerprints), past which the sidecar reports a tool unavailable as `listing_too_large`; `observedToolNameSchema` (a tool name of at most 128 characters, MCP's own bound); and `toolFingerprintSchema` (a SHA-256 tool definition fingerprint, 64 lowercase hex characters).
- `@appstrate/core/sidecar-types` exports the wire schemas of the sidecar's reports to the platform, so both sides share one definition: `integrationCallRecordSchema` and `IntegrationCallRecord` (one upstream call of `POST /internal/integration-calls`, `.strict()`), `integrationCallsBodySchema`, `INTEGRATION_CALLS_MAX_PER_BATCH` (100), `DISPATCHED_FAILURE_CODES`, and `credentialRevisionSchema`.
- `IntegrationSpawnSpec` gains `approvedToolFingerprints` (the approved definition fingerprints of the tools the sidecar gates, keyed by tool name: every selected tool that holds an approval, declared or not, on a closed or an open catalog, plus the undeclared tools of a closed catalog; at most `MAX_APPROVED_FINGERPRINTS_PER_TOOL` = 32 per tool, exported from `@appstrate/core/sidecar-types`) and `blockedTools` (the names a space blocks, which the sidecar excludes and reports as `blocked_in_space`). `UnavailableTool` names the selected tools a connection does not expose, each with an `UnavailableToolReason`, derived from `UNAVAILABLE_TOOL_REASONS` (`not_listed`, `hidden_tools`, `blocked_in_space`, `definition_not_approved`, `name_collision`, `listing_too_large`).
- `@appstrate/core/integration` exports the integration-level connection requirement, a vendor extension: `CONNECTION_META_KEY` (`_meta["dev.appstrate/connection"]`, `{ "requirement": "required" | "optional" }`), `CONNECTION_REQUIREMENTS` with its `ConnectionRequirement` type, `declaredConnectionRequirement` (the requirement the key states on a manifest that passes the write rule, `null` otherwise), `connectionRequirement` (the integration's requirement, `null` when it states none: the declared one, else `required` when an auth carries `_meta["dev.appstrate/auth"].required: true`), `isConnectionOptional` (that requirement is `optional`) and `findInvalidConnectionRequirement` (the write-path rule: `{ requirement }` and no other key; either value needs auths; `optional` needs a remote source, no auth marked `_meta["dev.appstrate/auth"].required`, and a URL rendering without a connection). `required` says the integration cannot serve a run without a connection; `optional`, that a remote server is called without a credential when nothing is in reach.
- `@appstrate/core/integration` exports `GOVERNANCE_LEVELS` (`space`, `organization`) with its `GovernanceLevel` type, and `ResolvedConnection` (with `resolvedConnectionMapSchema`) gains an optional `level`: on an `admin_pin`, `org_default` or `org_default_enforced` binding, whether the pin or default that imposed the connection is the space's own or the organization's a team space inherits. Absent on the other sources and on snapshots written before it.
- `@appstrate/core/integration` exports `hiddenToolNames`: the names the platform withholds from every surface. A hidden tool never appears in the catalog.
- `validateAgentIntegrationScopes` takes `options.approvedTools` and `options.withheldTools`. An approved name counts as a known tool (a hidden name never validates); a withheld name is refused with the new code `tool_definition_changed` (`AgentIntegrationScopeError.code`), on an open or a closed catalog, even when the source declares it, which is how the platform refuses a pinned tool whose current definition is not approved.
- `@appstrate/core/chat-contract` exports `RESULT_NOTE_META_KEY` (`dev.appstrate/result-note`): the `_meta` key of an MCP tool result under which the platform states, in one sentence for the model, what its text left out (a body cut at a byte limit).
- `@appstrate/core/transcript` (new subpath): the transcript a chat turn or an agent run records, one shape for both. The entry shape carries no version: every schema is strict and a reader skips an entry it cannot read, so a new step type or field is a change older readers skip. `transcriptEntryBodySchema` / `TranscriptEntryBody` (an entry as a loop produces it and the platform stores it, its provider's state included, that is the `signature` of a reasoning, a text or a tool call part and an assistant message's `effort`: a `message` of role `system` — `text` parts: a run's system instructions, first in its transcript and once, never in a conversation's —, `user` — `text`, `file` (`uri`, `mime_type`, optional `name`, `size`, `spaceId`), `agent_launch` and `integration_resumed` (`packageId`, `name`, `icon`) parts —, `assistant` — `text`, `reasoning`, `tool_call` (optional `presentation`, a `ToolPresentation`, and `lookup: true`) parts, with optional `finish_reason`, `model` (the model's own id, an alias's id for an alias, never the platform entry a request addressed), `usage`, `time_to_first_token_ms` (from the sending of the message's own request to the first piece streamed, absent when unobserved), `latency_ms`, `context_window` and `context_window_assumed` — or `tool` — `tool_call_response` parts (`is_error`, optional `duration_ms`, `acted_space_ids` and `presentation`) —, or a `step` of a `type`, a `level` and `data`; a `run_launched` step, the platform's, says which run a tool call launched, its `data` described by `runLaunchedStepDataSchema` / `RunLaunchedStepData`: `tool_call_id`, `runId`, `spaceId`, `packageId`), `TranscriptEntry` (a body and its `id`), `publicTranscriptEntrySchema` / `PublicTranscriptEntry` (what an API serves: no provider state); `TRANSCRIPT_FINISH_REASONS` / `TranscriptFinishReason`, `TRANSCRIPT_STEP_TYPES` / `TranscriptStepType`, `TRANSCRIPT_STEP_LEVELS` / `TranscriptStepLevel`; `withoutProviderState` (an entry body without its provider's state: what may leave the process that produced it), `toPublicTranscriptEntry` (the same, `id` kept), `boundTranscriptEntry` (each part within a byte budget, a tool call's arguments and response within one of their own if given, the entry's structure kept; the text of a `user` message gets four times the budget) and `fitTranscriptEntry` / `FittedTranscriptEntry` (an entry within `TRANSCRIPT_ENTRY_BYTE_LIMIT`, 512 KiB: whole when it fits, else its parts bounded at halving budgets until it does, never dropped), with `isCutPart` (whether a text is what `fitTranscriptEntry` left of a longer one). Wire names follow the OpenTelemetry GenAI conventions.
  The frames of the transcript stream (`GET /api/realtime/transcript`): `transcriptPartialPartSchema` / `TranscriptPartialPart`, `transcriptPartialSchema` / `TranscriptPartial` (the message in progress, up to `seq`), `transcriptDeltaSchema` / `TranscriptDelta` (one piece of it), `transcriptSettledSchema` / `TranscriptSettled` (the message is stored, its `entry` already sent), `transcriptLiveFrameSchema` / `TranscriptLiveFrame` (the three, as the loop hosting a turn publishes them), `TranscriptStreamFrame` (those, `entry`, `ping` and `end`, the last frame of a run's transcript once the run is over, after which a reader does not reconnect; a conversation's stream never ends), `TRANSCRIPT_STREAM_EVENT_SCHEMAS` (each named frame's `data` schema) and `applyTranscriptDelta` (a snapshot with one delta applied; a delta at or below its `seq` changes nothing).
- `FirstMatchHooks` (`@appstrate/core/module`) gains `conversationAccess(params: ConversationAccessParams) => Promise<boolean>`: may a user read a conversation, answered by the module that owns conversations (`ConversationAccessParams`: `orgId`, `userId`, `chatSessionId`, `reach` — the caller's `ReachedSpaces`). With no module providing it, no conversation's transcript is served.
- `setAfterLinkHeader` (`@appstrate/core/pagination-link`): the `next` link of an append-only sequence, `?after=<lastId>`.
- `@appstrate/core/transcript-page` (new subpath): `parseTranscriptPosition` (an entry position as a client sends it, `?after=` or `Last-Event-ID`; anything but int8-safe digits is a 400 naming the parameter) and `respondTranscriptPage` (one page of a transcript as the API serves it: `?after=`, `?limit=`, the list envelope and its `Link: rel="next"`) and `transcriptPageQuerySchema` (its strict query, for `parseStrictQuery`), shared by the run and conversation transcript routes.
- `@appstrate/core/bounded-content` (new subpath): the one rule bounding what a loop records, moved from `@appstrate/afps-runtime/runner` (`truncateToolResult`, now `boundContent`) so tool arguments and results, text and reasoning share it. `boundContent` (a string cut on a UTF-8 boundary with `…(truncated, N bytes)`; any other value serialised and, over the budget, replaced by `{ __truncated: true, reason: "size", bytes, limit, preview }`, or `{ __truncated: true, reason: "non_serialisable" }`; MCP image blocks summarised first), `boundText`, `isCutText` (whether a text is exactly a cut by `boundText` at a budget), `boundToolResult` (a tool's result within a limit and still a result: the longest text blocks of its `content` are cut and every other field kept; with too little text to cut, `boundContent`'s marker), `DEFAULT_TOOL_RESULT_BYTE_LIMIT` (2048), `TruncationMarker` and `isTruncationMarker`. Bounding again at the same budget changes nothing: a marker and a text already cut at that budget are returned as they are, so the size a cut reports stays the original's. Each is recognised by its exact shape (a marker's exact keys, a `size` marker's `preview` the cut of a `bytes`-long text at its 512-byte preview budget; a cut text's suffix and a body of the budget's size), so a value that only carries `__truncated: true`, or a text that only ends like a cut, is bounded like any other.

### Changed

- `createLogger` (`@appstrate/core/logger`) writes no parameter of a failed query, whatever field quotes it: the string is cut where Drizzle's message lists them, and an error such a query caused is logged as its message, its causes and its stack. `formatErrorChain` (`@appstrate/core/errors`) leaves them out too.
- `extensionForMime` (`@appstrate/core/naming`) knows the Office formats, `docx`, `xlsx` and `pptx`, and `zip`.
- `fileFieldLimits` (`@appstrate/core/form`) gives `accept` from the media type a file field declares, and its extension, when the author wrote no `file_constraints.accept`; `mapAfpsToRjsf` passes it to the form's file widget (#2945).
- **BREAKING** — `PlatformServices` (`@appstrate/core/module`) gains a required member, `chatMessages` (`start`, `send`, `stop`, `remove`, `commands`, `transcript`, `path`, `showVersion`, `states`, `agentConversationStates`, `judgeModelChoice`, `replyOrigin` and its `ReplyOrigin`, `runStatusChanged`): a conversation's message is a run of its author's assistant, which the platform launches, records and closes (#2863). A test double or an implementation of `PlatformServices` must provide it.
- **BREAKING** — `PlatformServices.http` (`@appstrate/core/module`) gains a required member, `requireDashboardSession`: the middleware that refuses every credential but the dashboard's own session with `403 dashboard_session_required` (#2863).
- **BREAKING** — `BeforeUsageParams` (`@appstrate/core/module`): the `sessionId` of a chat call is a `string`, no longer `null`: every message belongs to a conversation (#2863).
- `readJsonBody` (`@appstrate/core/request-body`) refuses a body holding a NUL or an unpaired surrogate with a 400 `validation_failed` naming each field, once the schema has run: a schema that replaces them (`.overwrite`) is not refused.
- `parsePackageZip` (`@appstrate/core/zip`) refuses a manifest (`INVALID_MANIFEST`) or a content (`INVALID_CONTENT`) holding a character PostgreSQL does not store. `parseSkillUri` (`@appstrate/core/skill-address`) answers `null` for an ill-formed URI, where it threw a `URIError`.
- `swapResponseModelJson` and `createSseModelSwapStream` (`@appstrate/core/model-swap`) replace any `modelVersion` with the alias, keep the CRLF line endings of a stream, and give the envelope that replaces an error frame the status the frame reports as a number. `syntheticAliasErrorBody` carries its status as a numeric `error.code` too, without which Google's SDK skips the frame. The stream lets out only what SSE defines, with data that is a JSON object or `[DONE]`: anything else, a bare error body included, is replaced by one error frame, at the status it reports or 502. It works on whole events, empties comments, and drops an `event:`, `id:` or `retry:` line that holds the upstream id.
- `classifyModelError` (`@appstrate/core/model-error`) reads a 429 whose body carries Google's status `RESOURCE_EXHAUSTED` as `rate_limited`, retryable. Its wording, which names billing, made it `credential_unavailable`, which stays the verdict on a quota of 0 (`limit: 0`): the key's plan does not include the model. With `describeModelFailure` and `modelErrorReason`, it also reads a provider's error from the texts of Google's client (the bare body, the body behind `got status: …`, and the body nested in `error.message`), so a Gemini failure has its `status` and `providerMessage`.
- `shapeStartRun` (`@appstrate/core/start-run-client`) refuses `prompt` and `manifest` for `kind: "agent"` with `invalid_argument`, naming `message` and `input` as the places of what the run must do. They were ignored.
- **BREAKING** — `scopesContributedByTools`, `requiredScopesForAgent` and `missingScopesForConnection` (`@appstrate/core/integration`) require `blockedTools`, the tools blocked where the act happens: they contribute no scope, nor does a hidden tool or an `api_upload` blocked while its `api_call` is not selected. Pass `[]` when none applies.
- **BREAKING** — `ConnectionCandidate` (`@appstrate/core/integration`) requires `refusedBroader`, and `ResolutionFieldError.candidate_connections[]` (`@appstrate/core/api-errors`) `refused_broader`: the integration refuses this connection as broader than the agent asks.
- **BREAKING** — a tool of the sidecar's readiness report (`SidecarIntegrationReport.tools[]`, `sidecarIntegrationsReportSchema`) requires `listed_name`, the name its server lists it under: a platform refuses the report of an older sidecar.
- **BREAKING** — `SidecarLaunchSpec.integrations` and `connectLoginSpec` (`@appstrate/core/sidecar-types`) take a `SidecarIntegrationSpec`, exported with them: an `IntegrationSpawnSpec` without `apiCalls`, `declaredTools`, `toolAllowlist`, `hiddenTools`, `blockedTools` and `approvedToolFingerprints`. `integrationSpawnSpecSchema` and `integrationSpawnSpecsSchema` decode that type and drop the six fields. The sidecar serves every tool of its runners, and the platform applies each run's selection.
- **BREAKING** — `@appstrate/core/run-and-wait-client` is renamed `@appstrate/core/start-run-client`, after the MCP tool `run_and_wait`, renamed `start_run`; the old subpath is gone. Its exports are renamed with it: `RUN_AND_WAIT_MAX_MS` → `START_RUN_MAX_MS`, `RUN_AND_WAIT_BACKOFF_MS` → `START_RUN_BACKOFF_MS`, `RUN_AND_WAIT_RESUME_INSTRUCTION` → `START_RUN_RESUME_INSTRUCTION`, `RUN_AND_WAIT_TERMINAL_STATUSES` → `START_RUN_TERMINAL_STATUSES`, `RunAndWaitStep` → `StartRunStep`, `RunAndWaitFile` → `StartRunFile`, `RunAndWaitLaunch` → `StartRunLaunch`, `RunAndWaitHeaders` → `StartRunHeaders`, `RunAndWaitClientOptions` → `StartRunClientOptions`, `RunAndWaitLaunchResult` → `StartRunLaunchResult`, `RunAndWaitFailureResult` → `StartRunFailureResult`, `RunAndWaitArgumentCode` → `StartRunArgumentCode`, `isRunAndWaitTerminalStatus` → `isStartRunTerminalStatus`, `projectRunAndWaitPayload` → `projectStartRunPayload`, `truncateRunAndWaitPayload` → `truncateStartRunPayload`, `launchRunAndWait` → `launchStartRun`, `waitForRunAndWaitCompletion` → `waitForStartRunCompletion`, `runAndWaitSteps` → `startRunSteps`, `enrichTerminalRunAndWaitStep` → `enrichTerminalStartRunStep`, `runAndWaitStepsWithFiles` → `startRunStepsWithFiles`. Their values and behaviour are unchanged, except that `truncateStartRunPayload` also cuts an `error` over the limit of a `result`.
- **BREAKING** — `ModuleInitContext` (`@appstrate/core/module`) gains a required member, `getAccountLocale(email)`: the language (`fr` or `en`) the account at that address reads its mail in, `fr` when it has none or no account holds the address.
- `@appstrate/core/form` re-exports its file-field predicates (`isFileField`, `isMultipleFileField`) from `@appstrate/afps-shared/file-field`.
- `INLINE_MANIFEST_RULE` (`@appstrate/core/start-run-client`) states that an inline run has a workspace (shell commands, files, a skill's scripts) only when `dependencies.integrations` names `@appstrate/sandbox` or another integration with a local source.
- **BREAKING** — `ENTER_SPACE_PARAM` is removed from `@appstrate/core/chat-contract`. The dashboard names the space in its addresses (`/o/<org>/s/<space>/…`) and reads no `?enterSpace=` parameter any more.
- **BREAKING** — `meContextSchema` (`@appstrate/core/me-context`) requires `source_kind` (`remote` | `local` | `none`) on each `connections[]` and `unauthenticated_integrations[]` entry, so it refuses the context of an instance that predates it: the integration's `source.kind`, which says how its tools are reached (a remote server's outside a run through the credential proxy's typed tool routes, a local one's from a run only).
- **BREAKING** — `AGENT_RESOURCES_META_KEY`, `AgentResourceHints` and `getAgentResourceHints` are removed from `@appstrate/core/validation`, and `agentManifestSchema` no longer validates `_meta["dev.appstrate/resources"]`. An agent manifest carries no memory or CPU request: a platform sizes a run from its own configuration. A manifest that still holds the key validates, like any other `_meta` entry the schema does not read.
- **BREAKING** — `@appstrate/core/chat-message` refuses a user message whose `metadata.appstrate` is anything but `{ resume }`.
- **BREAKING** — `chatThreadMessagesSchema` is removed from `@appstrate/core/chat-message`: a chat turn no longer sends the conversation's messages, only the new one (`submittedChatMessageSchema`).
- **BREAKING** — `AppstrateTurnMetadata`, `AppstrateTurnContext`, `AppstrateTurnSummary`, `ChatMessageMetadata`, `AppstrateToolPartMetadata`, `mergeTurnMetadata`, `turnMetadataFromMessage` and `turnLimitReached` are removed from `@appstrate/core/chat-turn-metadata`. A turn's metadata no longer rides on a chat message: a conversation is read as a transcript, `@appstrate/core/transcript`.
- `INLINE_MANIFEST_RULE` (`@appstrate/core/start-run-client`) no longer gives `integrations_configuration["@appstrate/platform"] = { tools: [] }` as a recipe: it tells the composer to leave the platform out of both tables, and to list `log` whenever it selects other platform tools.
- **BREAKING** — `default_scopes` is no longer part of the integration manifest; auths declare `required_scopes` instead (`@afps-spec/schema` `^0.14.0`).
- **BREAKING** — `resolveScopeToolSelection` is removed from `@appstrate/core/integration`. The functions below resolve the selection themselves.
- `requiredScopesForAgent` and `scopesContributedByTools` read an absent selection as the integration's `default_tools` and count `"*"` as every `tools_policy` entry. Neither function returns the auth's `required_scopes`: callers add them (`authRequiredScopes`) to the selected tools' scopes and the agent's `scopes`.
- The rule that `allow_undeclared_tools` needs a wildcard-usable auth is removed.
- `validateAgentIntegrationScopes` on a catalog with `allow_undeclared_tools` accepts an explicit tool name the source does not declare; it used to refuse it as `unknown_tool`.
- **BREAKING** — `validateAgentIntegrationScopes` treats a `remote` source that declares no tools as a closed catalog: every explicit tool selection is refused unless the tool is approved in the space (`options.approvedTools`); it used to accept any name. Only a `local` or `none` source declaring no tools keeps the no-check rule of AFPS §7.1.
- **BREAKING** — `ConnectionResolutionResult` requires `servedWithoutConnection`: the `not_connected` items of the integrations whose connection is optional and that nothing in reach binds, served without a credential.
- `CONNECTION_RESOLUTION_WARNING_CODES` and `ConnectionResolutionWarningCode` gain `integration_served_without_connection`, the launch warning of such an integration.
- **BREAKING** — The permission resource `proxies` (`read`, `write`, `delete`) is removed from `@appstrate/core/permissions` (`CoreResources`, `CORE_RESOURCE_ACTIONS`, `CORE_RESOURCE_LEVELS`): an instance has one egress route, its `PROXY_URL`, and no organization manages proxies. `credential-proxy` and `llm-proxy` are unchanged.
- **BREAKING** — `InlineRunBody.proxyId` is removed (`@appstrate/core/platform-types`): a run no longer chooses its route.
- `manifestHasRequiredAuth` is true when `connectionRequirement` is `required`: an integration stating `_meta["dev.appstrate/connection"].requirement: "required"` counts, as one with an auth marked `_meta["dev.appstrate/auth"].required: true` already did. The per-auth flag is still read.
- **BREAKING** — `@appstrate/core/image-ref`: the version contract compares the platform with `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` (the image of the `pi` runner the sidecar starts), not with the retired agent image. `RuntimeImageTrio` takes `runnerImage` in place of `piImage`, `RuntimeImageTagMismatch` reports `runnerTag` in place of `piTag`, and `RuntimeImageMember` (the `oddOneOut` value) is `"platform" | "sidecar" | "runner"`, `"runner"` replacing `"pi"`. The rule itself is unchanged: the two images compared literally, the platform joining only when all three are release versions, a digest-pinned ref exempt.
- **Requires `@appstrate/afps-shared` `^0.15.0`** (was `^0.14.1`): the placements of `delivery.http` (`HTTP_DELIVERY_PLACEMENTS`, `HttpDeliveryPlacement`) are its own. (#2867)

### Fixed

- **Requires `@afps-spec/schema` `^0.16.0`** (was `^0.15.0`): `validateManifest` (`@appstrate/core/validation`) reports a JSON Schema whose `$schema` names another draft than 2020-12 as an issue on that schema. It threw Ajv's `no schema with key or ref`. The published `schema/*.schema.json` files carry the rule.

### Removed

- **BREAKING** — `CHAT_MESSAGE_MAX_BYTES` (`@appstrate/core/chat-message`): the limit of a chat message is that of any message to an agent, `AGENT_MESSAGE_MAX_BYTES` (`@appstrate/core/agent-message`) of UTF-8 text, refused as `message_too_large`. `appstrateResumeSchema` (`@appstrate/core/chat-turn-metadata`) takes a `packageId` of 255 characters at most (#2964).
- **BREAKING** — `ReachableSpaceGrant.credentialProxyOpen` (`@appstrate/core/module`): what a message is served does not depend on a space's direct-access switch (#2884).
- **BREAKING** — `AuthResolution.serverMinted` (`@appstrate/core/module`): the credential proxy admits its allowlisted bearers alone, and an agent reaches an integration only with the tools it holds (#2884).
- **BREAKING** — `ReachedSpaces.confined` (`@appstrate/core/module`): a route that serves no credential confined to spaces mounts `http.requireDashboardSession` (#2863).
- **BREAKING** — the members of `PlatformServices` (`@appstrate/core/module`) that let a module host a conversation's turn: `inProcess`, `resolveChatModel`, `recordChatUsage`, `resolveChatAttachment`, `readChatAttachment`, `cleanupSessionFiles`, `checkUsageAllowed`. The platform answers a message itself: call `chatMessages` (#2863).
- **BREAKING** — `ChatModelResolution`, `SubscriptionChatModel`, `ChatUsageRecord`, `ChatAttachmentRequest`, `ChatAttachmentRead`, `ChatAttachmentContent`, `ResolvedChatAttachment` and `OPERATION_INDEX_HEADING` (`@appstrate/core/chat-contract`): what those members took and gave, which the platform alone reads now (#2863).
- **BREAKING** — `AuthResolution.firstPartyLoopback` (`@appstrate/core/module`), `CHAT_LOOPBACK_AUTH_METHOD` and `INJECTED_SKILLS_AUTH_EXTRA` (`@appstrate/core/chat-contract`): no credential reaches the LLM proxy as the chat any more (#2863).
- **BREAKING** — `injectedSkillsSchema` (`@appstrate/core/chat-contract`): the skills a message injected travel in no token any more. `InjectedSkills` stays, as a plain type (#2863).
- **`@appstrate/core/etag`** (`versionEtag`, `parseVersionEtag`) — **BREAKING**, the whole subpath. The strong ETag of a version is its number between double quotes: write `"${version}"`.
- **`WorkspaceHandle`** (`@appstrate/core/platform-types`) — **BREAKING**. Use `SidecarWorkspace` (`@appstrate/core/sidecar-types`).
- **BREAKING** — `CHAT_MIN_RUN_BUDGET_MS`, `CHAT_LAUNCH_THRESHOLD_MS`, `TurnRunBudget`, `computeTurnRunBudget` and `formatBudgetDuration` (`@appstrate/core/chat-turn-metadata`): a run launched from a conversation outlives its turn, so a turn short on time launches it like any other.
- **BREAKING** — the `modelContextWindow` and `modelMaxTokens` members of `SidecarConfig` and `SidecarLaunchSpec` (`@appstrate/core/sidecar-types`): the platform sizes a run's tool results, the sidecar does not.
- **BREAKING** — the `authorizationUrl`, `tokenUrl`, `scopes` and `pkce` members of `ModelProviderOAuthConfig` (`@appstrate/core/module`): the platform reads `clientId` and `refreshUrl` only, to refresh a token; the login is `@appstrate/connect-helper`'s. A module drops them from its `modelProviders()` entries.
- **`manifestSchema`, `SCHEMA_VERSION_REGEX`, `SUPPORTED_SCHEMA_VERSION_MAJOR`** (`@appstrate/core/validation`) — **BREAKING**. No manifest was validated with them: call `validateManifest`, which checks a manifest, its `schema_version` included, with the schema of its type. The `Manifest` type is unchanged.
- **`META_NAMESPACE_KEY_REGEX`** (`@appstrate/core/validation`) — **BREAKING**. `metaSchema` refuses a malformed `_meta` key.
- **`IntegrationsConfiguration`** (`@appstrate/core/dependencies`) — **BREAKING**. Write `Record<string, IntegrationConfiguration>`.
- **`ALIAS_CLIENT_API_SHAPE`, `isAliasClientShape`, `AliasBackingApiShape`, `isAliasBackingShape`, `ALIAS_BACKING_API_SHAPES`** (`@appstrate/core/model-swap`) — **BREAKING**, with the `pi-messages` member of `MODEL_API_SHAPES` and `ModelApiShape` (`@appstrate/core/sidecar-types`). An aliased run's loop runs in the platform process and speaks the backing's own protocol, so no boundary speaks `pi-messages`. Every shape is now a backing shape: a caller of `isAliasBackingShape` drops the check, and a reader of `ALIAS_BACKING_API_SHAPES` reads `MODEL_API_SHAPES`.
- **`ModelSwapBacking`** (`@appstrate/core/sidecar-types`) — **BREAKING**, with the `clientApiShape`, `backingApiShape` and `backing` members of `ModelSwap`, which is now `{ alias, real }`.
- **BREAKING** — the `cost` and `modelSource` members of `RunStatusChangeParams` (`@appstrate/core/module`): no subscriber of `onRunStatusChange` read them. A run's cost and payer are on the run resource.
- **BREAKING** — exports nothing but tests called: `isApiCallToolName` (`@appstrate/core/integration`), `TOOL_NAME_MAX_LEN` (`@appstrate/core/naming`; `MCP_TOOL_NAME_MAX_LENGTH` of `@appstrate/afps-shared/mcp-naming` is the same value), `accumulateTokenUsage` (`@appstrate/core/token-usage`) and `getTraceContext` (`@appstrate/core/logger`; `createLogger` still writes the bound trace context on every line).
- **`historicalChatMessageSchema`** (`@appstrate/core/chat-message`) — **BREAKING**. A stored conversation is read as a transcript (`@appstrate/core/transcript`).
- **BREAKING** — `yanked`: the member of `CatalogVersion` (`@appstrate/core/semver`) and of the input of `buildDownloadHeaders` (`@appstrate/core/integrity`), which writes no `X-Yanked` header any more. `resolveVersionFromCatalog` resolves over every version it is given.
- **BREAKING** — `IntegrationSpawnSpec.manifest.server.transport` is removed: a remote integration is always opened over Streamable HTTP.
- **BREAKING** — `IntegrationBootReport`, `IntegrationBootBreadcrumb` and `HttpDeliveryAuthSpec` are removed from `@appstrate/core/sidecar-types`. `IntegrationSpawnSpec.httpDeliveryAuths` is replaced by `httpDelivery?: true`: the sidecar reads the delivery plans from the credentials endpoint.
- **BREAKING** — `setCursorLinkHeader` (`@appstrate/core/pagination-link`) loses `firstId` and `hasPrev`: it writes the `next` link only. `ListEnvelope.limit` (`@appstrate/core/list-query`) is removed.
- **BREAKING** — `setSinceLinkHeader` (`@appstrate/core/pagination-link`), replaced by `setAfterLinkHeader`: no list pages on `?since=` any more.
- **BREAKING** — `ChatTurnFinishReason` (`@appstrate/core/chat-turn-metadata`): the AI SDK's vocabulary it named is gone with the SDK; a turn's `turn_end` step uses `TranscriptFinishReason` (`@appstrate/core/transcript`), plus `deadline`, which the chat module types itself.
- **BREAKING** — the `verbose` option of `realtimeRunsUrl` (`@appstrate/core/realtime-url`). The realtime streams carry no `run_log` frame any more, whose `data` it kept; a run's progress is its transcript.
- **`PUBLISHED_FILE_LOG_EVENT`** (`@appstrate/core/file-uri`) — **BREAKING**. It named the `run_logs.event` tag of a published file; a run records a published file as a `file_published` step of its transcript (`@appstrate/core/transcript`).
- **`LlmProxyConfig`, `LlmProxyOauthConfig`, `LlmProxyPlatformConfig`** (`@appstrate/core/sidecar-types`, `LlmProxyConfig` also re-exported by `@appstrate/core/platform-types`) — **BREAKING**, with the `llm` member of `SidecarConfig` and `SidecarLaunchSpec`. The sidecar no longer serves `/llm/*`: a run's loop runs in the platform process and reaches the LLM proxy there.
- **`OAuthTokenResponse`** (`@appstrate/core/sidecar-types`) — **BREAKING**. It described the body of the platform's `/internal/oauth-token` route, which is gone: a run's OAuth model token is resolved in the platform process.
- **`isAliasInferenceCall`** (`@appstrate/core/model-swap`) — **BREAKING**. It narrowed the sidecar's `/llm/*` surface for an aliased run; the sidecar serves no `/llm/*` any more.
- **`@appstrate/core/oauth-bearer-swap`** (`applyOauthBearerSwap`, `ANTHROPIC_OAUTH_PLACEHOLDER_API_KEY`) — **BREAKING**, the whole subpath. Its readers were the sidecar's `/llm/*` and the subscription modules' placeholder key; the platform's LLM proxy sets the upstream credential itself.
- **`encodeFilenameHeader`, `decodeFilenameHeader`** (`@appstrate/core/naming`) — **BREAKING**. Nothing carries a file name in a request header any more: no producer encodes one and no route decodes one. `attachmentDisposition` still names a download.
- **BREAKING** — the `proxyUrl` member of `SidecarConfig` (`@appstrate/core/sidecar-types`). The sidecar serves no `api_call`, no remote integration and no serverless one: the platform serves them in its run loop. A sidecar is handed local integration specs only. `SidecarLaunchSpec.proxyUrl` stays: the upstream proxy a `network: "proxy"` runner's forward proxy chains to.

- **BREAKING** — the run-orchestrator contract of `@appstrate/core/platform-types`: `RunOrchestrator`, `OrchestratorRegistration` (with its `sidecarExitsIndependently`, `isolatesWorkloads`, `supportsSidecarOnly`, `runsInAgentImage` and `agentResources` flags), `OrchestratorAgentResourceCapabilities`, `WorkloadHandle`, `WorkloadSpec`, `IsolationBoundary`, `SidecarEndpoints`, `CleanupReport` and `StopResult`. Agent runs no longer start an agent workload: the loop runs in the platform process, and the isolation a run needs is a sandbox. `SandboxBackend` and `SandboxBackendRegistration` replace them, with `SandboxResourceCapabilities` (`maxCpu`) in place of `OrchestratorAgentResourceCapabilities` (`maxAgentCpu`) and `SandboxCleanupReport` in place of `CleanupReport`. `WorkloadResources` stays.
- **BREAKING** — `AppstrateModule.orchestrators()` (`@appstrate/core/module`). A module contributes isolation through `sandboxBackends()`.
- **BREAKING** — `ModelProviderHooks.buildApiKeyPlaceholder` (`@appstrate/core/module`). No agent container receives a model key any more, so the platform reads no per-provider placeholder.

## [19.0.0] — 2026-11-29

### Added

- **Type `AppstrateToolPartMetadata`** and
  `readAppstrateToolPartMetadata` (`@appstrate/core/chat-turn-metadata`): the shape the chat stamps
  on an AI SDK tool part under `providerMetadata.appstrate` (`lookup`, `spaceId`, `presentation`,
  `durationMs`, `actedSpaceIds`). The reader returns `undefined` for a missing or non-object entry
  and drops a malformed field instead of the whole stamp.
- **`onCredentialNeedsReconnection`** (`@appstrate/core/module`, `ModuleEvents`) and its
  `CredentialNeedsReconnectionParams` payload, discriminated by `kind`
  (`integration_connection` | `model_provider_credential`). One best-effort announcement per
  `needs_reconnection` false to true flip; carries the `CredentialDeathCause`
  (`CREDENTIAL_DEATH_CAUSES`, `@appstrate/core/sidecar-types`).
- **`@appstrate/core/mcp-presentation`**: how a client shows one MCP tool call.
  `TOOL_PRESENTATION_META_KEY` (`dev.appstrate/presentation`) names the `_meta` entry the platform
  stamps on a tool result and `toolPresentationSchema` describes it: a union discriminated by the
  required `call` (`operation`, `proxied_request`, `remote_tool`, `search`, `caller`), each variant
  with only its own fields (`proxied_request` carries the `requests` batch size; a search lists at
  most `MAX_PRESENTED_ITEMS`). A subject's `icons` are MCP `Icon`s (`PresentationIcon`). Types
  `ToolPresentation`, `PresentationSubject`. `readToolPresentation` reads it, `undefined` when the
  entry is absent or malformed (a result without `call` included). `isLookupTool` tells a tool
  whose calls only look things up: it declares the standard `annotations.readOnlyHint: true`.
- **`turnBudgetNoteBlock`, `isTurnBudgetNoteBlock`,
  `omitTurnBudgetNote`** (`@appstrate/core/chat-turn-metadata`): the chat's model-facing
  turn-budget line (`formatTurnBudgetNote`) is a text block marked
  `_meta["dev.appstrate/turn-budget"]` (audience `assistant`); readers recognise it by the marker,
  never by its text.
- `SPACE_ROLE_ID_REGEX` and `isSpaceRolePreset` in `@appstrate/core/permissions`.
- `spaceRoleReferenceSchema` (`{ preset_role }` | `{ custom_role_id }`, the one wire shape of a
  space-role reference, `personal_space_role` included) and `orgSettingsWireSchema`
  (`orgSettingsReadSchema` with `personal_space_role` read through it) in
  `@appstrate/core/permissions`.
- **`spaceActs`, `SpaceAct`** (`@appstrate/core/mcp-spaces`).
  The acts a caller holds in one space (`invoke_operations`, `run_agents`, `inline_runs`,
  `call_integration_tools`, `create_packages`), in one vocabulary for the MCP `get_me` tool's
  `spaces[].can` and the chat's context block. `SPACE_ACTS` lists them.
- **`@appstrate/core/me-context`**: `meContextSchema` (the body of `GET /api/me/context`, each
  capped list one `{ data, truncated, total }` envelope), `getMeResultSchema` (the MCP `get_me`
  result, which declares it as its `outputSchema`). Objects are
  loose: a field the server adds does not fail a reader.
- **`flattenName`** (`@appstrate/core/mcp-spaces`): a name made one bounded line (control and
  format characters removed, whitespace runs collapsed). `describeSpace` flattens the space name
  with it, so a name holding a line break cannot forge a heading in a prompt.
- **`SPACE_LIST_INLINE_MAX`, `describeSpaceList`** (`@appstrate/core/mcp-spaces`): above
  `SPACE_LIST_INLINE_MAX` (12) reachable spaces, an MCP `space_id` description and a refusal's text
  give the count and point to `get_me` instead of describing each space, and the `space_id` `enum`
  is dropped; a refusal's `accepted` still lists every space.
- **`CALL_JOURNAL_DRAIN_DEADLINE_MS`, `CALL_JOURNAL_FLUSH_TIMEOUT_MS`,
  `SIDECAR_SIGTERM_GRACE_SECONDS`** (`@appstrate/core/sidecar-types`): the three bounds of a run's
  call-journal drain, derived one from another (drain deadline < flush timeout < SIGTERM grace).

### Removed

- **`MODEL_BINDINGS`, `ModelBinding`** — BREAKING (`@appstrate/core/model-payer`). A listed model
  is no longer bound to one credential (`system` | `org` | `user` | `managed`): its model
  configuration's connections serve it, so the vocabulary has no reader. `MODEL_PAYERS` and
  `MODEL_CREDENTIAL_OWNERS` stay.
- **`personal_model_credentials` in `orgSettingsSchema` and `orgSettingsReadSchema`** — BREAKING.
  Whose connections serve a model is now a property of each model configuration
  (`provided_by`: `organization` or `members`), not an organization setting; the key is part of
  neither schema, and script 0062 removes the stored key after reading it to choose the side of
  the configurations it creates.
- **`personal_space_role` in `orgSettingsSchema` and `orgSettingsReadSchema`** — BREAKING. The
  personal-space default role is no longer stored in the settings document but in two columns of
  the organization; the key is part of neither schema, and a stored `personal_space_role` key is
  ignored on read (`toOrgSettings` serves the role from the columns), and script 0060 removes it. The org settings as
  served (`OrgSettings` in `@appstrate/shared-types`) follow `orgSettingsWireSchema`, where
  `personal_space_role` is a role reference object, never a bare string.
- **`SPACE_CHOICE_META_KEY`** — BREAKING (`@appstrate/core/mcp-spaces`). An MCP call that needs a
  space and names none is refused with the eligible spaces in the refusal alone (`accepted`, and
  by name in `error`): the chat no longer renders a picker from result metadata, its model asks
  the user.
- **`AuthResolution.orgSlug`** — BREAKING (`@appstrate/core/module`). No strategy supplied it, so a
  bearer resolved inline reached routes without an organization slug or name; the platform now
  reads both from the organization `orgId` names, for every inline resolution.
- **`formatAge`** — BREAKING (`@appstrate/core/format`). Its one reader, the chat's conversation
  list, no longer shows an age per row: the day groups (« Aujourd'hui », …) carry it. Use
  `formatRelativeTime` for a relative date.

## [18.0.0] — 2026-11-24

### Added

- `@appstrate/core/chat-message` exports `historicalChatMessageSchema` for persisted messages and
  `chatThreadMessagesSchema` for submitted threads. The chat module and upgrade check share these
  validators. `AGENT_PROMPT_PART_TYPE` and `agentPromptDataSchema` describe an agent launch part,
  and `CHAT_MESSAGE_MAX_BYTES` sets the submitted message size limit.

- `displayAccountId` and `PLACEHOLDER_ACCOUNT_ID` identify integration connections that can be renewed on the same upstream account.

- `AUTH_META_KEY`, `CONNECT_META_KEY`, `OAUTH_META_KEY` and their readers `appstrateAuthRequired`, `getAppstrateConnectMeta`, `getAppstrateOAuthMeta` describe the published integration metadata fields.
- `recallMemoryOutputSchema` and `runHistoryOutputSchema` describe the structured results of the run history and recall tools.

- `resourceReadWithinLimits`, `MCP_RESOURCE_MAX_ITEMS` and `MCP_RESOURCE_MAX_BYTES` bound a complete MCP resource read across the sidecar and runner.
- `integrationSpawnSpecSchema` and `integrationSpawnSpecsSchema` in `@appstrate/core/sidecar-types` validate declared launch specs before integration boot.
- `modelErrorReason` in `@appstrate/core/model-error` reads a known reason from the structured provider refusal carried by a terminal run.

- `assistantVisibleMcpResult` in `@appstrate/core/mcp-result` projects tool results to their assistant audience before workspace, history, or model use.

- **`@appstrate/core/skill-address`**: the `skill://` URI grammar alone — `SKILL_URI_PREFIX`,
  `skillFileUri`, `parseSkillUri`, `parseSkillUriPackage` and the `SkillAddress` type — with no
  server-only import, so a browser bundle can parse a skill URI.
- **`personal_space_role`** org setting (`orgSettingsSchema`, `admin` | `operator`, read as `admin` when
  absent): `operator` caps the role an org member holds in their own personal space.
- **`AuthResolution.spaceIdsRestricted`** (`@appstrate/core/module`, #2336): whether `spaceIds` is a
  restriction the person chose (default `true`). `false` marks the set as the spaces the person acts
  in, so the credential acts on connections as the person while staying confined everywhere else.
- **`formatRelativeTime(at, now, locale?, style?)`, `formatAge(at, now, locale?)`**
  (`@appstrate/core/format`): `at` relative to `now`, both epoch milliseconds, in either
  direction, rendered by `Intl` in the given locale (English when absent or malformed, as
  `formatBytes`). A non-finite `at` (an unparseable date) renders `""`; neither throws. `formatRelativeTime` is
  a phrase (`Intl.RelativeTimeFormat`: « dans 3 h », « il y a 5 min », « maintenant »);
  `formatAge` the same span as a bare quantity for a narrow column (`Intl.NumberFormat` units:
  « 5 min », « 3 j »). One unit ladder for both: minutes, hours, days under 30, months of 30
  days, years; counts truncated toward zero, days as 24-hour spans rather than calendar days.
- `@appstrate/core/permissions` exports `withAuthorizedRow(loadAndAuthorize, act)` for module
  routes whose space comes from a row. The action receives the authorized row after the platform
  checks its destination. `setRowTargetChecker` wires that check at boot and
  `AUTHORIZED_ROW_MARKER` lets registration verify the mounted handler.
- `@appstrate/core/mcp-spaces` exports `defaultMcpSpaceId` for resolving the designated
  destination of an MCP call. `OPERATION_SPACES_META_KEY` identifies the spaces the call used
  and `SPACE_CHOICE_META_KEY` identifies the eligible destinations when a user choice is required.
- `projectActiveInSpaces` in `@appstrate/core/mcp-spaces` filters launch alternatives by the spaces
  where the tool can repeat the operation. `ACTIVE_IN_SPACES_HINT` is the optional instruction
  accompanying those alternatives. `ACTIVE_SPACES_META_KEY` identifies the disclosed space IDs
  in MCP result metadata so a chat can record them before showing the result.
- **`RESERVE_CEILING_TOKENS`** (`@appstrate/core/token-budget`, #2324): the absolute cap on the
  response reserve (64 000), see the `### Changed` entry below.
- **`DEFAULT_CONTEXT_WINDOW`, `DEFAULT_MAX_TOKENS`** (`@appstrate/core/token-budget`, #2324): the
  limits of a model nothing else sizes (128 000 / 16 384), moved from `@appstrate/runner-pi` so
  the chat's gauge sizes a catalog row as the runner does.
- **`AppstrateTurnContext.windowAssumed`** (`@appstrate/core/chat-turn-metadata`, #2324): `true`
  when the model declares no window and `window` is the engine's fallback. Optional and additive.
- **`AppstrateTurnContext`, `AppstrateTurnMetadata.context`** (`@appstrate/core/chat-turn-metadata`,
  #2318): the context of a chat turn's last settled model call (`tokens`), the window the engine
  ran against (`window`) and its compaction threshold (`compactAt`). Optional and additive: a
  turn that measured nothing carries none.
- **`NamedSpace.personal`** (`@appstrate/core/mcp-spaces`, #2328): optional flag for the
  caller's own personal space; `describeSpace` then appends `, your personal space`. Additive:
  a space without it is described exactly as before.

- **`AppstrateTurnSummary`, `AppstrateTurnMetadata.summary`** (`@appstrate/core/chat-turn-metadata`,
  #2324): the summary of the history a chat turn made (`text`), the first message kept beside it
  (`keptFrom: { messageId, offset }`) and the context size before summarizing (`tokensBefore`).
  Later turns on the branch start from it instead of summarizing the whole history again.
  Optional and additive: a turn that summarized nothing carries none.

### Changed

- **`CHAT_MAX_STEPS` is 30** (was 16), so `CHAT_TOOL_STEP_BUDGET` is 29. A chat turn that chains
  integration tools spent most of 15 tool steps reading schemas; the cap still stops loops and
  keeps one closing step, and `CHAT_TURN_DEADLINE_MS` is unchanged.

- Upgrading the platform requires modules to declare `x-appstrate-space` on OpenAPI operations
  whose scope the mounted guards do not supply. Registration fails at startup on a missing or
  contradictory contract. Modules with row-scoped operations must use `withAuthorizedRow` from
  `@appstrate/core/permissions`. See the [module authoring guide](../../apps/api/src/modules/README.md#openapi-contributions).

- `validateManifest` now rejects a root `runtime_tools` field on an agent when validating new packages.
  Select the tools of the `@appstrate/platform` integration through `integrations_configuration`.
  Stored packages read with `retiredDependencyKeys: "tolerate"` retain their previous behavior.
- Integration manifest validation now reports malformed `dev.appstrate/auth`, `dev.appstrate/oauth`
  and `dev.appstrate/connect` metadata at the offending field. The metadata keys remain optional.
- `ConnectionResolutionError.remedy` is now also set on `needs_reconnection` when the connection
  has no identified upstream account (`PLACEHOLDER_ACCOUNT_ID`). Such a connection cannot be
  renewed in place: `remedy` names the binding to change (`new_connection`, `rebind_by_admin` or
  `rebind_by_schedule_owner`) instead. Its absence still means the owner can reconnect it.

- **`deriveResponseReserveTokens` caps the reserve at `RESERVE_CEILING_TOKENS` (64 000)**
  (`@appstrate/core/token-budget`): pi-ai clamps the `max_tokens` it sends, so the reserve is room
  for a reply plus the summary trigger, not the model's max output. On a 1M window, a 384k
  `maxTokens` now summarizes at 936k instead of 616k, and a null `maxTokens` (reserve 20 % of the
  window: 200k → 64k) at 936k instead of 800k. Reserves already below 64k are unchanged.

### Removed

- **`SKILL_URI_PREFIX`, `skillFileUri`, `parseSkillUri`, `parseSkillUriPackage`, `SkillAddress`
  from `@appstrate/core/skill-uri`** — BREAKING. They live in `@appstrate/core/skill-address`
  alone; import them from there. `skill-uri` keeps the entries, limits, `_meta` keys and
  `skillFileDigest` (`node:crypto`).
- **`relativeAge`, `RelativeAgeUnit`** — BREAKING (`@appstrate/core/format`). They returned a
  past-only `{ unit, count }` that every caller translated with its own keys, rounding where the
  schedules needed truncation and clamping every future date to now. Use `formatRelativeTime`
  (a phrase) or `formatAge` (a bare quantity), which render through `Intl` and read the future
  as well as the past.

## [17.0.0] — 2026-11-19

### Added

- **`previewKind`, `PreviewKind`, `localPreviewKind`** (`@appstrate/core/mime`): the in-browser
  preview kind of a mime (`html` | `image` | `pdf` | `text`, or null), moved from the API so the
  web shell and the chat module classify a file the same way, and the subset (`image` | `pdf` | `text`) a
  browser shows from its own copy of a file not yet sent.
- `FILE_NAME_META_KEY` (`@appstrate/core/file-uri`): the content `_meta` key under which an
  `appfile://` resource read names the stored file (`dev.appstrate/file_name`).
- `PlatformServices.readChatAttachment` accepts a `ChatAttachmentRead` and returns `ChatAttachmentContent` for bounded image and PDF inputs under the caller's current file permissions. `isRasterImageMime` in `@appstrate/core/mime` identifies the inline raster formats used by the chat and file preview.

- `findCause` in `@appstrate/core/error-cause` finds the first matching object in an error's cause chain, up to eight levels deep.

- **`InlineRunModel`, `RunAndWaitClientOptions.inlineRunModel`** (`@appstrate/core/run-and-wait-client`, #2262):
  `{ modelId, generation? }`, written into an inline launch body as `modelId` / `generation`. A
  caller option, never a `run_and_wait` argument, so the model driving the tool cannot choose
  what a run costs; ignored for `kind: "agent"`.

- **`AuthResolution.serverMinted`** (`@appstrate/core/module`): declares the bearer a strategy
  verified a server-minted one (process-local secret, never reachable from a browser). The
  credential proxy accepts it like an allowlisted bearer; `firstPartyLoopback` stays the one
  capability the LLM proxy admits. The chat's platform-MCP bearer declares it, so the chat is
  offered the MCP integration tools.

- **`ToolIntegration`** (`@appstrate/core/integration`, #2233): `{ id, tool, title? }`, the
  integration tool a run's tool call reached, as its `appstrate.progress` events carry it in
  `data.integration`.
- **`ReachableSpaceGrant`, `ReachedSpaces`** (`@appstrate/core/module`, #1886): a space the caller reaches, with
  their role, effective permissions and direct-access switch (`credentialProxyOpen`) there, whether it is the organization's
  default space (`isDefault`) or the caller's own personal space (`personal`), whether the credential is confined to spaces (`confined`: pinned to one, or carrying a space allowlist), and
  the org-level half of the caller's grants that every space's set shares (`orgPermissions`), as
  `PlatformServices.reachableSpaces` answers.
- **`chatActsIn`** (`@appstrate/core/chat-contract`, #1886): whether a space's effective permissions
  (an array) let a chat conversation act in it (`chat:write`, `chat:read` and `mcp:read`): the one
  definition behind the chat's acting set and the web shell's judgement.
- **`AuthResolution.spaceIds`** (`@appstrate/core/module`, #1886): a space allowlist for a credential
  bound to a SET of spaces. It reaches those alone and each request it makes acts in one of them;
  `X-Space-Id` stays free within the set. The chat signs its turn's spaces into its MCP loopback bearer.
- **`describeSpace`, `spaceIdRefusal`, `NamedSpace`** (`@appstrate/core/mcp-spaces`, #1886): the
  refusal of a missing or unknown `space_id` on an organization-wide MCP connection, shared by the
  MCP server and the chat's local tools.
- **`ResolvedChatAttachment.spaceId`** (`@appstrate/core/chat-contract`, #1886): the space the
  attachment's file belongs to, where it resolved.
- **`ENTER_SPACE_PARAM`** (`@appstrate/core/chat-contract`, #1886): the web shell's query parameter
  that enters a space when an in-app link opens (`?enterSpace=`), shared by the shell's lists and
  the run links the chat persists into a conversation.

### Fixed

- **`createAjv`** (`@appstrate/core/ajv`) no longer registers ajv-formats' `formatMinimum` /
  `formatMaximum` / `formatExclusive*` keywords: they are not JSON Schema 2020-12 and threw a
  `TypeError` at validation time. All formats stay.

### Removed

- **`EnforcedChatSkill`, `EnforcedChatSkillRef`, `MAX_ENFORCED_CHAT_SKILLS`,
  `CHAT_SKILLS_CONTENT_BUDGET_CHARS`** — BREAKING (`@appstrate/core/chat-contract`), and
  **`PlatformServices.loadEnforcedChatSkills`, `PlatformServices.listEnforcedChatSkills`**
  (`@appstrate/core/module`). Space-enforced chat skills are removed (#2265): a conversation
  spans several spaces, so a per-space imposition has no single space to read from.
  `CHAT_SKILLS_CONTENT_BUDGET_CHARS` moves into the chat module, its only consumer.
- **`bundleMcpServer`, `BundleMcpServerInput`, `BundleMcpServerResult`, `BundlerError`,
  `BunCompatProbeResult`, `BunProbeOptions`, `probeBunCompat`, `DOS_EPOCH_MS`,
  `packDeterministicZip`, `rewriteManifestForDistribution`, `suggestBundleFileName`,
  `readVendorSource`, `VendorSource`, `VendorResult`, `VENDOR_META_KEY`,
  `SOURCE_RESOLUTION_META_KEY`, `SourceResolution`, `vendorNpmPackage`, `vendorPypiPackage`,
  `resolveNpmVersion`, `resolvePypiVersion`, `pickNpmEntryPoint`, `pickPypiEntryPoint`,
  `NpmInstallSpec`, `NpmRegistryVersion`, `NpmVendorDeps`, `PypiInstallSpec`, `PypiVendorDeps`,
  `FetchPypiFn`, `FetchRegistryFn`, `InstallPackageFn`, `InstallPypiFn`** — BREAKING. The whole
  **`@appstrate/core/mcp-server-bundle`** subpath (the npm/pypi vendoring bundler for `mcp-server`
  archives) is deleted: the `mcp-server` package type is folded into the `local` integration
  (AFPS 0.13, `@afps-spec/schema` `^0.13.0`, #2220). A `local` source declares its MCP server
  inline (`source.server`: `type`, `entry_point`, `mcp_config`, advisory `tools`) and the server
  payload ships in the integration's own archive.
- **`mcpServerManifestSchema`, `McpServerManifest`, `mcpServerSchema`** — BREAKING
  (`@appstrate/core/mcp-server`, `@appstrate/core/validation`, `@appstrate/core/schemas`), with
  `schema/mcp-server.schema.json`. The `mcp-server` value leaves `PackageType`,
  `AFPS_SCHEMA_URLS`, `PACKAGE_TYPE_ROUTE_SEGMENT`, `PACKAGE_CONTENT_ENTRY` (every entry is now
  non-null, so `PACKAGE_CONTENT_FILE` is `Record<PackageType, string>`) and the permission
  resource `mcp-servers` (`mcp-servers:read|write|delete|share`).
- **`getMcpServerMcpConfigEnv`, `renderMcpConfigEnv`** — BREAKING (`@appstrate/core/mcp-server`):
  the `${user_config.*}` bridge is gone (no `user_config`, no `delivery.env.*.user_config_key`).
  The literal `mcp_config.env` is read with `getLocalServerEnv` (`@appstrate/core/integration`, see Added).
- **`dependencies.mcp_servers`** — BREAKING. It leaves `Dependencies` and `extractDependencies`
  (`DepEntry.depType` is `"skill" | "integration"`); no reader reads it any more, so a manifest
  still carrying it validates and the key is inert. A local MCP server is declared inline on its
  integration (`source.server`). `RetiredDependencyKeyUse` carries `guidance` (a sentence) instead
  of `replacement`.
- **`@appstrate/core/mcp-server-meta`** — BREAKING. The subpath is removed; every export
  (`MCP_SERVER_APPSTRATE_META_KEY`, `MCP_SERVER_RUNTIME_CAPABILITIES`, `MCP_SERVER_RUNTIMES`,
  `McpServerRuntime`, `isMcpServerRuntime`, `getMcpServerRuntime`, `effectiveMcpServerType`)
  is imported from `@appstrate/core/mcp-server`.
- **The `mcpServerTools` input** — BREAKING — of `resolveIntegrationToolCatalog`,
  `findUnexposedDefaultTools` and `validateAgentIntegrationScopes`: a local source's catalog is
  its own `source.server.tools`.

### Changed

- **`ChatAttachmentRequest`, `ChatAttachmentRead`** (`@appstrate/core/chat-contract`, #2287) —
  BREAKING: both take a required `personalSpaceId` (the caller's personal space when the caller
  reaches it, none under a role preview), and `ChatAttachmentRead` a required `chatSessionId`
  (null on an unpersisted turn). An `upload://` must be staged in `personalSpaceId`; a file the
  conversation holds there is read under `files:read` alone even outside `spaces`, and touches
  no space.

- **`ChatAttachmentRequest`** (`@appstrate/core/chat-contract`, #1886) — BREAKING: `spaceId` is gone
  and `permissions` becomes `spaces`, a list of `{ id, permissions }`, one per space the caller may
  chat in. The attachment resolves in the space its file (or upload) belongs to, which must be one
  of them. It gains a required `beforeResolve(spaceId)`: the platform calls it with that space
  before anything is created or read there, and a rejection refuses the attachment.
- **`injectedSkillsSchema`** (`@appstrate/core/chat-contract`, #1886) — BREAKING. The claim no
  longer carries a claim-wide `spaceId`: each skill's entry carries its own `spaceId`, the space its
  `skill://<spaceId>/…` URI names, and `resources/read` honours it in that space only. A claim
  minted with the old shape is malformed and ignored.
- **`PlatformServices.cleanupSessionFiles`** (`@appstrate/core/module`, #1886) — BREAKING. It takes
  the session's `orgId` after its id: `(chatSessionId, orgId, tx?)`.
- **BREAKING: the `runtime_tools` agent field is retired** (`@appstrate/core/validation`, #2199).
  `agentManifestSchema` does not declare it: `runtime_tools` is an undeclared key, which nothing
  reads. The option that tells the author and stored directions apart covers the retired
  `dependencies` keys only, and is renamed: `RetiredRuntimeToolsPolicy` → **`RetiredDependencyKeysPolicy`**,
  `ValidateManifestOptions.retiredRuntimeTools` /
  `ParsePackageZipOptions.retiredRuntimeTools` → **`retiredDependencyKeys`**, with the values
  `"reject"` and **`"tolerate"`** (was `"drop"`).

- **BREAKING: `launchRunAndWait` inline defaults** (`@appstrate/core/run-and-wait-client`,
  #2199). `dependencies.integrations["@appstrate/platform"] = PLATFORM_INTEGRATION_RANGE`
  (`"^1.0.0"`) is added when
  `dependencies.integrations` does not name that id, and
  `integrations_configuration["@appstrate/platform"] = { tools: ["log"] }` only when neither
  table names it; the caller's own entries are kept. An absent `output` defaults to the open
  object schema. The `runtime_tools` default and the refusal of a non-array
  `manifest.runtime_tools` are removed.

- **BREAKING: `@appstrate/core/runtime-tool-defs` is removed** (#2197, #2199), with
  `buildRuntimeToolDefs`, `BuildRuntimeToolDefsOptions`, `buildOutputToolDef`,
  `buildPublishFileDef`,
  `filePublishedEvent`, `FilePublishedEvent`, `FileUploader`, `PublishedFile`, `RuntimeToolDef`,
  `RuntimeToolEvent`, `RuntimeToolResult`, `RUNTIME_TOOL_EVENTS_META_KEY`,
  `CANONICAL_RUNTIME_TOOL_EVENT_TYPES` and `reEmitRuntimeToolEvents`. `output` and
  `publish_file` are harness tools of `@appstrate/runner-pi`; `log`, `note` and `pin` are tools
  of the `@appstrate/platform` system integration; the `_meta["dev.appstrate/events"]` channel
  is gone. `output` exists exactly when `readDeclaredOutputSchema`
  (`@appstrate/afps-shared/output-schema`) finds a schema.

- **BREAKING: `@appstrate/core/runtime-tools-catalog` and `@appstrate/core/runtime-event-drain`
  are removed** (#2199), with `SELECTABLE_RUNTIME_TOOLS`, `EVENT_EMITTER_RUNTIME_TOOLS`,
  `RUNTIME_TOOL_CATALOG`, `SelectableRuntimeTool`, `EventEmitterRuntimeTool`,
  `RuntimeToolCatalogEntry`, `isSelectableRuntimeTool`, `canonicalizeRuntimeToolIds`,
  `CanonicalizedRuntimeToolIds`, `createRuntimeEventDrainer`, `drainAndEmitInto`,
  `RuntimeEventDrainer`, `RuntimeEventDrainerOptions`, `DrainOptions`, `DrainAndEmitOptions` and
  `DrainLogger`. `SidecarLaunchSpec.outputSchema` and `SidecarLaunchSpec.runtimeTools`
  (`@appstrate/core/sidecar-types`) are removed.

- **BREAKING: `dropRetiredRuntimeTools`, `ValidateManifestResult.droppedRuntimeTools` and
  `ParsedPackageZip.droppedRuntimeTools` are removed** (`@appstrate/core/validation`, #2199):
  nothing drops `runtime_tools` any more, since nothing reads it.

### Added

- **`@appstrate/core/integration`**: `platformToolName(tool)`, the exposed name of a tool of
  `@appstrate/platform`; `getIntegrationSourceKind` and `getRemoteSource`, the readers of an
  integration manifest's `source`.

- **`INLINE_MANIFEST_RULE`** (`@appstrate/core/run-and-wait-client`, #2203): the sentence
  describing the defaults `run_and_wait` applies to an inline manifest, for the tool descriptions
  and prompts that state it. (#2203)

- **`PLATFORM_INTEGRATION_ID`** and **`PLATFORM_INTEGRATION_RANGE`**
  (`@appstrate/core/integration`, #2199): `"@appstrate/platform"`, the id of the system
  integration that ships the run tools, and `"^1.0.0"`, the range under which the manifests the
  platform writes on an author's behalf declare it; `isRuntimeBoundIntegration` never reads
  either.

- **Runtime-bound integrations** (`@appstrate/core/integration`, #2199).
  **`PLATFORM_META_KEY`** (`"dev.appstrate/platform"`) is the `_meta` key that binds an
  integration's MCP endpoint to the runtime executing the run; `integrationManifestSchema`
  accepts it only on an integration without `auths` and with `source.kind: "remote"`.
  **`isRuntimeBoundIntegration(manifest)`** is the one predicate that reads it (its value must
  be a JSON object, AFPS §10.1: `null` binds nothing), and
  **`findRuntimeBinding(manifest)`** is its write-path refusal for packages the platform did not
  ship.

- **`resolveIntegrationToolCatalog`** takes **`listedTools`**: the tools the running server
  listed, which stand for the catalog when the caller passes them (a remote source with
  `allow_undeclared_tools`).
- **Local server accessors** (`@appstrate/core/integration`, `@appstrate/core/mcp-server`):
  **`LocalServer`**, **`getLocalServer(manifest)`** and **`getLocalServerTools(manifest)`** read
  `source.server` of a `local` integration (`null` unless it carries `type`, `entry_point` and an
  `mcp_config` object with a string `command`); **`getLocalServerEnv(manifest)`** (in
  `@appstrate/core/integration`, `{}` for any other source) returns its literal
  `mcp_config.env`. `getMcpServerRuntime`, `effectiveMcpServerType` and
  `getMcpServerWorkspaceMount` now read the INTEGRATION manifest (`source.server` and its `_meta`),
  whose schema validates the `dev.appstrate/workspace` and `dev.appstrate/mcp-server` hints.
  `findUnexposedDefaultTools` is complete for a local source declaring `source.server.tools`. A
  `local` integration archive lacking `source.server.entry_point` is refused where archives are
  validated (`LOCAL_SERVER_MISSING_ENTRY_POINT`, replacing `MCP_SERVER_MISSING_ENTRY_POINT`).
- **`allowsUndeclaredTools(manifest)`** (`@appstrate/core/integration`): whether an integration
  declares `allow_undeclared_tools: true` (AFPS §7.8), the one reader of that flag for core and the
  platform (#2206).
- **`ApiError.with(changes)`** (`@appstrate/core/api-errors`): the same error with a new `detail`,
  `errors`, `extensions` or `cause`, every other member carried over (`retryAfter`, headers) (#2206).
- **`@appstrate/core/list-query`**: **`parseListPagination`**, **`parseListLimit`** (keyset lists: `limit`
  only), **`listResponse`**, **`ListEnvelope`** and **`ListPagination`**, so a module validates
  `limit` / `offset` (400 naming the parameter) and builds the list envelope as the platform does.
- **`@appstrate/core/model-error`: a structured reason beside the category.**
  **`MODEL_ERROR_REASONS`** and **`ModelErrorReason`** (`runtime_version_too_old`), and an
  optional `reason` on `ModelErrorClassification` that `classifyModelError` and
  `describeModelFailure` set when a `<status> <JSON body>` refusal names a known
  `error.details.error_code` (Anthropic's `claude_code_version_too_old`). The category, its
  `retryable` and the five persisted categories are unchanged. `AppstrateTurnMetadata`
  (`@appstrate/core/chat-turn-metadata`) gains the optional `errorReason`. (#2148)
- **`@appstrate/core/skill-uri`**: the `skill://` URIs of the MCP Skills extension (SEP-2640)
  as Appstrate serves them — **`SKILL_URI_PREFIX`**, **`skillFileUri`**, **`parseSkillUri`**
  (the canonical spelling only, a file path `isSafeArchivePath` accepts, a valid skill name),
  **`parseSkillUriPackage`** (the package and definition of a URI, from its package segments),
  the SEP-2640 size limits **`SKILL_MAX_FILES`** (512) and **`SKILL_MAX_TOTAL_BYTES`** (16 MiB),
  **`skillFileDigest`** (the `sha256:<hex>` digest of a served file, one computation for the
  server, the chat and the CLI),
  the `_meta` keys **`SKILL_DEFINITION_META_KEY`** (`dev.appstrate/definition`, a `skills/list`
  of drafts) and **`SKILL_LOCK_VERSION_META_KEY`** (`dev.appstrate/lock_version`, the draft an
  entry was read from), and the **`SkillAddress`**, **`SkillEntry`** and **`SkillResource`** types, shared by the API, `@appstrate/mcp-transport` and the CLI. (#2175)
- **Image MIME types in `extensionForMime`** (`@appstrate/core/naming`): `image/png`, `image/jpeg` and `image/jpg` (`jpg`), `image/gif`, `image/webp`, `image/bmp` and `image/svg+xml` (`svg`) now resolve to an extension, so spilled images are no longer extensionless. (#2120)
- **`AJV_FORMATS_OPTIONS`** (`@appstrate/core/ajv`): the ajv-formats options `createAjv` uses, so
  the RJSF validator registers the same formats and client and server agree.

- **Unauthenticated integrations** (`@appstrate/core/integration`, AFPS §7.2):
  **`isUnauthenticatedIntegration(manifest)`** — the manifest omits `auths`, so it binds no
  connection; **`findConnectionlessVariables`**, a write-path refusal of `variables` on such an
  integration, which no connection could hold. `IntegrationSpawnSpec.connection` is absent for
  one. (#2075)

- **`acquiresByConnectLogin(auth)`** (`@appstrate/core/integration`): true for an `oauth2` auth
  declaring `connect.login` (AFPS §7.7, afps-spec/afps-spec#44) — its first token is acquired by
  a token request to `token_endpoint` carrying the grant the user submits, instead of the
  authorization-code flow. `integrationManifestSchema` no longer asks such a login for `outputs`:
  that rule, and the delivery gating that reads them, stay on `custom` auths.
- **`isReservedScope(scope)`** and **`INLINE_SHADOW_SCOPE`** (`@appstrate/core/naming`):
  the package scopes the platform owns — `appstrate` (system packages) and `inline`
  (inline runs' shadow packages, `@inline/r-<uuid>`). The API refuses a reserved scope both as
  an organization slug and as the scope of an organization package.
- **`describeModelFailure`** and **`MODEL_ERROR_CATEGORIES`** (`@appstrate/core/model-error`):
  one failed model call's text read once into `{ category, retryable, status?,
providerMessage? }` — the `<status> <JSON body>` envelope of a provider refusal unwrapped
  server-side — and the category vocabulary as a runtime tuple.
- **`ValidateManifestResult.issues`** (`@appstrate/core/validation`): on an invalid
  manifest, the failures structured as **`ManifestIssue`** `{ path, message }` beside the `errors`
  strings. **`ValidationFieldError.line` / `.column`**
  (`@appstrate/core/api-errors`): the 1-based position of a file-level failure.
- **`AGENT_UI_META_KEY`** (`@appstrate/core/validation`): `"dev.appstrate/ui"`,
  the `_meta` key holding an agent's presentation (`color`).
- **`readAgentAppearance(manifest)`** (`@appstrate/core/validation`): an
  agent's identity tile, `{ icon, color }`, both always present — the manifest
  `icon` when it is a non-empty string, else `null`, and the `color` under
  `_meta[AGENT_UI_META_KEY]` when it is a palette key (`isAppearanceColor`),
  else `null` (derived from the agent id).
- **`@appstrate/core/appearance`**: the one grammar of a visual identity
  (agent, space, organization). **`parseIcon(value)`** reads an `icon` as an
  **`AppearanceIcon`** (`lucide` name, other Iconify id, image URL, or
  `emoji:<text>`), `null` when no surface can draw it — leniently: an `emoji:`
  value is drawn as written when it carries a pictograph, a regional indicator
  or a keycap and holds no whitespace within 32 UTF-16 units, read with `u`-flag
  expressions only, so the module loads and reads on browsers that cannot
  compile a `v`-flag one. The prefixes
  **`LUCIDE_ICON_PREFIX`** and **`EMOJI_ICON_PREFIX`**;
  **`normalizeEmoji(value)`**, the RGI form of one emoji or `null` (beyond 32
  UTF-16 units, before any work), only U+FE0F added or removed: a superfluous
  one dropped, a missing one inserted after each text-default pictograph or
  keycap base (`👍️` → `👍`, `❤` → `❤️`, `1⃣` → `1️⃣`, `👁‍🗨` → `👁️‍🗨️`), its
  `\p{RGI_Emoji}` expression compiled on first call. The palette
  **`APPEARANCE_COLORS`** / **`AppearanceColor`** with **`isAppearanceColor`**,
  **`derivedColor(seed)`** (a stable hue from an entity id, never `neutral`)
  and **`resolveColor(color, seed)`** (`null` means derived). An uploaded icon
  image: **`isIconImage(value)`**, a base64 data URI of one of
  **`ICON_IMAGE_TYPES`** (`image/webp`, `image/png`) whose bytes are that type,
  within **`ICON_IMAGE_MAX_BYTES`** (12 000) and **`ICON_IMAGE_MAX_SIZE`**
  (256 px), its type and size read by **`imageSize(bytes)`** (a WebP's first
  chunk, a PNG's `IHDR`). The write-side Zod schemas
  **`appearanceIconSchema(forms)`** (one of the **`IconForm`**s `lucide`,
  `emoji`, `image`, at most **`ICON_MAX_LENGTH`** (16 384) characters; it
  parses an emoji to its RGI form) and
  **`appearanceColorSchema`**.
- **`unwrapMcpResult(value)`** (`@appstrate/core/mcp-result`): the payload inside
  an MCP tool result — a `CallToolResult`, a bare content array or a JSON
  string — recovered even when a prose text part (the turn-budget note) follows
  it.
- **`realtimeRunsUrl({ orgId, spaceId, runId?, channels?, verbose?, viewAs? })`**
  (`@appstrate/core/realtime-url`): the URL of the realtime SSE stream, org-wide
  or one run's, scope and role preview carried in the query.
- **`isModelSelectable(model)`** (`@appstrate/core/model-selectable`): whether a
  listed model can be picked — enabled, and its credential not flagged for
  reconnection.
- **`relativeAge(iso, now)`** and **`RelativeAgeUnit`** (`@appstrate/core/format`):
  how long ago a timestamp was, as a rounded `{ unit, count }` the caller words
  in its own language.
- **`listenConnectCompletion(target, onCompletion, host)`**, **`connectPopupName(packageId)`**
  and **`CONNECT_POPUP_FEATURES`** (`@appstrate/core/connect-handshake`): the
  completion listener both connect surfaces share (origin-checked `postMessage`
  plus `BroadcastChannel`), the per-integration popup window name, and the one
  popup size.

### Changed

- **`extensionForMime`**: `image/jpeg` now returns `jpg` (platform-named inline inputs: `.jpeg` → `.jpg`) and `image/svg+xml` returns `svg` (was `xml`). (#2120)
- **Requires `@afps-spec/schema` `^0.12.0`** (was `^0.10.0`): `auths` is optional (AFPS §7.2,
  an empty map stays invalid); a `{$credential.<field>}` in `source.remote.url` stays invalid.
- **BREAKING: `ConnectionResolutionErrorCode` gains `auth_key_on_unauthenticated_integration`**
  (`@appstrate/core/integration`, in `CONNECTION_RESOLUTION_ERROR_CODES` and so in
  `MISSING_INTEGRATION_CONNECTION_CODES` and `READINESS_ERROR_CODES`) — the agent sets an
  `auth_key` on an integration that declares no auth method (AFPS §4.4 MUST), which it may have
  lost after the agent was saved. Always an error, carrying `requiredAuthKey`: no connection
  clears it. Exhaustive switches over the union must handle it.
- **BREAKING: `IntegrationSpawnSpec.manifest.server.vendored` and `IntegrationBootReport.spawned[].vendored`
  removed** (`@appstrate/core/sidecar-types`): no spawn spec ever carried the field to the
  sidecar, so the boot report never set it. The AFPS manifest field `source.server.vendored` is
  unchanged.
- **`acceptsCompletionMessage`** (`@appstrate/core/connect-handshake`) is now a
  type guard: a `true` narrows `event.data` to `IntegrationConnectCompletion`.
- **BREAKING: `ConnectionResolutionErrorCode` gains `connection_set_too_large`**
  (`@appstrate/core/integration`, in `CONNECTION_RESOLUTION_ERROR_CODES` and so in
  `MISSING_INTEGRATION_CONNECTION_CODES` and `READINESS_ERROR_CODES`) — the set an
  admin pin or an enforced org default imposes plus the connections a selection
  adds to it would bind more than `MAX_CONNECTIONS_PER_INTEGRATION`; the union is
  refused, never truncated. `source` is the adding layer and `boundConnectionIds`
  the deduped union. An imposed set is no longer narrowed: a launch override
  naming only its members, or `[]`, adds nothing and the whole set binds;
  `override_outranked` now means an override adding a connection to a set that
  allows no addition. Exhaustive switches over the union must handle it. (#2043)
- **BREAKING: `OVERRIDE_REFUSAL_CODES` / `OverrideRefusalCode` lose
  `required_integration_unbound`** (`@appstrate/core/integration`) — `[]` on a
  `required` integration is no longer refused at the write: under an imposed set
  it adds nothing and the set satisfies the integration. Where nothing imposes
  one, resolution answers `required_integration_unbound` (a
  `ConnectionResolutionErrorCode`, unchanged) as a 409 item instead. (#2043)

### Fixed

- **`schema/*.schema.json`** (`@appstrate/core/schemas`) are generated from the JSON Schemas
  `@afps-spec/schema` publishes, plus the fields core redefines, instead of from the Zod schemas
  alone, which dropped the cross-field rules AFPS writes in JSON Schema. The integration schema
  now refuses what its Zod schema refuses — an empty `auths` map, a `none` source or
  `required_scopes` without `auths`, among others — and the mcp-server schema keeps
  `manifest_version: "0.4"` for a `uv` server.

## [16.0.0] — 2026-10-14

### Added

- **`MODEL_BINDINGS`** / **`ModelBinding`** and **`MODEL_CREDENTIAL_OWNERS`** /
  **`ModelCredentialOwner`** (`@appstrate/core/model-payer`): whose credential
  serves a listed model, `system` | `org` | `user` | `managed` (`MODEL_PAYERS`
  plus `managed`, an alias), and who owns a stored model credential, `org` |
  `user`, a subset of `ModelPayer`.
- `findCleartextInjectedCredentials(manifest, isTrustedHost?)`
  (`./integration`): the `http://` `authorized_uris` entries of the auths
  that inject a credential over HTTP, as write-path issues. `isTrustedHost`
  exempts a host the operator designated as internal.
- **`findUnexposedDefaultTools(manifest, mcpServerTools?)`**
  (`@appstrate/core/integration`): the write-path rule listing a manifest's
  `default_tools` entries the platform can prove unexposed, each once. On
  every source, a name `hidden_tools` lists, a `connect.tool` references, or
  the upload companion of a hidden `api_call`. Beyond that, a name outside the
  canonical catalog (`resolveIntegrationToolCatalog`) where it is known: a
  `none` source carrying no `_meta` key, at any depth, outside the
  `dev.appstrate/` namespace, a `local` source when `mcpServerTools` (the
  referenced mcp-server's `tools[]`) is passed, and a `remote` source that
  declares a `tools_policy`, which bounds the default as it bounds an agent's
  explicit selection. `integrationManifestSchema` applies the rule to `none`
  alone. (#1923)
- **`resolveScopeToolSelection(agentSelection, manifest)`**
  (`@appstrate/core/integration`): the tool selection an agent's OAuth scopes
  are inferred from, to pass as `agentTools` to `requiredScopesForAgent` and
  `missingScopesForConnection`. `"*"` when the effective selection
  (`resolveEffectiveToolSelection`) is the wildcard, written or inherited from
  `default_tools`; else the agent's own array, `[]` when it wrote none. Tool
  names inherited from `default_tools` contribute no scope. (#1923)
- **`credential-proxy:call-own`** (`@appstrate/core/permissions`): `call-own` gates a call to
  `/api/credential-proxy/proxy` outside a run on the caller's own connections
  only; `credential-proxy:call` is unchanged and implies it.
  `CoreResources["credential-proxy"]` is `"call" | "call-own"`, and
  `CorePermission` and `SpaceLevelPermission` gain the string. (#1894, #1963)
- **`withImpliedPermissions(held)`** (`@appstrate/core/permissions`): `held`
  plus every permission a held one implies. The implications are
  `runs:read-all` ⇒ `runs:read` and `credential-proxy:call` ⇒
  `credential-proxy:call-own`; other strings pass through. (#1963)
- **`READINESS_ERROR_CODES`** / **`ReadinessErrorCode`**
  (`@appstrate/core/integration`): every code an `errors[]` item of the
  connection-readiness read carries, the resolver's error codes plus
  `agent_not_active`. **`OVERRIDE_REFUSAL_CODES`** / **`OverrideRefusalCode`**:
  what a launch override key is refused over at the write,
  `undeclared_connection_override` and `undeclared_dependency_override` (both
  new) and `required_integration_unbound`, each a 400 item on
  `connection_overrides.<id>` or `dependency_overrides.<id>`. (#1914)
- **`INSUFFICIENT_SCOPES_REMEDIES`** / **`InsufficientScopesRemedy`**
  (`@appstrate/core/integration`): how an `insufficient_scopes` item clears,
  `new_connection` | `upgrade_or_new` | `rebind_by_admin` |
  `rebind_by_schedule_owner`, carried as `ResolutionFieldError.remedy`
  (`@appstrate/core/api-errors`). (#1913)
- **`CONNECTION_SCOPE_FITS`** / **`ConnectionScopeFit`**
  (`@appstrate/core/integration`): a connection's grant against an agent's
  selection, least privilege first: `exact` | `unjudged` | `broader` |
  `missing`. (#1913)
- **`SCOPE_TOKEN_RE`**, **`scopeTokenSchema`** and **`findInvalidScopeTokens`**
  (`@appstrate/core/integration`): one OAuth scope as an RFC 6749 §3.3
  `scope-token`, and the write-path rule listing a manifest's scopes that are
  not one (`default_scopes`, `scope_catalog` values,
  `tools_policy.*.required_scopes`). `validateAgentIntegrationScopes` applies
  the same rule to an agent's `scopes`, reporting `invalid_format`
  (added to `AgentIntegrationScopeError.code`). (#1913)
- **`isSecretField`** (`@appstrate/core/form`): whether a credential field is a
  secret, `writeOnly` or `format: "password"`. (#1913)
- **`IntegrationConnectCompletion.scopesDenied`**
  (`@appstrate/core/connect-handshake`): the scopes a connect flow requested
  that the consent left out, on a successful completion. (#1913)

- **`code`** and **`arguments`** on every `launchRunAndWait` refusal decided
  before dispatch (`@appstrate/core/run-and-wait-client`): the payload is
  `{ code, error, arguments }`, `code` being a **`RunAndWaitArgumentCode`**
  (`missing_argument`, `unknown_argument`, `invalid_argument`) and `arguments`
  naming the faulty arguments (`input`, `manifest`, `scope`, an unknown name,
  …). An `unknown_argument` refusal also carries `accepted`, the declared
  argument names. A launch the route rejected stays `{ status, body }`. (#1911)
- **`MODEL_PAYERS`** / **`ModelPayer`** (`@appstrate/core/model-payer`): who
  pays a model call, `system` | `org` | `user`, in `credential_source` enum
  order. **`orgSettingsReadSchema`** (`@appstrate/core/permissions`): the org
  settings as served, with `personal_model_credentials` read as its effective
  value (`true` when absent). The stored and PATCH shape `orgSettingsSchema` is
  unchanged.

- **`personal_model_credentials` org setting** (`orgSettingsSchema`, absent =
  allowed) and the **`model-provider-credentials:connect`** permission action
  (`@appstrate/core/permissions`): a member brings their own model credential.
  `false` refuses new personal credentials, and the resolution chain ignores
  existing ones. (#1875)
- **`required?: boolean`** on `ManifestIntegrationEntry` and
  `IntegrationConfiguration` (`@appstrate/core/dependencies`, AFPS §4.4,
  afps-spec#28): the agent needs at least one connection of that integration
  to run. Read by `parseManifestIntegrations`, written by
  `writeManifestIntegrations`. Unrelated to an integration auth's
  `_meta["dev.appstrate/auth"].required`. (#1830)
- **`CONNECTION_RESOLUTION_WARNING_CODES`** (`not_connected`,
  `must_choose_connection`, `auth_key_mismatch`, `integration_not_active`,
  `integration_unbound`), **`ConnectionResolutionWarningCode`** and
  **`ConnectionResolutionWarning`** (`@appstrate/core/integration`): a
  declared, non-required integration the run starts without carries the code
  the same state raises as an error on a `required` integration, with the same
  fields. Only `integration_unbound` has no error twin: a cascade layer
  (`source`) chose `[]`. (#1830, #1848)
- **`CONNECT_FLOW_CODES`** (`@appstrate/core/integration`; `not_connected`,
  `auth_key_mismatch`, `needs_reconnection`, `insufficient_scopes`): the codes
  a connect flow resolves. An `auth_key_mismatch` item carries `auth_key` and
  `required_scopes`, the agent's own auth to connect. (#1848)
- **`INTEGRATION_MANIFEST_FAILURE_CODES`**,
  **`MISSING_INTEGRATION_CONNECTION_CODES`** and
  **`MissingIntegrationConnectionCode`** (`@appstrate/core/integration`): every
  code an `errors[]` item of a `409 missing_integration_connection` carries —
  resolution errors, manifest failures and `remote_binds_one_connection`.
  (#1848)
- **`RunIntegrationUnbound`** (`{ integrationId, code, source? }`) and
  **`runIntegrationsUnboundSchema`** (`@appstrate/core/integration`): every
  read of `runs.integrations_unbound` parses with it. (#1849)
- **`RunStatusChangeParams.integrationsUnbound?: RunIntegrationUnbound[]`**,
  set on `started` when the run recorded its connection resolution. (#1849)
- **`CREDENTIAL_FAILURE_CAUSES`** and **`CredentialFailureCause`**
  (`@appstrate/core/sidecar-types`): why the platform did not return a
  refreshed credential, carried as the RFC 9457 `cause` extension member of the
  internal credential `410`/`502`. (#1853)
- **The run-and-wait client (`@appstrate/core/run-and-wait-client`) carries
  the launch's `warnings`** onto every payload it returns (preliminary,
  terminal and timed out), `[]` when none, as REST `LaunchWarnings` does.
  The documented payload becomes
  `{ id, packageId, status, done, result?, error?, warnings }`. (#1830, #1851)
- **`enrichTerminalRunAndWaitStep`** and **`RUN_AND_WAIT_RESUME_INSTRUCTION`**
  (`@appstrate/core/run-and-wait-client`): the files and truncation of a
  terminal step (applied only when `done`), and the next-step instruction of a
  `done: false` step. (#1851)

- **`ALIAS_BACKING_API_SHAPES`** (`@appstrate/core/model-swap`): every
  `AliasBackingApiShape`, the vendor protocols a provider can declare. (#1846)
- **`releaseVersion`** (`@appstrate/core/image-ref`) is exported: the
  release-version predicate of the runtime-image trio rule (normalizes a
  leading `v`; `undefined` for `dev`, build stamps and alias tag families). The
  Firecracker runner handshake applies the same rule through it. (#1852)

- **`ChatUsageRecord.tiers`** (`@appstrate/core/chat-contract`), optional: the
  per-tier bands (`TokenUsage.tiers`) of a chat turn summed over several model
  calls, so the platform prices each call at its tier instead of the base
  rate. (#1552)

- **`ModelGenerationCapabilities.reasoning.off`**, **`MODEL_REASONING_OFF_BEHAVIOURS`**
  and **`ModelReasoningOff`**
  (`@appstrate/core/model-generation`): what reasoning level `off` puts on the
  wire — `disables` (an explicit reasoning-off parameter) or `unsent` (no
  reasoning parameter; the server keeps its own default, and some models still
  reason). Optional: absent when the model does not reason, does not take
  `off`, or when what it sends is not known. (#1774)

### Changed

- **BREAKING: `AuthResolution`** (`@appstrate/core/module`) is a union of an
  inline resolution and a deferred one (`deferOrgResolution: true`), each
  declaring its ceiling in one place, where 15.0.0 accepted any mix. Inline,
  `permissions` is the ceiling over `orgRole` (or the whole grant without one),
  and `scopeCeiling` is absent. Deferred, there is no `orgRole`, `permissions`
  is empty, and the new **`scopeCeiling`** is the ceiling over the org role
  resolved later (absent, the caller is uncapped). A strategy that sets
  `orgRole` or a non-empty `permissions` on a deferred resolution, or
  `scopeCeiling` on an inline one, fails to compile, and the pipeline answers
  one the compiler never saw with a 500. `deferOrgResolution` is `true`,
  `false` or absent: a non-literal `boolean` no longer type-checks. A deferred
  resolution that carried `orgRole` with `permissions` as its ceiling declares
  that list as `scopeCeiling` instead; the `X-Org-Id` middleware already
  replaced the role. (#1911, #1963)

- **BREAKING: `ConnectionCandidate`** (`@appstrate/core/integration`) requires
  `scopesGranted` and `missingScopes`, and a
  `ResolutionFieldError.candidate_connections` item
  (`@appstrate/core/api-errors`) `scopes_granted` and `missing_scopes`: what
  each candidate holds and what the agent's selection misses on it. (#1913)

- **BREAKING: `findUnevaluableExpressions`** (`@appstrate/core/integration`)
  refuses a `connect.login` request `body` holding a `{{name}}` with no
  `content_type` / `Content-Type` an encoder covers (JSON, form, XML,
  multipart with a boundary, `text/plain`) and written without a `{{name}}`,
  and a login header name written twice in different case, through
  afps-shared's `loginBlockIssues`. (#1915)
- **Breaking for module consumers:** the `credentialSource` unions in
  `BeforeUsageParams`, `LlmUsageLedgerRow` and `PlatformServices.usage.list`,
  and `RunStatusChangeParams.modelSource`, now take `ModelPayer`, which adds
  `"user"`. A chat turn reports the owner of the credential it spends:
  `"user"` for a member's own key or subscription, `"org"` for an organization
  one (a subscription turn always reported `"org"`).

- **BREAKING: the chat platform services take the session user.**
  `PlatformServices.resolveChatModel(orgId, presetId, userId)` and
  `checkUsageAllowed({ …, userId })` (`@appstrate/core/module`): a member's own
  subscription serves a model the organization leaves unbound, and a turn on
  such a model the user holds no credential for is refused with
  `model_credential_required`. Out-of-tree modules that call either seam must
  pass the session user.
- **BREAKING: `SubscriptionChatModel.credentialId` and
  `ChatUsageRecord.credentialId`** (`@appstrate/core/chat-contract`), both
  required: the credential a subscription turn spends, recorded in
  `llm_usage.credential_id` (`null` in a usage record with none).
- **BREAKING: `PlatformServices.checkUsageAllowed` takes no `subscription`
  flag** (`@appstrate/core/module`): the platform derives the turn's
  `credentialSource` from the model it resolves for the session user. A caller
  still passing `subscription` fails to typecheck.
- **BREAKING: `IntegrationSpawnSpec.egress.declaredUris: string[]`**
  (`@appstrate/core/sidecar-types`): the auth's `authorized_uris` as the
  manifest declares them, which the sidecar's runner egress listeners read to
  exempt an `EGRESS_ALLOW_INTERNAL_HOSTS` host
  (`docs/architecture/SIDECAR.md`, "Runner egress allowlist"). (#1819)
- **Requires `@afps-spec/schema` `^0.9.0`** (was `^0.8.0`), which declares
  `integrations_configuration.<id>.required` as a boolean (afps-spec#28): a
  manifest whose `required` is not a boolean fails validation. (#1830)
- **BREAKING: `ConnectionResolutionErrorCode` gains
  `required_integration_unbound` and `integration_not_active`**
  (`@appstrate/core/integration`, both in `CONNECTION_RESOLUTION_ERROR_CODES`):
  an integration the agent marks `required` whose winning cascade layer binds
  no connection (`[]`), or which is switched off in the space. Exhaustive
  switches over the union must handle both. (#1830)
- **BREAKING: `ConnectionResolutionResult` gains a required `warnings`**
  (`ConnectionResolutionWarning[]`, `@appstrate/core/integration`), and a
  `ResolvedConnectionMap` may map an integration to `[]`: declared, bound to no
  connection (a non-required integration switched off in the space included).
  A missing key still means inert. A producer of the result must set
  `warnings`. (#1830)
- **`writeManifestIntegrations` (`@appstrate/core/dependencies`) merges each
  configuration onto the one already in the manifest**: keys it does not
  model (`_meta`, extensions) are kept instead of dropped. (#1830)
- **`ResolutionFieldError` (`@appstrate/core/api-errors`) gains `source?`**,
  the cascade layer concerned, and also describes a launch response's
  `warnings` items. (#1830, #1848)
- **`gone()`** and **`badGateway()`** (`@appstrate/core/api-errors`) take an
  optional `extensions` argument, like `conflict()`. (#1853)

- **BREAKING: `tokenUsageSchema`** (`@appstrate/core/token-usage`) validates
  the optional `tiers` of a `TokenUsage` (`@appstrate/afps-shared`
  `TokenUsage.tiers`) with afps-shared's `isTokenUsageTiers` (at most 16 bands,
  strict keys, a positive integer `input_tokens_above` unique across bands,
  non-negative integer counters). It previously stripped the field. Malformed
  bands are dropped and the counters kept: the snapshot still parses. (#1552)
- **BREAKING: `tokenUsageSchema`** (`@appstrate/core/token-usage`) is a Zod
  pipe over afps-shared's `parseTokenUsage` (`z.unknown().transform(...)`), no
  longer a `z.object`: `.shape`, `.extend()` and `.strict()` are gone, and a
  fractional counter now fails the parse. (#1846)

- **BREAKING: `modelCostSchema`** (`@appstrate/core/module`) refuses a rate
  card whose tiers break the rule its usage bands follow: `inputTokensAbove` must be an
  integer (was any positive number), and `tiers` holds at most
  `MAX_TOKEN_USAGE_TIERS` (16) entries with unique thresholds. Such a card
  would otherwise have every band of its usage dropped and price at the base
  rate. (#1552)

- **BREAKING (types): `keyof TokenUsage` includes `tiers`**
  (`@appstrate/core/token-usage`, re-exported from afps-shared). `TokenUsage`
  is the four counters plus the optional `tiers` bands, so a
  `Record<keyof TokenUsage, number>` or a loop over its keys that treats every
  key as a counter does not typecheck. Iterate `TOKEN_USAGE_COUNTERS`
  (`@appstrate/afps-shared/token-usage`) for the counters.

- **Requires `@appstrate/afps-shared` `^0.13.0`** (was `^0.12.0`): the
  `tiers` validation above is its `isTokenUsageTiers`, and `parseTokenUsage`
  is its own. (#1552, #1846)

- **BREAKING: a `done: false` step carries no `error`**
  (`waitForRunAndWaitCompletion`, `projectRunAndWaitPayload`,
  `@appstrate/core/run-and-wait-client`). `done` is the only discriminant:
  `result` and `error` are set only when `done`, and `error` only reports the
  run's failure. The old "run_and_wait timed out …" error read like the run's
  own `timeout` status, and a caller that relaunched on it duplicated a run
  still going. (#1844, #1851)
- **The wait poll sends the remaining seconds and the server clamps them**
  (`@appstrate/core/run-and-wait-client`). (#1851)
- **`launchRunAndWait` (`@appstrate/core/run-and-wait-client`)**: a refusal's
  code holds for every argument it lists. When `scope` and `name` are one
  absent and the other unusable, the refusal lists the absent one alone as
  `missing_argument` (it used to list both as `invalid_argument`). (#1925)

## [15.0.0] — 2026-10-08

### Added

- **Connection variables (AFPS §7.12)** in `findUnevaluableExpressions`
  (`@appstrate/core/integration`): a `{$variable.<name>}` naming a declared
  variable is evaluable in a delivery template and in `authorized_uris`; an
  undeclared variable is reported there, and a login request still refuses
  every `{$…}`. The credential rules of
  `integrationManifestSchema` (declared, required, refused on oauth2 and
  `connect`) stay on `{$credential.<field>}` references.

- **`PiModelDialect`** and **`isPiModelDialect`**
  (`@appstrate/core/sidecar-types`): what of a Pi registry record shapes a
  request beyond the resolved values, as the platform hands it to a model
  builder (`name`, `thinkingLevelMap?`, `compat?`), and its shape check. (#1706)
- **`formatBytes(bytes, locale?)`** (`@appstrate/core/format`): the optional
  locale localises the unit names and the decimal separator (`fr` →
  `2,0 Ko`). Without it the output is unchanged.

### Changed

- **Requires `@appstrate/afps-shared` `^0.12.0`** (14.0.0 declared `^0.10.0`): the
  `authorized_uris` rules moved to its `./authorized-uris` subpath (0.11.0),
  and connection variables arrived (0.12.0). No core export changes. (#1763)
- **`findUnboundedInjectedCredentials` (`@appstrate/core/integration`)
  refuses an `authorized_uris` wildcard that is not under a literal
  registrable domain**, judged with the Public Suffix List (ICANN and private
  sections), through `@appstrate/afps-shared` 0.11.0: `https://*.co.uk/**`
  and `https://*.github.io/**` are refused, `https://*.example.com/**` and
  `https://*.example.co.uk/**` still pass. No API change; a behaviour change:
  a manifest that passed may be refused on its next write. (#1656)
- **`findUnevaluableExpressions` (`@appstrate/core/integration`) refuses
  every `connect.login` form `@appstrate/afps-shared`'s `loginBlockIssues`
  now refuses** (see its CHANGELOG; AFPS §7.7 evaluation profile).
  No API change; a behaviour change: a manifest that passed may be refused on
  its next write. (#1773)
- **`integrationManifestSchema` no longer checks the jsonpath subset of
  `connect.login` selectors and criteria**: `findUnevaluableExpressions` (write
  paths) and the login engine (connect start) refuse them, so a stored manifest
  holding one still parses. `identity_claims` is still checked by the schema.
  (#1773)

- **`MAX_CONNECTIONS_PER_INTEGRATION`** (`@appstrate/core/integration`) is
  now `20` (was `10`): the cap on the connections one declared integration
  binds in a run. (#1804)

- **BREAKING: `ModelSwapBacking` gains a required `dialect`**
  (`PiModelDialect | null`, `@appstrate/core/sidecar-types`): the
  sidecar builds the backing from it and no longer reads a record by
  `providerId`. A producer of `ModelSwap` descriptors must set it, `null`
  when Pi keeps no record of the backing. (#1706)
- **BREAKING: each `IntegrationSpawnSpec` auth entry gains a required
  `variables`** (`Record<string, string>`, `@appstrate/core/sidecar-types`):
  the connection's variables (AFPS §7.12), which the sidecar substitutes for
  `{$variable.<name>}`. A producer of spawn specs must set it, `{}` when the
  connection has none. (#1811)

### Fixed

- **`parseBody` (`./api-errors`) reports a missing body field as
  `errors[].code: "required"` when its schema rejects `undefined`**; since
  Zod 4 it reported `invalid_type`, `invalid_value` or `invalid_union`. A
  missing discriminator, an object-level `.refine(…, { path })` and
  `z.coerce.number()` keep their code. `zodIssuesToFieldErrors` callers that
  parse themselves need `reportInput: true`. Clients should branch on
  `required`. (#1790)

## [14.0.0] — 2026-10-05

### Added

- **`findUnboundedInjectedCredentials`**, **`findUnevaluableExpressions`**
  and **`AuthManifestIssue`** (`@appstrate/core/integration`): two
  manifest-level finders returning `AuthManifestIssue[]`, each issue located
  per auth (`authKey`, `path`, `message`). The first is the write-path rule
  listing each auth that injects a credential under `allow_all_uris`, with no
  `authorized_uris`, or with an entry that leaves the host to the caller
  (malformed included); it needs `@appstrate/afps-shared`
  `isHostUnboundedUriPattern` / `injectsHttpCredential`. The second is the
  write-path rule listing each expression the platform does not evaluate: in
  a delivery template (`http`, `env`, `files`) or in `authorized_uris`, any
  `{$…}` but `{$credential.<field>}`; in `connect.login`, what
  `loginBlockIssues` refuses. It needs `@appstrate/afps-shared`
  `./runtime-expression` and `./credential-template`.
  `integrationManifestSchema` runs neither. (#1641)
- **The connection-resolution vocabulary is exported as runtime values**
  (`@appstrate/core/integration`): `CONNECTION_RESOLUTION_SOURCES` and
  `CONNECTION_RESOLUTION_ERROR_CODES`, from which the
  `ConnectionResolutionSource` / `ConnectionResolutionErrorCode` unions now
  derive, and `resolvedConnectionMapSchema`, the Zod schema of the persisted
  `ResolvedConnectionMap` snapshot. (#1641)
- **`./ssrf` re-exports two new `GuardedFetchOptions` and one
  `SsrfBlockedError` field**, through `@appstrate/afps-shared` 0.10.0:
  `forwardCredentials(url)` keeps the credential headers, Cookie and body
  across an origin change it approves (default: stripped);
  `followRedirects: false` returns the first response even when it is a
  redirect; `SsrfBlockedError.hop` is the refused hop of the chain (0 = the
  initial URL). Additive. (#1641)

### Changed

- **`@appstrate/afps-shared` range moves from `^0.9.2` to `^0.10.0`**, which
  carries the exports below (published first). (#1641)

### Fixed

- **`encodePairingToken` and `decodePairingToken` (`./pairing-token`) accept
  a loopback `platformUrl` under any `*.localhost` name and `http://[::1]`**
  (RFC 6761 §6.3). Plain HTTP was let through for `localhost`, `127.0.0.1`
  and `0.0.0.0` only; the `::1` comparison never matched a bracketed IPv6
  hostname. A trailing-dot name (`foo.localhost.`) is still refused. (#1648)

### Security

- **BREAKING: `isBlockedHost` (`./ssrf`) blocks more IPv6**, through
  `@appstrate/afps-shared` 0.10.0. An IPv4 embedded in NAT64 `64:ff9b::/96`
  (RFC 6052), 6to4 `2002::/16` (RFC 3056) or the SIIT IPv4-translated form
  `::ffff:0:0:0/96` (RFC 2765) is judged as that IPv4, like an IPv4-mapped
  one; the local-use NAT64 prefix `64:ff9b:1::/48` (RFC 8215), site-local
  `fec0::/10`, multicast `ff00::/8`, and an IPv6 literal that does not expand
  to eight groups are blocked. (#1641)

## [13.0.0] — 2026-09-30

### Added

- **New export `selectedApiCallConfigs(manifest, selection)`
  (`@appstrate/core/integration`)** — the `ApiCallConfig`s a tool selection
  grants: all under `"*"`, else each whose `api_call` or `api_upload` companion
  the selection names (the pair is granted together); `undefined` grants none.
  Pass the effective selection (`resolveEffectiveToolSelection`).
- **New export `MAX_CONNECTIONS_PER_INTEGRATION` (`@appstrate/core/integration`)** —
  the cap on how many connections one declared integration may bind in a single
  run (10). Enforced at every WRITE (pins, org defaults, run and schedule
  overrides), never in the resolver: the cascade only echoes a set a write
  already validated, and the fallback produces at most one.
- **`ConnectionResolutionError` gains optional `boundConnectionIds: string[]`**
  (`@appstrate/core/integration`) — every connection the winning cascade layer
  tried to bind, in its order. Set when every member was reachable but the set
  still could not bind: a member failing its health check (e.g.
  `insufficient_scopes`). Additive.
- **`PlatformServices.loadEnforcedChatSkills`** and
  **`PlatformServices.listEnforcedChatSkills`** (`@appstrate/core/module`, #1586) —
  the skills a space enforces on its chat conversations: its active skills whose
  placement is chat-enforced, sorted by id, at their latest published version,
  read with platform authority whatever the caller's `skills:*` grants. `load`
  returns each SKILL.md; `list` returns names only, from the database. Both reject
  on failure, so the chat refuses the turn instead of running it without the
  space's policy. New required members: the platform implements them, modules
  only call them.

- **`EnforcedChatSkillRef`**, **`EnforcedChatSkill`**,
  **`CHAT_SKILLS_CONTENT_BUDGET_CHARS`** and **`MAX_ENFORCED_CHAT_SKILLS`**
  (`@appstrate/core/chat-contract`, #1586) — an enforced skill without and with
  its content (`content` is null only when no published version resolves; a read
  failure rejects), the characters the SKILL.md bodies of one chat turn share
  (64 000, enforced first), and the number of skills a space may enforce (3).

- **`versionEtag`** and **`parseVersionEtag`** (`@appstrate/core/etag`, new
  subpath, #1586) — the strong `"<n>"` entity-tag the platform stamps on a
  package draft's `lock_version`, and its parser, which accepts exactly the tags
  `versionEtag` produces (`null` for any other, leading zeros and weak tags
  included).

- **`CHAT_LOOPBACK_AUTH_METHOD`**, **`injectedSkillsSchema`**, **`InjectedSkills`**,
  **`InjectedSkill`** and **`INJECTED_SKILLS_AUTH_EXTRA`**
  (`@appstrate/core/chat-contract`, #1586) — the chat loopback's auth method
  (moved from the chat module) and the claim its turn bearer carries under that
  `authExtra` key: the turn's `spaceId` and, per skill, the published `version`
  or the draft's `lockVersion` it injected (types inferred from the Zod schema).
  The platform's `read_skill` honours it only from that auth method, in that
  space, while the caller holds `chat:write` there, and serves a draft only at
  the `lockVersion` injected (409 `injected_draft_changed` once it moved).

- **`dedupeLabel` takes an optional `{ maxLength }`** (`@appstrate/core/dedupe-label`)
  — with `maxLength` every candidate fits it, the base cut to leave room for its
  ` (n)` suffix (UTF-16 units, on a code-point boundary, trailing whitespace
  trimmed when cut; a label within the limit is returned as is). Without
  the option `dedupeLabel` behaves as before.

- **`org-integrations:configure`** (`@appstrate/core/permissions`, #1264) — a new
  org-level core resource: managing the org-wide integration OAuth clients (and the
  org-tier default among them) that every space inherits. The org half of
  `integrations:configure`, which now covers per-space clients and defaults only.
  Session-only like it: the platform grants it to `owner` and `admin` and never to
  an API key.

### Changed

- **`integrationManifestSchema`** (`@appstrate/core/integration`, issue #1627)
  accepts URL-form templated `authorized_uris` entries — exactly one
  `{$credential.<field>}` at index 0, followed by nothing or a `/` path without
  placeholders (`{$credential.site_url}/**`) — alongside the `scheme://`
  authority form, and no longer refuses a templated entry (either form) on an
  auth exposing `api_call`: its consumers pin only the declared literal
  entries, never a rendered one. The field rules (declared and required) and
  the `connect` / `oauth2` prohibitions are unchanged. Uses
  `parseUrlFormPattern` (`@appstrate/afps-shared/credential-template`), new in
  `@appstrate/afps-shared@0.9.2` (published 2026-09-30); the dependency range
  moves from `^0.9.1` to `^0.9.2`.
- **BREAKING: `ConnectionResolutionErrorCode` gains `override_outranked`**
  (`@appstrate/core/integration`) — a launch override (run or schedule) naming
  a connection outside the set an admin pin or an enforced org default binds
  for that integration. Previously the governing layer silently won; now the
  launch is refused. An override naming a subset of the governing set binds
  that subset. `source` is the override's layer. Exhaustive switches over the
  union must handle it.

- **`ConnectionResolutionError.source` names the failing layer on every
  layer-bound code** (`@appstrate/core/integration`) — previously set only on
  `insufficient_scopes`; now on `needs_reconnection`, `insufficient_scopes`,
  `auth_serves_no_selected_tool`, `pinned_connection_unavailable`,
  `override_connection_unavailable` and `override_outranked`. Still absent when no layer bound anything
  (`not_connected`, `must_choose_connection`, `auth_key_mismatch`,
  `auth_key_serves_no_selected_tool`). The field's type is unchanged.

- **`RunOrchestrator.initialize()` may be called again after it rejects**
  (`@appstrate/core/platform-types`, #1129) — the platform retries it in the
  background with backoff until it resolves once, instead of once per process.
  Implementations must tolerate a retry after a partial failure. Documentation
  only: the signature is unchanged.

- **BREAKING: an integration binds a SET of connections, not one**
  (`@appstrate/core/integration`, `@appstrate/core/sidecar-types`,
  `@appstrate/core/platform-types`). One agent declaration, one or more
  connections — two Gmail accounts, three SSH hosts — with the same tools, so
  the shape had to move from a pick to a set:
  - `ConnectionOverrides` is `Record<string, string[]>` (was
    `Record<string, string>`), 1..`MAX_CONNECTIONS_PER_INTEGRATION` ids per key;
  - `ResolvedConnectionMap` is `Record<string, ResolvedConnection[]>` (was
    `Record<string, ResolvedConnection>`);
  - `InlineRunBody.connection_overrides` is `Record<string, string[]>` (was
    `Record<string, string>`);
  - `IntegrationSpawnSpec` gains an optional
    `connection: { id: string; label: string; accountId: string | null }`. N
    connections of one integration emit N specs sharing `integrationId` and
    `namespace`; `connection` is what tells them apart. Absent in exactly one
    case, a connect run, whose connection row does not exist yet;
  - `IntegrationBootReport.declared` is renamed `declaredConnections` and
    counts spawn specs — one per bound connection — rather than integrations;
    `spawned[]` and `failed[]` entries each gain an optional `connectionLabel`,
    since entries no longer differ by `integrationId` + `namespace` alone (a
    `failed[]` entry omits it on the whole-boot `integrationId: "*"` entry and
    on a spec that binds no connection).

  There is deliberately no `string | string[]` union and no "fall back to the
  first connection": the array is the only accepted shape, and a value left in
  the old one fails loudly. Wrap each existing value in an array.

- **BREAKING: `ConnectionResolutionErrorCode` gains `auth_serves_no_selected_tool`
  and `auth_key_serves_no_selected_tool`** (`@appstrate/core/integration`).
  `auth_serves_no_selected_tool` is raised when a connection an explicit layer
  binds (pin, org default, run or schedule override) is on an auth that exposes
  none of the agent's selected tools; it carries that `connectionId`. The
  fallback raises `not_connected` instead, its `authKey` restricted to auths
  that serve the selection. A bound set needs no label check: labels are unique
  per (space, integration) in the platform's schema.
  `auth_key_serves_no_selected_tool` is the agent's configuration, not a
  connection: its own `auth_key` (AFPS §4.1) names a declared auth that exposes
  none of its selected tools. It is raised before any connection is considered,
  carries `requiredAuthKey` and no `connectionId`, and no connect flow clears it.
  `ConnectionResolutionError.requiredAuthKey` and
  `ResolutionFieldError.required_auth_key` (`@appstrate/core/api-errors`) are set
  on it as well as on `auth_key_mismatch`. Exhaustive `switch`es over the code
  must handle both.

- **BREAKING: a connection label is never null.** `ConnectionCandidate.label`
  (`@appstrate/core/integration`) and `ResolutionFieldError.candidate_connections[].label`
  (`@appstrate/core/api-errors`) are `string` (were `string | null`):
  `integration_connections.label` is `NOT NULL` and never empty.
  `ResolvedConnection.label` and `ResolvedConnection.accountId` are required
  `string` (were optional `string | null`) for the same reason: the resolver
  always sets both from `NOT NULL` columns.

- **BREAKING: `ConnectionCandidate` gains a required `needsReconnection: boolean`**
  (`@appstrate/core/integration`), mirrored as `needs_reconnection` on
  `ResolutionFieldError.candidate_connections[]` (`@appstrate/core/api-errors`).
  `must_choose_connection` now lists every accessible connection on a serving
  auth, dead ones included — the list the picker shows — so a caller choosing
  from the error can tell which candidates must be reconnected before they can
  run. It is also raised when the actor's only candidates are connections
  shared by other members: the fallback binds only the actor's own connection,
  never a shared one implicitly. Code that builds a `ConnectionCandidate` must
  set the field.

- **`launchRunAndWait` (`@appstrate/core/run-and-wait-client`)**: the refusal
  of a `connection_overrides` argument that is a string or not an object now
  names the array shape (`{"@scope/integration": ["<connection_id>", ...]}`).
  The map's values are still not checked client-side: a scalar value reaches
  the launch route, which refuses it with a `400`.

## [12.0.0] — 2026-09-25

### Added

- **`DEFAULT_MODEL_REASONING_LEVEL`** (`@appstrate/core/model-generation`, #1574) —
  the reasoning level runs and chat apply when no layer sets one (`medium`). Pi has
  no "provider default" reasoning state, so an unset level resolves to this one,
  and the model settings UI names it instead of claiming the provider decides.

- **`RunOrchestrator.sidecarExitsIndependently`** (`@appstrate/core/platform-types`,
  optional, #1561) — `true` when `waitForExit` on a sidecar handle resolves on the
  sidecar's own exit. The run launcher then fails a run the moment its sidecar dies
  instead of waiting for the agent. Absent means the sidecar shares the agent's
  lifecycle (a microVM running both), and the launcher waits for the agent alone.

- **`partitionInputFields`**, **`resolvedInputDefaults`**, **`AgentInputSettings`**
  and **`InputFieldPartition`** (`@appstrate/core/input-resolution`, #1268) — an
  agent's launch contract: split its input fields into `locked` (never sent, 400
  `locked_input_field`), `prefilled` (author `default` or a stored per-space value)
  and `prompted`, from the per-space `{ values, locked_fields }` wire shape. Moved
  from the web app so the CLI's generated commands and the launch form apply the
  same rule.

- **`packagePermission`**, **`packageSightPermissions`**,
  **`spacePackagePermission`** and **`PACKAGE_WRITE_PERMISSIONS`**
  (`@appstrate/core/permissions`, #1556) — a package type's `<resource>:<action>`
  permission, the permissions that let a caller see a package of that type
  (`agents:run` also opens an agent, RBAC spec §3.4), the one an activate /
  configure / deactivate act on a space placement asks for, and every type's
  `<resource>:write` (any one opens the type-agnostic import and fork routes). The
  platform's guards and the SPA's gates read the same rules.

- **`findNonSnakeCaseIdentityClaimKeys`** and **`IdentityClaimKeyViolation`**
  (`@appstrate/core/integration`, #1545) — list the `auths.{key}.identity_claims`
  keys and `connect.login.identity_outputs` names that are not snake_case, with
  their manifest path. A write-path policy: the platform refuses such content on
  create, save, publish and import, while `integrationManifestSchema` keeps reading a
  stored manifest that predates it (a published version is immutable).

- **`ModelCost.tiers`** and **`ModelCostTier`** (`@appstrate/core/module`,
  optional) — request-wide price tiers in the shape of Pi's model registry:
  `{ inputTokensAbove, input, output, cacheRead, cacheWrite }`, the highest
  threshold a request's input (input + cache-read + cache-write tokens)
  exceeds prices the whole request (OpenAI's long-context rates above 272k
  tokens, #1549). `modelCostSchema` validates them: every rate is a required
  non-negative number and `inputTokensAbove` is positive. Additive — a cost
  without `tiers` is unchanged.

- **`ModelProviderDefinition.publicModelListing`** (`@appstrate/core/module`,
  optional) — declares the vendor fact that a provider answers
  `GET <baseUrl>/models` without checking the API key (OpenCode Go), so a
  listing success proves nothing about the credential. The platform then
  validates the key with one minimal chat completion on a model of the
  provider's offer, in the connection test and before trusting the listing in
  model discovery (#1549). Supported on `apiShape: "openai-completions"` with a
  non-empty offer; registration refuses any other declaration.
  Additive — existing definitions are unaffected.

- **`AFPS_SCHEMA_VERSION`** (`@appstrate/core/validation`) — the AFPS
  `schema_version` every manifest the platform writes declares (`"0.3"`, the
  revision spec Appendix A tells producers to emit). The skill-only import, the
  seeded Hello World agent, the MCP `get_runtime_capabilities` template, the
  inline `run_and_wait` manifest and the web editor wrote `0.1` or `0.2`
  depending on the path (#1520); they all read this constant now. Reading is
  unchanged: any MINOR of `SUPPORTED_SCHEMA_VERSION_MAJOR` is still accepted.

- **`formatLogLine`**, **`PINO_LEVELS`** and **`LogLevel`**
  (`@appstrate/core/log-line`, new import-free subpath) — one pino-compatible
  JSON log line (numeric `level`, epoch-ms `time`, `msg`, fields) for the
  processes that must not carry pino: the Pi runner, the agent entrypoint and
  the sidecar.

- **`runStatusValues`**, **`terminalRunStatusValues`**, **`activeRunStatusValues`**,
  **`RunStatus`** and **`TerminalRunStatus`** (`@appstrate/core/run-status`, new
  import-free subpath) — the canonical run-status tuples, moved here from
  `@appstrate/db/run-status` (which now derives from them) so core can use them.
  `RUN_AND_WAIT_TERMINAL_STATUSES` is now built from `terminalRunStatusValues`
  (same members), and the module event's `status` is typed
  `"started" | TerminalRunStatus` (same union).
- **`setCursorLinkHeader`** and **`setSinceLinkHeader`** (`@appstrate/core/pagination-link`,
  new subpath) — set the RFC 5988 `Link` header of a cursor-paginated list
  (`?startingAfter=`/`?endingBefore=` keyset or `?since=` sequence), rooted on
  a caller-supplied public origin, so a module router pages with the same
  header as the platform's own lists.
- **`MODEL_INPUT_MODALITIES`**, **`modelInputModalitySchema`** and
  **`ModelInputModality`** (`@appstrate/core/module`) — the closed set of model
  input modalities (`text`, `image`) the Pi runtime accepts, shared by the model
  API's request schemas, the `org_models.input` column type and the runtime's
  `MODEL_INPUT` reader.
- **`withByteCap(maxBytes)`** (`@appstrate/core/safe-json`) — Zod refinement
  capping the UTF-8 size of a value's JSON serialization, so a module can cap a
  JSONB payload it persists with the same idiom and wording as the platform.
- **`scopesNotCovered`** (`@appstrate/core/integration`) — the required OAuth
  scopes a grant does not cover once expanded through `scope_catalog[].implies`,
  so an alias a provider echoes (Google `userinfo.email` for `email`) counts as
  granted. One diff for the connection-gap check, the refresh shrink check and
  the OAuth callback.
- **`PACKAGE_TYPE_ROUTE_SEGMENT`** (`@appstrate/core/package-files`) — the URL
  segment of each package type's collection (`skill` → `skills`, …), declared
  once for the API router, the dashboard and the CLI.
- **`decodePackageFileText`** (`@appstrate/core/package-file-operations`) — the
  text a package file's bytes are (strict UTF-8, BOM kept), or `null`: the one
  test behind a file's `text` vs `bytes_base64` on every end of the wire.
- **`canonicalPackagePath`** (`@appstrate/core/package-file-operations`) — the
  NFC, lowercased key two package paths collide on, shared by the tree algebra
  and by clients writing a tree to a case-insensitive disk.
- **`planPublishVersion`**, **`PublishVersionPlan`** and **`VersionBump`** (`@appstrate/core/semver`) —
  what publishing a draft would cut (`bump` | `direct` | `blocked` | `none`)
  from the draft's version and the latest published one, shared by the
  dashboard's publish dialog and `appstrate packages publish`.
- **`buildDownloadHeaders`** takes a DRAFT input (`version: "draft"`, no `integrity`) beside a version input, which still requires its digest. A draft archive has no
  digest to publish, so it is served without `X-Integrity`.
- **New event `ModuleEvents.onOrgMemberRemove(orgId, userId)`
  (`@appstrate/core/module`)** — broadcast after a member left or was removed
  from an organization, once the removal has committed. A module that granted
  something to that `(orgId, userId)` pair drops it here, so it does not come
  back if the same user is invited again. Optional to implement; must be
  idempotent.
- **`PlatformServices.audit.record(c, entry)` (`@appstrate/core/module`)** —
  a module route writes a row to the platform's `audit_events` trail. The org,
  space, actor, IP, user agent and request id come from the request context,
  as for a core route; the entry names `action`, `resourceType` and optionally
  `resourceId`, `before` and `after`, typed **`AuditPayload`**: a snake_case
  top-level key (a raw request body) is a compile error. Best-effort: never rejects.

### Fixed

- **A presigned PUT's `sha256` is verified by the store** (`@appstrate/core/storage-s3`).
  `createUploadUrl` let the presigner hoist `x-amz-checksum-sha256` into the
  query string, where S3/MinIO do not check it: a body with a different digest
  was accepted. The checksum is now a signed header (the descriptor already
  returned it for the client to echo), so a mismatch is rejected server-side —
  and MinIO releases that refuse unsigned `x-amz-*` headers accept the upload.

### Changed

- **BREAKING: `LlmProxyConfig` is `LlmProxyOauthConfig | LlmProxyPlatformConfig`**
  (`@appstrate/core/sidecar-types`). The new `LlmProxyPlatformConfig`,
  `authMode: "platform"`: the sidecar's `/llm/*` upstream is the platform's
  metered LLM proxy for the run's `apiShape`, authenticated with the run token;
  `baseUrl` is the model's own endpoint (never dialed), with an optional
  `modelSwap`. It carries no provider credential, and replaces the removed
  `api_key` member (see Removed). A consumer that switches exhaustively on
  `LlmProxyConfig["authMode"]` must handle the new member and drop `api_key`.
- **BREAKING: `checkAliasInvariants` takes no `apiShape`, and
  `AliasInvariantViolation` has no `non_aliasable_shape` member**
  (`@appstrate/core/model-swap`, #1568). An alias's backing shape is its
  provider's, and the platform refuses to register a provider on
  `ALIAS_CLIENT_API_SHAPE`, so the check could no longer fail. A caller drops
  the `apiShape` input and any branch on the removed violation.
- **BREAKING: model generation settings are snake_case** (`@appstrate/core/model-generation`,
  #1545): `modelGenerationSettingsSchema` reads `reasoning_level` (was
  `reasoningLevel`), and `ModelGenerationCapabilities` spells
  `reasoning.temperature_compatible` (was `temperatureCompatible`). The
  settings schema is `.strict()`, so the old key is refused, not dropped.
- **BREAKING: `ProblemDetail` extension members are snake_case**
  (`@appstrate/core/api-errors`, #1545): `ApiError.toProblemDetail()` writes
  `request_id` (was `requestId`) and `retry_after` (was `retryAfter`), and both
  new names are reserved against `extensions`. The RFC 9457 members and the
  `Request-Id` / `Retry-After` headers are unchanged; the `ApiError`
  constructor option and property stay `retryAfter`.
- **BREAKING: a file's producing run is `runId`** (#1545, `runId` joins the
  universal carve-out): `isFileProducedByRun` (`@appstrate/core/file-uri`) reads
  the File DTO's `runId`, and `runProducedFilesPath`
  (`@appstrate/core/run-and-wait-client`) filters `GET /api/files` with
  `?runId=`. The `file.published` run event (`FilePublishedEvent`,
  `@appstrate/core/runtime-tool-defs`) carries `fileId` (CloudEvents payloads
  are camelCase, carve-out 4i).
- **BREAKING: `OAuthTokenResponse` is snake_case at the JSON boundary**
  (`@appstrate/core/sidecar-types`, #1545): `access_token` and `account_id`
  (omitted when the provider surfaced none) replace `accessToken` /
  `accountId`; `expiresAt` keeps its universal carve-out name. The sidecar
  image must match the API.

- **`ModelSwapBacking.reasoning`** (`@appstrate/core/sidecar-types`) is now
  optional: absent means unknown, and Pi's record decides.

- **BREAKING: `ModelSwapBacking.providerId` is `string | null`**
  (`@appstrate/core/sidecar-types`). It still names the backing's Pi provider
  key; `null` is a gateway Pi keeps no record of (`openai-compatible`,
  `anthropic-compatible`), for which the sidecar builds a record-less model
  (#1549).

- **BREAKING: `ModelProviderDefinition.featuredModels` is `readonly string[]`**
  (`@appstrate/core/module`), no longer `ModelIdSelection`: a provider pins its
  featured ids, and every one must be in its offer (boot fails otherwise). A
  module declaring a `{ catalogFamilies, generations }` selector lists the ids
  instead (#1549).

- **BREAKING: `ModelProviderDefinition.catalogProviderId`** (`@appstrate/core/module`)
  names a **Pi builtin provider key** (defaults to `providerId`): the
  provider's offer is that Pi provider's records served over its `apiShape`.
  It no longer names a vendored pricing catalog, so a module that set it to
  reuse another catalog (`codex` → `"openai"`) sets the Pi key that records its
  models (`"openai-codex"`). A definition naming no Pi provider offers nothing
  and takes any model id (#1549).

- **`run_and_wait` inline manifest defaults** (`@appstrate/core/run-and-wait-client`):
  a manifest that omits `schema_version` now gets `"0.3"` (was `"0.2"`), and the
  default `$schema` is read from `AFPS_SCHEMA_URLS.agent` (same URL as before).

- **`@appstrate/afps-shared` dependency range moved to `^0.9.0`** (from
  `^0.8.0`): core imports its new `./jsonpath` subpath and
  `allocateMcpToolName`. **Requires `@appstrate/afps-shared@0.9.0` on npm before
  this release is published.**
- **`integrationManifestSchema`** (`@appstrate/core/integration`) refuses every
  manifest JSONPath outside the subset of `@appstrate/afps-shared/jsonpath`
  (`$`, `.name`, `['name']`, `[0]`, `[-1]`): an `auths.{key}.identity_claims`
  value, a `connect.login.outputs.{name}` selector of `type: "jsonpath"` and a
  `connect.login.success_criteria[i]` condition of `type: "jsonpath"`. Before,
  the last two were evaluated by the login engine's own lenient tokenizer and
  `identity_claims` by a dot-split walk, so forms outside the subset worked:
  `$.x-auth-token`, `$.data.0`, `$.data[00]`, and a bare claim name (`"sub"`,
  read as `"$.sub"`). They are now refused, and the schema also runs when the
  platform reads a stored manifest, so a stored one fails there with
  `invalid_manifest`. Write `$['x-auth-token']`, `$.data[0]`, `$.sub`. A login
  selector's `[-1]` now selects the last element; the previous engine
  selected nothing.
- **`integrationManifestSchema`** (`@appstrate/core/integration`) validates
  templated `auths.{key}.authorized_uris` entries (`{$credential.<field>}`,
  rendered per connection by `renderAuthorizedUris`): every referenced field
  must be a `credentials.schema` property listed in its `required`, the entry
  must start with `scheme://` and carry placeholders only in the host and
  port, and a template is refused on an `oauth2` auth, on an auth declaring `connect` and
  on an auth exposing `api_call`.
  The private delivery-reference extractor now uses the shared
  `credentialTemplateRefs`. The `@appstrate/afps-shared` range moves to
  `^0.9.1`, which must be on npm before this release is published.
- **BREAKING: `IntegrationSpawnSpec.needsEgress` is removed, replaced by
  `IntegrationSpawnSpec.egress`** (`@appstrate/core/sidecar-types`,
  `{ authorizedUris: string[]; allowAllUris: boolean }`) — the local runner's
  egress allowlist: the connection's rendered `authorized_uris` plus
  `allow_all_uris`, set for every local runner whose auth declares an outbound
  surface (mtls, `delivery.http` and `connect.tool` runners included) and
  enforced by the sidecar listener that runner goes through (issue #1458).
  `HttpDeliveryAuthSpec.authorizedUris` now carries the rendered list too.
- **`SubscriptionChatModel.input`** (`@appstrate/core/chat-contract`) is typed
  `ModelInputModality[] | null` instead of `string[] | null`.
- **`formatErrorChain`** (`@appstrate/core/errors`) starts a cause as a new
  sentence after a message that already ends one (`"Refused. Conflict"`, never
  `"Refused.: Conflict"`), and no longer appends a cause whose message the text
  already quotes as a whole word — a wrapper that quoted it printed it twice
  (`"gone: gone"` is now `"gone"`), and an empty cause message adds nothing.
  An error with no cause renders exactly as before.
- **BREAKING: a guard carrying the boolean `appstrate.permissionGuard` marker
  but no `PERMISSION_REQUIREMENT_MARKER` requirement names no requirement**;
  11.1.0 read it as conditional. The platform reports no per-operation
  `conditional` flag, so a module declares nothing for a route that decides on
  the row it loads: the route's own refusal is what the caller sees.
- **BREAKING: every operation a module's `openApiPaths()` documents must be
  served by a terminal route handler, or the platform refuses to boot.** A
  documented operation no route served used to fail only in the MCP tool
  catalog; it now stops the boot, so an out-of-tree module that documents an
  operation it does not serve crash-loops on upgrade. Middleware alone does not
  serve, nor does a sub-app attached with `mount()`. Before upgrading, forward
  each such operation from a route handler,
  `router.all("/x/*", (c) => handler(c.req.raw))`, or remove it from
  `openApiPaths()`.
- **BREAKING: `SpaceAssignment.space_id` is renamed `spaceId`**
  (`@appstrate/core/permissions`), the universal-id carve-out of the casing
  conventions. The role keys (`preset_role`, `custom_role_id`) are unchanged.
  Stored rows move with it: `scripts/migration/0021-space-assignments-spaceid-key.sql`.
- **BREAKING: the MCP tool-name grammar keeps the upstream body**
  (`@appstrate/core/naming`). `isValidToolName` now accepts
  `{namespace}__{body}` with `body` in `[A-Za-z0-9_-]+` (case, `-`, a leading
  digit and inner `__` allowed; the namespace stays lowercase snake-case), and
  is re-exported from `@appstrate/afps-shared/mcp-naming`, the one copy of the
  grammar. `normaliseMcpToolBody` no longer lowercases, collapses or strips an
  upstream `ns__` prefix: it only maps characters providers reject to `_`.
  New **`allocateMcpToolName(namespace, upstreamName, taken)`** replaces the
  sidecar's `{ns}__tool_N` / `_2` fallbacks with a truncated body plus an
  8-hex hash of the original name. Exposed names of upstream tools that used
  upper case, `-`, `__` or overlong names change; stored manifests reference
  ORIGINAL upstream names (`tools`, `hidden_tools`, `tools_policy`) and are
  unaffected.
- **BREAKING: the connect offer on `ResolutionFieldError`**
  (`@appstrate/core/api-errors`) renames `expires_at` (epoch ms) to
  **`expiresAt`** (RFC 3339 string) and `package_id` to **`packageId`**, the
  universal DB-convention spellings. `connect_url` is unchanged.
- **Sidecar `/llm/*` refusals are provider-shaped**: a new
  **`llmProxyErrorBody(type, message)`** (`@appstrate/core/model-swap`) builds
  `{ type: "error", error: { type, message } }`, the envelope
  `syntheticAliasErrorBody` already used and both the Anthropic and the OpenAI
  SDK parse. `syntheticAliasErrorBody` now builds on it (same output).

### Removed

- **`LlmProxyApiKeyConfig`** (`@appstrate/core/sidecar-types`) — BREAKING. No
  sidecar holds a provider API key any more: every API-key run's inference is
  served by the platform LLM proxy (`LlmProxyPlatformConfig`), so
  `LlmProxyConfig` has no `authMode: "api_key"` member (#1568).

- **Four values of `MODEL_API_SHAPES`** — `google-generative-ai`,
  `google-vertex`, `azure-openai-responses` and `bedrock-converse-stream`
  (`@appstrate/core/sidecar-types`), and so of `ModelApiShape` — BREAKING. No
  provider declares them and the platform LLM proxy serves none of them
  (#1568).

- **`IsolationBoundaryOptions`** (`@appstrate/core/platform-types`), the
  `opts` parameter of `RunOrchestrator.createIsolationBoundary`, and
  `WorkloadSpec.egress` — BREAKING. Every run boots its sidecar, so no boundary
  is created for a sidecar-less run and no workload is placed on the egress
  network: an orchestrator drops the parameter and places every workload on
  the run's isolation boundary.

- **The `sidecar` attribute of `recordContainerSpawn`** (`@appstrate/core/telemetry`)
  and of `TelemetryProvider.recordContainerSpawn` — BREAKING for a provider
  implementation. Every run has a sidecar, so the attribute was constant.

- **`undefined` as `DrainAndEmitOptions.drainer`** (`@appstrate/core/runtime-event-drain`)
  — BREAKING. Every run has a sidecar journal to drain, so `drainAndEmitInto`
  takes a `RuntimeEventDrainer` and no longer no-ops without one.

- **`CatalogModelSelector`**, **`ModelIdSelection`**, **`isCatalogModelSelector`**
  and **`ModelProviderDefinition.modelDiscoveryCandidates`**
  (`@appstrate/core/module`) — BREAKING. A provider's discovery candidates, and
  the set a `modelDiscovery: { mode: "static" }` provider serves, are its whole
  offer in Pi's model registry; nothing is derived from an id grammar any more.
  A module drops `modelDiscoveryCandidates` and declares `featuredModels` as an
  id array (#1549).

- **`SubscriptionChatModel.reasoningLevelMap`** (`@appstrate/core/chat-contract`)
  and **`ModelSwapBacking.reasoningLevelMap`** (`@appstrate/core/sidecar-types`)
  — BREAKING. The Pi model record the runtime builds from carries the
  provider-native thinking levels, so neither channel ships a map (#1549).

- **`ModelSwap.anthropicAdaptiveReasoning`** (`@appstrate/core/sidecar-types`) —
  BREAKING. The backing's Pi record says whether Anthropic thinking is adaptive,
  so the sidecar no longer needs the descriptor to restore it (#1549).

- **`ANTHROPIC_GENERATION_CAPABILITIES_OVERRIDE`**, **`ModelGenerationCapabilitiesOverride`**
  and **`applyModelGenerationCapabilitiesOverride`** (`@appstrate/core/model-generation`),
  and **`ModelProviderDefinition.generationOverride`** (`@appstrate/core/module`)
  — BREAKING. The platform catalog is now Pi's model registry, whose records
  carry the facts a provider override patched in (Anthropic's temperature not
  combinable with thinking, adaptive thinking, the supported effort levels), so
  no provider declares one. A module drops `generationOverride` (#1549).

- **`toNativeModelReasoningLevel`**, **`modelNativeReasoningLevelSchema`** and
  **`ModelNativeReasoningLevel`** (`@appstrate/core/model-generation`), and
  `ModelGenerationCapabilities.reasoning.native_levels` — BREAKING. The
  provider-native effort values live on the Pi record the runtime builds from
  (`thinkingLevelMap`), so the capabilities carry only the portable levels
  (#1549).

## [11.1.0] — 2026-09-22

### Added

- **New exports `RunLevel`, `reaches`, `agentCapabilities`
  (`@appstrate/core/permissions`)** — the one derivation of how far a caller
  gets with runs (`none` → `read` → `run` → `compose`) and whether it may author
  agents, from its permission set plus whether it can dispatch at all;
  `reaches` compares two levels on that ordered scale.
- **New export `ConnectionCandidate` (`@appstrate/core/integration`)** — one
  connection the caller may pick from on `must_choose_connection`, carrying
  `id`, `label`, `accountId` and `ownedByActor`.
- **New export `canComposeInline` (`@appstrate/core/permissions`)** — whether
  a caller may compose an inline agent: `agents:write` and `agents:run`. Takes a
  membership test, so a `Set` or an array both fit.
- **New exports `canReadRuns` and `canRunAgents`
  (`@appstrate/core/permissions`)** — beside `canComposeInline`, same membership
  test: `canReadRuns` is the `runs:read` / `runs:read-all` disjunction,
  `canRunAgents` is `agents:run` plus that read. See
  `docs/architecture/RBAC_PERMISSIONS_SPEC.md` §13.11.
- **New export `RUNS_READ_PERMISSIONS` (`@appstrate/core/permissions`)** — the
  `["runs:read", "runs:read-all"]` tuple `canReadRuns` is defined from.
- **New export `PERMISSION_REQUIREMENT_MARKER`
  (`@appstrate/core/permissions`)** — the symbol under which every guard
  `makePermissionGuard` builds now also carries the requirement it checks (one
  `resource:action`, or several joined with `|`), beside the unchanged boolean
  `appstrate.permissionGuard` marker; a guard carrying the boolean alone is
  row-aware. See `apps/api/src/middleware/handler-marker.ts`.
- **`AppstrateTurnMetadata` gains optional `modelId` and `modelLabel`
  (`@appstrate/core/chat-turn-metadata`)** — the model a chat turn ran on,
  stamped when the engine closes the turn. Additive: a turn the engine did not
  close carries neither.

### Changed

- **BREAKING: `ConnectionResolutionError.candidateConnectionIds` is replaced by
  `candidateConnections`** (`@appstrate/core/integration`), an array of
  `ConnectionCandidate` instead of bare ids; on the wire
  (`ResolutionFieldError`, `@appstrate/core/api-errors`) the field
  `candidate_connection_ids: string[]` becomes `candidate_connections:
{ id, label, account_id, owned_by_actor }[]`. An id alone is opaque: a caller
  with no picker — an API client, an MCP model reading the 412 — had to fetch
  the connection list to learn which uuid is which before it could name one in
  `connection_overrides`. The resolver already holds the rows, so the three
  distinguishing fields cost no extra query. Read `candidate_connections[].id`
  where the old array held the ids.

## [11.0.0] — 2026-09-18

### Changed

- **BREAKING: `AuthResolution.principalKind` is a new REQUIRED member** (type
  `PrincipalKind`, with the tuple `PRINCIPAL_KINDS`, in `@appstrate/core/module`).
  A credential declares WHAT it is — the platform user by any transport; a
  delegate the user issued with its own life and ceiling (an API key, a
  third-party OAuth client): their authority, not their privacy; or an external
  end-user (RBAC spec §7) — instead of every gate inferring it from
  `authMethod` and `deferOrgResolution`; a strategy fails to compile until it
  declares one, and the pipeline throws on a missing or unknown value, or on an
  `"end_user"`/`endUser` disagreement, never bucketing it by default. The
  platform's identity-shaped gates (`/api/profile` and its password,
  `/api/welcome/setup`, creating a space or an organization, the organization
  library, the bound-org filter of the org listings, `/me/connections`
  authority) now read the kind: a third-party OAuth client (`oauth2-dashboard`)
  and an OIDC end-user token are refused or bound there exactly like an API
  key, where `authMethod !== "api_key"` used to let them through; the org
  listings fail closed for a non-user credential with no org binding.
  `deferOrgResolution` is now pipeline ordering only and carries no authority.

## [10.0.0] — 2026-09-17

### Added

- New action `share` on the `agents`, `skills`, `mcp-servers` and `integrations` resources of `CoreResources` (`@appstrate/core/permissions`), hence the permission strings `agents:share`, `skills:share`, `mcp-servers:share` and `integrations:share`. It offers a package to another space — its AUDIENCE (`package_shares`), never its activation, which stays the recipient's own act on `space_packages`. `CORE_RESOURCE_ACTIONS` mirrors it, so `SPACE_LEVEL_PERMISSIONS` and the custom-role validator pick the four strings up on their own; the platform grants them to the `admin` and `builder` presets (both derived from the catalog) and to no API key. A module with an exhaustive `Record<CoreAction<"agents">, …>` gains a key.

- New optional member `restrict_package_copy: boolean` on `orgSettingsSchema` (`@appstrate/core/permissions`), default absent = `false`. When an organization sets it, forking a package and downloading a published version require `<type>:share` in the source package's home space; skills are exempt (the CLI's skills sync is a local copy by design). `OrgSettings` (`z.infer`, re-exported from `@appstrate/shared-types`) widens by one optional field.

- New subpath `@appstrate/core/package-file-operations`: `applyFileTreeOperations`,
  `isProtectedPackageFile`, `PackageFileWriteError`, `PackageFileWriteErrorCode`
  and `FileTreeOperation`. The browser and API share ordered file operations,
  required-entry protection and canonical path collision checks, including
  file/directory ancestors.

- New export `PACKAGE_MANIFEST_FILE` (`@appstrate/core/package-files`): the archive entry that carries a package's manifest, `"manifest.json"`. Not a display label — it is the name two enforcement points refuse, the draft-write route (`reserved_entry`: the manifest is a projection of `packages.draft_manifest`, authored through the package `PUT`) and the editor's own path validator. Declaring it once is what keeps the client from offering a path the server rejects.

- New exports `isSafeArchivePath(path)` and `ARCHIVE_MAX_FILES` (`@appstrate/core/zip`). `isSafeArchivePath` is the entry-name predicate `unzipArtifact` sanitizes with, extracted so a write path can enforce the same rule: no `..` segment, no empty segment (which covers a leading `/`, a trailing `/`, a `//` and the empty name), no `.` segment, no `\0`, no `\`, no Windows drive prefix (`C:/…`), no `__MACOSX/` prefix. One predicate, three consumers, two policies — import drops an offending entry, while the draft-write route and the CLI's `skills sync` materializer refuse it. `ARCHIVE_MAX_FILES` (10 000) is `unzipArtifact`'s entry-count default, named so a producer can check a tree against the ceiling it will be read back under.

- New export `RUN_CONNECT_OFFERS_HEADER` (`@appstrate/core/run-and-wait-client`), the request header `X-Appstrate-Connect-Offers`, plus the matching `connectOffers?: boolean` option on `RunAndWaitClientOptions`. Set on the LAUNCH request only (never the poll), it asks the run-kickoff routes to mint a hosted-connect session per actor-actionable item of a `missing_integration_connection` 412 and return it as `connect_url` on that item, so a chat surface renders the connect card straight off the error with no second call. A minted link is a bearer capability to create a connection as the calling actor: only a caller that renders the card itself, or hands the link to the human who is that actor, may opt in — never a caller that logs, persists, or forwards its responses to a third party (the dashboard, the CLI, the GitHub Action, the scheduler and dry-run validation all leave it unset).

- New export `partitionScopesByAuthCatalog` (`@appstrate/core/integration`): splits a scope list by membership of ONE auth's `scope_catalog` into `{ declared, undeclared }`, with the "an auth declaring no catalog declares no closed set" carve-out applied once. It is the single definition of catalog membership — `requiredScopesForAgent` filters its relayed scopes through `declared`, and the connect kickoffs refuse `undeclared` — replacing two independent implementations that were complements of each other.

- New action `read-all` on the `runs` resource of `CoreResources` (`@appstrate/core/permissions`), hence the new permission string `runs:read-all`. `runs:read` narrows to the runs the principal launched — its own manual runs and its own schedules' — and `runs:read-all` is the space-wide view over every run, colleagues', end-users' and rows with no actor. A guard written `requireCorePermission("runs", "read")` keeps compiling and now gates the narrower thing; a module that wants the supervision view must ask for `read-all`.

- New space-role preset `runner` in `SPACE_ROLE_PRESETS` (`@appstrate/core/permissions`), between `operator` and `viewer`: launch agents without reading them. Two consequences for a module that names presets. Any exhaustive `Record<SpaceRolePreset, …>` gains a fifth key — a compile error until it does. And the tuple stops being a strength ordering: `runner` and `viewer` are incomparable (a runner launches what it cannot read, a viewer reads what it cannot launch), so `SPACE_ROLE_PRESETS` is a display order and a `permissionsContribution` `presets` list is upward-closed under grant containment, not tuple position — naming `viewer` no longer implies `runner`, and naming `runner` requires `admin`, `builder` and `operator`.

- New subpath `@appstrate/core/request-body` — `readJsonBody(c, schema, opts?)` and the type `ReadJsonBodyOptions`. The canonical JSON body reader: it catches an unparseable body as a 400 instead of letting the `SyntaxError` become a 500, then runs the schema through `parseBody` so a wrong-shape body answers RFC-9457 `errors[]` naming each offending field. `{ allowEmpty: true }` treats a missing or whitespace-only body as `{}` while still refusing malformed JSON. It moved here from `apps/api/src/lib/request-body.ts`, which a module cannot import: without it every module route re-derives the malformed/invalid split by hand, and each copy phrases its own 400. Hono stays an optional peer dependency — only its `Context` type is touched.

- New exports `ORG_ROLES_WITH_FULL_ACCESS` (`["owner", "admin"]`) and its type `OrgRoleWithFullAccess` (`@appstrate/core/permissions`): the org roles that hold every org-level permission in every space without a `space_members` row. One name for a fact four call sites spelled out on their own. `VIEW_AS_ORG_ROLES` is now DERIVED as its complement (same value, `["member", "guest"]`, and the same `ViewAsOrgRole` union) — "a preview only removes" is exactly the statement that the previewable roles are the roles that do not already hold everything, so the two can no longer drift apart. Its declared type is `readonly [ViewAsOrgRole, ...ViewAsOrgRole[]]` rather than a literal `as const` tuple; `z.enum()` and array reads are unaffected, indexing a fixed position is not.

- New exports `VIEW_AS_ORG_ROLES` (with its `ViewAsOrgRole` type), `VIEW_AS_HEADER`, `VIEW_AS_QUERY`, `VIEW_AS_ACTIVE_HEADER` and `VIEW_AS_REFUSAL_CODES` (`@appstrate/core/permissions`): the wire contract of the "view as role" preview — the org roles a preview may take (`member`, `guest`), the `X-View-As` header, the `view_as` query parameter the SSE routes take instead (`EventSource` sends no headers), the `X-View-As-Active` response marker, and the complete set of problem codes that mean "the persona was refused, drop the preview" (`invalid_view_as`, `view_as_unsupported`, `view_as_forbidden`, `view_as_not_found`). A plain `not_found` answered under an active persona is the previewed role's own wall, not a refusal. The preview crosses the platform, the SPA and the chat module, so a carrier renamed on one side only is a compile error rather than a persona silently dropped.

- New export `reportPermissionDenial(c, required)` (`@appstrate/core/permissions`): fires the denial audit hook for a refusal decided outside `makePermissionGuard` (a disjunction of permission strings); `makePermissionGuard` now calls it.

### Changed

- `createS3Storage` bounds buffered `uploadFile` / `downloadFile` operations to
  30 seconds, including SDK retries and response-body reads. The deadline
  aborts the request and cancels the body reader, releasing stalled connections.
  Downloads retain their own timer through SDK header completion, including on
  Bun 1.3.14 where removing a listener can disable an `AbortSignal.timeout` deadline.
  `S3StorageConfig.requestTimeoutMs` can override this bound; streaming transfers
  and presigned URLs retain their existing behavior.

- `requiredScopesForAgent` (`@appstrate/core/integration`) now filters the
  agent's explicit `agentScopes` to the ones the TARGET auth's `scope_catalog`
  declares, instead of unioning them verbatim into every auth's requirement.
  An agent's `integrations_configuration[id].scopes` names no auth and is
  validated at publish against the UNION of every auth's catalog
  (`getAvailableScopes`), while a connect kickoff is per-auth and refuses a
  scope the target auth does not declare: on a multi-auth integration a scope
  belonging to auth B was relayed as `required_scopes` for auth A and the
  kickoff then rejected the platform's own value. An auth declaring no catalog
  still requires everything asked of it (no closed set to filter against), and
  tool-contributed scopes are unaffected — they are read per-auth out of
  `tools_policy[tool].required_scopes[authKey]`. `missingScopesForConnection`
  inherits the change, so a connection can no longer be judged under-scoped for
  a scope its auth never advertised.

- `ResolutionFieldError` (`@appstrate/core/api-errors`) gains three optional
  members — `connect_url`, `expires_at` and `package_id` — carrying a
  ready-to-open hosted-connect link for that item. Populated only on a
  run-kickoff 412 whose caller sent `RUN_CONNECT_OFFERS_HEADER`, and only on
  the items an oauth2 connect flow can clear for the calling actor:
  `not_connected`, or `insufficient_scopes` / `needs_reconnection` on a
  connection that actor OWNS (both re-consent that very row). The link is
  single-use and short-lived; a consumer that sees one should open it (or
  render it) rather than call the connect kickoff, which would mint a second.

- `owned_by_actor` (`ResolutionFieldError`, `@appstrate/core/api-errors`) and
  `ownedByActor` (`ConnectionResolutionError`, `@appstrate/core/integration`)
  are now populated on `needs_reconnection` as well as `insufficient_scopes`.
  The two codes share one remedy shape — re-consent an existing connection in
  place — so a consumer deciding between "offer the repair" and "read-only,
  it is a colleague's account" reads the same field for both.

- `ConnectionResolutionError` (`@appstrate/core/integration`) gains two optional
  members, `authKey` and `requiredScopes`, and `ResolutionFieldError`
  (`@appstrate/core/api-errors`) gains their wire spellings `auth_key` and
  `required_scopes`. Both are populated on every code a connect flow can clear
  — `not_connected`, `needs_reconnection` and `insufficient_scopes`: they name
  the manifest auth a connect flow must target and the FULL scope set the run's
  selected tools require on it — not the diff. The connect kickoff computes no
  scopes of its own (`body.scopes` is its only delta source), so without the
  relay a fresh connect or a reconnect could only request the auth's
  `default_scopes` and the very next resolution failed again on the tools that
  needed more. Additive and optional, so no consumer has to change; a consumer
  that renders a connect CTA from a 412 should forward them.

- **BREAKING: `ChatAttachmentRequest.permissions` is required**
  (`@appstrate/core/chat-contract`), a `ReadonlySet<string>`: the caller's
  effective permission set in the space, as the platform auth pipeline resolved
  it. It decides how wide the container ACL of an `appfile://` attachment
  reads — with `runs:read-all` a file anchored to a colleague's run resolves,
  which is the same set the file gallery the user picked it from answers, and
  without it only the session owner's own runs. There is no default: a module
  resolving attachments through `ctx.services.resolveChatAttachment` forwards
  `c.get("permissions")` or fails to compile, instead of silently answering a
  narrower ACL than the picker that offered the file.

- **BREAKING: `invalidatePrincipalPermissions(orgId, userId)` requires
  `userId`.** The org-wide clear is removed: a call names exactly one principal
  and drops it on every replica. The cache is keyed by the `(orgId, userId)`
  pair rather than prefixed by org, so the org-wide form dropped EVERY
  organization's principals — every replica re-resolving every session's grants
  because one module wrote one row. A module invalidates the principals its
  write touched, one call each; `@appstrate/module-ee`'s billing managers do
  exactly that. A caller passing one argument fails to compile.

- **BREAKING: the mailer `ModuleInitContext.getSendMail` resolves is now
  asynchronous** — `(to, subject, html) => Promise<void>` instead of
  `=> void` (#1280). The platform always supplied an async mailer; the
  declared type said otherwise, so `await ctx.getSendMail()(…)` awaited
  nothing and no module could sequence on a send (send, then mark sent). It
  also made the platform's own call site the one place needing an
  `@typescript-eslint/no-misused-promises` suppression, for a contract defect
  that was not local to it. A module that supplies its own `() => void` mailer
  to a helper typed against this contract stops compiling; the fix is to make
  that mailer `async`. Awaiting means the delivery ATTEMPT is over, not that
  delivery succeeded: the platform's mailer logs transport failures and
  settles. A module-supplied mailer MAY reject, so a caller fanning out over
  several recipients should settle the fan-out rather than race to the first
  rejection (`@appstrate/module-ee` does).

- **BREAKING: `ModuleInitContext.getOrgAdminEmails` is REMOVED**, replaced by
  two narrower queries. `getOrgOwnerEmails(orgId)` returns the emails of the
  org's OWNERS only — the live fallback recipient for an unset billing contact,
  and deliberately not owner-or-admin, since admin is an operational role and
  billing mail is not an operational notification. `getOrgMembers(orgId,
userIds)` resolves a module's own stored user ids to
  `ModuleOrgMember[]` (`{ userId, email, role }`, also a new export), omitting
  any id that is no longer a member of `orgId` rather than throwing — "which of
  these still hold membership" is the question a module with its own principal
  list actually asks. A module calling `getOrgAdminEmails` fails to compile;
  the replacement is `getOrgOwnerEmails` when the answer wanted was "who is
  responsible for this org", and an explicit id list through `getOrgMembers`
  when it wanted a named audience. First consumer: `@appstrate/module-ee`'s billing
  managers and billing contact.

- **New subpath `@appstrate/core/principal-permissions` — org-level grants per
  principal.** A module may now grant org-level permissions to ONE user in ONE
  org instead of to a role, through the new optional `principalPermissions`
  member on `AppstrateModule` (type `ModulePrincipalPermissions`: a `mayGrant`
  allowlist plus a `resolve({ orgId, userId })`). The platform validates
  `mayGrant` at boot — every entry must be a known org-level permission and
  must not be API-key- or end-user-grantable — evaluates the resolver for
  session-shaped callers only, filters each answer to that module's `mayGrant`
  (an undeclared string is dropped and logged), and isolates a throwing
  resolver. First consumer: `@appstrate/module-ee`'s billing managers.
  New exports on the subpath: `resolvePrincipalPermissions`,
  `invalidatePrincipalPermissions`, `setPrincipalPermissionsProviders`, and the
  types `ModulePrincipalPermissions`, `PrincipalPermissionContext`,
  `RegisteredPrincipalPermissions`. Results are cached per `(orgId, userId)`
  with a 10s TTL and dropped across replicas by the cache bus, so a module that
  declares the surface MUST call `invalidatePrincipalPermissions(orgId,
userId)` after writing the table its resolver reads —
  `setPrincipalPermissionsProviders` is the platform's own boot wiring and a
  module never calls it. No behaviour change for a platform where no module
  declares the member: the resolver short-circuits without touching the cache.

- **`ApiError` can carry RFC 9457 extension members.** New optional
  `extensions` on the constructor options, merged into the problem body by
  `toProblemDetail()` — only into keys the standard fields do not own, so an
  extension can never rewrite `status` or `code`. `conflict(code, detail)`
  takes them as a third argument. First consumer: `DELETE /api/roles/{id}`
  answering `role_in_use` with `member_count`, so a client acts on the number
  instead of parsing it out of `detail`.

- **The org role `viewer` is retired; `guest` replaces it (BREAKING).**
  `ORG_ROLES` — and therefore the `OrgRole` union and the `org_role` pg enum
  it mirrors — is now `["owner", "admin", "member", "guest"]`. Read-only
  access to everything is a SPACE concern (preset `viewer`); an org role that
  implicitly reads every space is exactly what space membership exists to
  stop, so a `viewer` becomes a `guest` plus an explicit `viewer` row in each
  space that existed at migration time. `ModulePermissionsSnapshot.byRole`
  changes key accordingly (`viewer` → `guest`); a module whose
  `permissionsContribution()` names `viewer` in `grantTo` must name `guest`
  (no in-tree module did — `@appstrate/module-ee` grants `billing:read` to
  owner/admin/member and needs no change, but a guest holding it would be a
  deliberate decision, not a rename). Existing `viewer` rows are moved by
  `scripts/migration/0008-org-viewer-to-guest.sql` (release notes).

- **New exports for space visibility.** `SPACE_VISIBILITIES`
  (`["open", "closed", "private"]`) and the type `SpaceVisibility`, read by
  the space-role resolver and by the `spaces.visibility` column.

- **New: the type `SpaceAssignment`.** One space membership an invitation
  applies when it is accepted (`{ space_id, preset_role }` or
  `{ space_id, custom_role_id }`), and the shape
  `org_invitations.space_assignments` stores. Wire-shaped, so the invite body,
  the stored column and every invitation response read the same object.

- **New: a module can enter a space.** `enterSpaceContext(c, spaceId?)` and its
  platform-side registration hook `setSpaceContextApplier()`. A module that
  gates a SPACE-level resource on a route family the platform does not
  space-scope (`chat`, `webhooks`, `mcp`) must call `enterSpaceContext` before
  its guard: org-level permissions carry no space-level string, so the guard is
  otherwise unsatisfiable. Same registration pattern as
  `setModulePermissionsProvider` / `setPermissionDenialHandler` — the platform
  wires the implementation at boot; calling it unwired throws rather than
  silently no-op-ing.

- **RBAC vocabulary gains a level (BREAKING for module authors).** Every
  permission string now belongs to exactly one level, `org` or `space`
  (`docs/architecture/RBAC_PERMISSIONS_SPEC.md` §3.4): an org role grants
  org-level strings, a space role grants space-level ones. Changed exports:
  `CoreResources` (`org` gains `settings`; `integrations` gains `configure`;
  new resources `roles`, `space-settings`, `space-members`),
  `CORE_RESOURCE_NAMES` (same shape, now derived from `CORE_RESOURCE_ACTIONS`),
  `ModulePermissionContribution` (a discriminated union on a new required
  `level` field: `{ level: "org"; grantTo }` | `{ level: "space"; presets }` —
  there is no default and no compatibility reading of a bare `grantTo`), and
  `ModulePermissionsSnapshot` (new required `byPreset` member). New exports:
  `CORE_RESOURCE_ACTIONS`, `CORE_RESOURCE_LEVELS`, `ORG_LEVEL_PERMISSIONS`,
  `SPACE_LEVEL_PERMISSIONS`, `SPACE_ROLE_PRESETS`,
  `getModulePresetScopes()`, and the types `PermissionLevel`,
  `OrgLevelPermission`, `SpaceLevelPermission`, `SpaceRolePreset`. Every
  module contributing permissions must add `level` to each entry and swap
  `grantTo` for `presets` on its space-level resources; `@appstrate/module-ee`'s
  `billing` entries are org-level.

- **`extractSkillMeta` no longer owns its own frontmatter parser.** It returns
  exactly what it did for a conforming document and keeps its `warnings`, but
  the PARSE now comes from `parseSkillFrontmatter`
  (`@appstrate/afps-shared/companion-files`, raised to `^0.8.0`), which reads
  the block with the **`yaml` library at the same major the skill runtime uses**
  — so this function, the platform's write-path gate and the agent that loads
  the skill can no longer disagree about what a `SKILL.md` declares.

  Consequences of a real YAML parse: block scalars, folded scalars, plain
  scalars continued on the following indented lines, quoted scalars with
  escaped quotes, inline `# comments` and CRLF documents are all read the way
  the runtime reads them — including a leading BOM, behind which the runtime
  reads NO frontmatter, so neither does this. Forms YAML rejects
  (`description: a: b`, `name:x`, a duplicate key, a non-mapping document, a
  non-string field) now yield empty fields plus a warning instead of a
  plausible-looking wrong value. It still **never throws**: a parse failure is
  reported through `warnings`, this function's existing contract.

  **`parsePackageZip` is unchanged, byte for byte.** It keeps applying the
  LOADER-side companion rule — skill `SKILL.md` present with a frontmatter
  `name`, decided by the same permissive substring probe as before — because it
  is also how already-published, immutable artifacts are read.

  **Requires `@appstrate/afps-shared@0.8.0` on npm before this release is
  published.**

- **`zod` dependency range moved to `^4.5.4`** (from `^4.4.3`). The floor a
  consumer's install has to satisfy rises accordingly; core's own schemas and
  exported types are unchanged.

### Added

- **`./map-with-concurrency`** — the bounded worker pool, moved into core from
  `apps/api/src/lib/map-with-concurrency.ts` unchanged. `mapWithConcurrency<T,
R>(items, limit, fn)` maps over `items` with at most `limit` callbacks in
  flight, preserves input order in the result, and on the first rejection lets
  in-flight callbacks settle while starting no new ones before propagating —
  the abort semantics a caller that rolls back partial work depends on. Moved
  because the CLI's `appstrate skills sync` needs the same pool against the
  rate-limited package routes, and a per-workspace copy is how the two pools
  this one replaced came to disagree in the first place. Additive, minor.

- **`./cache`** — one read-through cache primitive for the platform and its
  modules. `createCache<V>({ name, ttlMs, max })` (`CacheOptions`) returns a
  `Cache<V>`: `get(key, loader, { store? })` (`CacheGetOptions` — read-through
  with request coalescing, so concurrent loads of one key share a single
  loader call, and an optional `store` predicate that answers a value without
  keeping it), `peek`, `set`, `invalidate`, `clear`. `V` is constrained to
  non-`undefined` values: a loader that answers `undefined` is answered but
  never stored, so a miss is retried on the next call.
  Caches register by `name`; a duplicate name throws. `invalidate`/`clear`
  drop the local entry and publish a `CacheInvalidation` (`{ cache, key,
origin }`) on the transport given to `configureCacheBus` (`CacheBus`);
  `receiveCacheInvalidation` applies a frame from another process and ignores
  this process's own echo by `origin`. An invalidation landing while a load is
  in flight discards what that load would have stored. Test seams:
  `setCacheClock` (one clock for every TTL), `clearAllCachesLocally` (drops
  every registered cache without publishing).
  No shared store: the bus carries names and keys, never values. Replaces the
  hand-rolled TTL maps in the platform; additive, minor.

- **`effectiveMcpServerType`** (`./mcp-server-meta`, re-exported from
  `./mcp-server`) — the runtime an mcp-server actually spawns under: the
  Appstrate `_meta["dev.appstrate/mcp-server"].runtime` override when present,
  the MCPB `server.type` otherwise. `getMcpServerRuntime` is unchanged and still
  exported; it reads the override alone, and every caller that needed a runtime
  had to bolt the `?? server.type` fallback on by hand. Three did, and one of
  them did it late: the connect-login spawn path forwarded the raw
  `server.type`, so the same bun-native package ran under `bun` for an agent run
  and under `node` for a connect login. The fallback now has one definition.
  `server.type` is returned VERBATIM rather than narrowed to
  `McpServerRuntime`, because the SPA reads unvalidated draft manifests where an
  author's typo must still display as written; `undefined` means neither source
  declared one, which for a spawn means "not runnable" and is the caller's to
  fail closed on.
  Additive — no existing export changes shape, so this is a minor.

- **`formatErrorChain`** (`./errors`) — renders an error and every `cause`
  beneath it as one `": "`-joined string. It exists because `{ cause }` was
  threaded through this codebase with nothing on the other end to print it, and
  both obvious renderers are blind to it: V8 builds `.stack` at construction and
  never walks the chain (measured on Bun 1.3 —
  `new Error(o, { cause: i }).stack.includes(i.message)` is `false`), and pino's
  `err` serializer — which DOES walk it, with no configuration needed — only
  fires for a property named `err` holding an `Error`, against 194 log sites in
  this repo that pass `error: getErrorMessage(err)`, a pre-flattened string.
  Bounded: at most five `cause` links past the outermost error, and an
  identity-tracked walk so a cyclic chain terminates (`[circular cause]`) rather
  than hanging. Returns exactly `getErrorMessage(err)` when there is no cause,
  so it is a drop-in at any existing site.
  The chain is OPERATOR-facing — a `cause` routinely carries SQL constraint
  names, upstream URLs and credential-adjacent context — so it belongs in a log
  and never in an HTTP response body. `ApiError.toProblemDetail` reads `message`
  and never `cause`; that boundary is asserted by tests on both sides.
  Additive — no existing export changes shape, so this is a minor.

- **`SIDECAR_AUTH_HEADER`** (`./sidecar-types`) — the request header carrying the
  per-run token that authenticates the agent container to its own sidecar,
  `x-appstrate-sidecar-auth`. It exists because the sidecar's control surface
  used to have no inbound auth at all, on the stated ground that "the security
  boundary is the per-run Docker network" — which stopped being true once
  integration runner containers were attached to that same network and handed
  the `sidecar` hostname. A runner could therefore reach `/llm/*` and spend the
  org's real provider credential unattributed. The surface now denies by
  default, exempting only `/health`.
  Published because both halves of the boundary must agree on the spelling and
  they are built in different packages: the platform mints the token and stamps
  it into the agent env, the sidecar reads it back. A literal in two places is
  how that drifts.
  Additive — no existing export changes shape, so this is a minor.

### Removed

- **`PUBLISHED_FILE_LOG_EVENTS`** (`./file-uri`) — a one-element array whose
  only element was `PUBLISHED_FILE_LOG_EVENT`, which is exported beside it. It
  existed to hold two spellings, the current `"file"` and the pre-#1177
  `"document"`, so a reader could filter `run_logs` rows without knowing which
  era each row was written in. The `"document"` arm went with the rest of that
  rename and no row carries it any more, which left a list deriving its single
  value from the constant next to it and no in-repo consumer for it: both
  readers (the web shell's run page, the chat module's run card) compare
  against `PUBLISHED_FILE_LOG_EVENT`, and so does the sink that writes the tag.
  Consumers matching against the array should compare against
  **`PUBLISHED_FILE_LOG_EVENT`** — same value, `"file"`, so nothing on the wire
  moves and no row starts or stops being recognised.

- **`ACCEPTED_RUNTIME_TOOL_IDS`** (`./runtime-tools-catalog`) — a second binding
  for a list that was already exported. It was defined as
  `[...SELECTABLE_RUNTIME_TOOLS]`, so the two sets were identical by
  construction and could not drift; the sole reason its own docblock gave for
  keeping it was a type one — that `z.enum()` needs a non-empty MUTABLE tuple
  and would not take the `as const` readonly tuple. That stopped being true:
  Zod 4's `z.enum` is declared `<const T extends readonly string[]>`, so
  `z.enum(SELECTABLE_RUNTIME_TOOLS)` compiles and infers the same exact literal
  union. With the reason gone the binding is transition scaffolding
  (`docs/NO_TRANSITIONAL_CODE.md` §3) and is deleted rather than re-justified.
  The two lists genuinely differed only while the retired `publish_document`
  spelling (#1177) was resolved on read; that alias table is long gone, and a
  stray retired id is DROPPED and reported by `canonicalizeRuntimeToolIds`,
  never remapped. That history now lives on `canonicalizeRuntimeToolIds`, which
  implements it.
  Consumers should import **`SELECTABLE_RUNTIME_TOOLS`** — same five ids in the
  same order, so no manifest, no wire enum and no generated JSON Schema moves.
  Removing a published export is breaking, so this is a **major**.

### Changed

- **`parsePackageZip` no longer accepts a bare `number` as its second argument**
  (`./zip`) — the retired positional `maxSize`, replaced by
  `ParsePackageZipOptions` in 6.0.0. TypeScript callers now get a compile error;
  a plain-JS caller that passes a number gets a `TypeError` naming the object
  form and the value it passed. Pass `{ maxSize: N }`.
  The check is a runtime throw and not a deletion on purpose: with the branch
  simply gone, a number falls through `options ?? {}`, `maxSize` reads
  `undefined`, and the DEFAULT 10 MB ceiling silently replaces the limit the
  caller asked for — a caller requesting 1 MB would get 10 MB with no error at
  all. A retired form that can still arrive from outside fails loudly, never
  works (`docs/NO_TRANSITIONAL_CODE.md` step 5).
  A `TypeError` rather than a `PackageZipError`: nothing is wrong with the
  archive, the call is. Consumers catching `PackageZipError` around this call
  will NOT catch it, which is the intent — a caller-API defect must not be
  rendered into the 400 an uploader reads.
  Breaking for any consumer still on the positional form, so this is a **major**.

- **A rejected unknown body key now names ITSELF in `errors[].field`**
  (`./api-errors`) — `zodIssuesToFieldErrors` previously rendered every
  `unrecognized_keys` issue through the generic path, and Zod 4 gives that issue
  an EMPTY `path`. The field therefore fell back to the caller's `param` option,
  or to the placeholder `"body"` when there was none. A request carrying
  `{"skillIds":["@a/b"],"extra":1}` came back blaming `skillIds` — a field that
  was correct — and a body with no `param` came back blaming `"body"`, which
  points at nothing. Both are now the offending key, taken from `issue.keys` and
  prefixed with the issue's own path for a nested object.
  A body with N unknown keys now yields N entries instead of one, each naming
  its own key; a single key keeps Zod's exact message. `errors[].code` is still
  `unknown_field` and the status is still `400`, so a consumer that branches on
  the code is unaffected — one that branches on `field === "body"` is not.
  Every other issue code is byte-identical, including the `param` fallback,
  which still fires for a genuinely path-less issue such as a root-level
  `invalid_type`.
  This lands with ~65 request bodies closing at once across the platform, so it
  is the difference between a 400 a caller can act on and one that sends them
  to the wrong field.

- **`integrationManifestSchema` refuses a bare auth-scheme
  `delivery.http.prefix`** (`./integration`) — a new hard rejection of a
  manifest that validated on 9.0.0, so an integration that installed before now
  fails to install. AFPS §7.6 defines `prefix` as a LITERAL prepended to the
  rendered credential, and the injector concatenates it verbatim, so
  `prefix: "Bearer"` under `Authorization` (or `Proxy-Authorization`) sends
  `Authorization: BearerTOKEN` — a malformed credential every upstream answers
  with a 401 that names nothing. Appstrate used to splice the missing separator
  in at request time; that read-time repair is gone, so the defect is caught
  where the manifest author can still act on it, and the message names the fix
  (`Write "Bearer ".`). The rejection is narrow: only a prefix that is nothing
  but an RFC 9110 `token`, and only in those two header positions. A composite
  (`"Token token="`), a cookie one (`"session="`), and any prefix on any other
  header are untouched — there a bare token is an ordinary literal.

  Manifests already stored are NOT revalidated on read, so this fixes nothing
  that is already installed: `scripts/migration/0005-afps-bare-auth-scheme-prefix.sql`
  moves `packages.draft_manifest` and `package_versions.manifest`, with a
  `WHERE` that is exactly the condition the validator now refuses.

- **`@appstrate/afps-shared` dependency range moved to `^0.7.0`.** Two things
  moved it, and both are behaviour a core consumer receives only if the range
  admits them.

  First, `isBareAuthSchemePrefix` — the grammar behind the rule above —
  is exported from `@appstrate/afps-shared/delivery-http`, the leaf that
  already owns the `delivery.http` projection both core and
  `@appstrate/afps-runtime` read. It lives there rather than here because the
  runtime has a second authoring surface for the same value (a hand-written
  local creds file, which no manifest validator ever sees) and must refuse the
  identical form; a copy of the token grammar on each side is the shape this
  change exists to retire, and the runtime deliberately carries no
  `@appstrate/core` runtime dependency. That arrived in `afps-shared@0.6.0`,
  which is on npm.

  Second, the two `guardedFetch` changes below. `./ssrf` is a pure re-export
  barrel over `@appstrate/afps-shared/guarded-fetch`, so what a consumer gets
  from it is decided ENTIRELY by the version their install resolves — and the
  published `0.6.0` still has `maxRedirects ?? 5`, the non-conformant 301/302
  clause, and no `DEFAULT_MAX_REDIRECTS`. Those changes ship in
  `afps-shared@0.7.0`; `0.x` puts breaking changes in the MINOR position, so
  `^0.6.0` does not admit them and the floor had to rise. Nothing in core's own
  surface moves for this, beyond the one re-export named below.

  **Publish `afps-shared@0.7.0` before this release** (`git tag
afps-shared@0.7.0`; see `packages/afps-shared/CHANGELOG.md`). Until it is on
  npm, `bun scripts/verify-package-resolves.ts packages/core` fails — it packs
  core and installs the real tarball outside the monorepo, so an unpublished
  leaf fails HERE rather than in the first consumer's `npm install`. That is
  the gate working, not a regression.

- **`isMultipleFileField` now agrees with `isFileField`** (`./form`) — the two
  predicates were two rules. `isFileField` asked "`format: "uri"` plus a
  DECLARED `contentMediaType`"; `isMultipleFileField` tested
  `!!items.contentMediaType`. `{ type: "array", items: { format: "uri",
contentMediaType: "" } }` is the input that separated them — a file field that
  was not multiple — and `mapAfpsToRjsf` therefore emitted `ui:widget: "file"`
  WITHOUT `multiple` for it, i.e. a single-file picker bound to an array
  property. Both are now derived from ONE single-file-node predicate, so an
  empty-but-present `contentMediaType` is a file field on both. Whether the
  media type is well-formed is the manifest validator's job, not a UI
  predicate's; this is the reading `apps/api`'s inline-run synthesiser already
  documents and relies on. No export was added or removed.

  That predicate stays a copy of `@appstrate/afps-shared/file-field`'s rather
  than an import of it, deliberately: core ships as source, so a consumer's
  `tsc` compiles these files against whatever `@appstrate/afps-shared` their
  own install resolves. The floor this window raises to is `^0.7.0`, and
  `0.7.0` is the FIRST release to export `isMultipleFileField` from that
  subpath — it is not on npm yet, so importing it today breaks every consumer
  install, exactly as importing it at the previous `^0.6.0` floor would have
  (published `0.6.0` exports only `isFileField` there; verified against the
  tarball, not inferred). `packages/core/test/form.test.ts` asserts the two
  agree table-wide so they cannot drift while they are apart. The remaining
  step to merge them is now only the publish: once `afps-shared@0.7.0` is on
  npm, this block can become
  `export { isFileField, isMultipleFileField } from "@appstrate/afps-shared/file-field"`.
  The three helpers underneath (`isSingleFileNode`, `resolveItems`,
  `resolveType`) are private to the leaf on purpose and stay duplicated
  regardless — they are implementation detail of those two predicates, not
  surface.

- **`guardedFetch` follows the WHATWG 301/302 method rule** (`./ssrf`, shipped
  in `afps-shared@0.7.0` — see the range entry above) — the
  downgrade clause read `(301 | 302) && method !== "HEAD" → GET`, so a 302'd
  `PUT`/`PATCH`/`DELETE` was re-issued as a bodyless `GET`: a request the caller
  never made, silently. WHATWG fetch (HTTP-redirect fetch step 11) and RFC 9110
  §15.4.3 downgrade **POST only**; 303 still downgrades everything except
  GET/HEAD, and 307/308 still preserve method and body. `GET` and `POST`
  callers — every current one in this repo — are unaffected.

- **`guardedFetch`'s default `maxRedirects` is 10, not 5** (`./ssrf`, shipped
  in `afps-shared@0.7.0` — see the range entry above), and the constant is now
  re-exported from `@appstrate/core/ssrf` as **`DEFAULT_MAX_REDIRECTS`**, so a
  consumer calling `guardedFetch` from this package can name the ceiling
  instead of copying the number. It was
  one of two unrelated budgets for the same job (the credential-proxy follower
  in `@appstrate/afps-runtime` hard-coded `10`), and 10 is the value with a
  reason: multi-step OAuth/CAS chains do not always terminate within five hops.
  The cap is a loop/DoS bound, not a trust boundary — every hop is still
  independently DNS-checked, allowlist-checked and credential-stripped — so
  nothing is weakened by the raise. Callers that want the old ceiling pass
  `maxRedirects: 5`.

- **`ApiError` accepts an optional `cause`** (`./api-errors`) — a new optional
  member on the constructor's options object, forwarded to `Error`'s
  `ErrorOptions`. ESLint's `preserve-caught-error` only inspects
  `throw new <builtin Error>`, so it is structurally blind to custom subclasses;
  repo-wide that leaves 62 `throw new <CustomClass>` sites inside `catch` blocks
  carrying no cause, and `ApiError` is the most-thrown of them. Without this
  parameter the obligation was not merely unenforced, it was inexpressible.
  Purely additive: omitting it leaves the constructed error with no `cause` own
  property at all (not one set to `undefined`), so nothing existing changes
  shape, and `toProblemDetail` is untouched — the cause is log-only.

- **`CreateUploadUrlOptions.maxSize` is required, and `Storage.createUploadUrl`
  no longer takes `opts` optionally** (`./storage`) — a breaking type change
  with no runtime behaviour change for any caller that already declared a size.
  An omitted `maxSize` was signed into the proxy-upload token as `s: 0`, and `0`
  meant "unbounded" — a form three separate accept-sites had to keep special-
  casing (`maxSize > 0` in the FS/proxy sink's mid-stream ceiling and its
  exact-size check, `payload.s > 0` in the `PUT /api/uploads/_content` route)
  and that `createProxyUploadDescriptor` produced by default, so the retired
  form had a producer keeping it alive. Nothing has minted such a token since
  size became mandatory upstream: the platform's only caller rejects
  `size <= 0` before signing and passes `min(size, declared)`, and the signed
  expiry is clamped to at most an hour, so the last `s: 0` token expired long
  ago. Making the field required moves the guarantee into the type, which is
  what let all five accept-sites go — including the two on the S3 presign path
  (`ContentLength` and the echoed `Content-Length` header), which are now
  unconditional. Callers that omitted `maxSize` must pass the exact declared
  byte count; the S3 presign path will now sign a `Content-Length` for them,
  which the client must echo.

## [9.0.0] — 2026-08-26

Published from tag `core@9.0.0`. This window REMOVES an export, which is the
major break that set the number — see **Removed** below for the one removal.

### Removed

- **`syntheticAliasErrorMessage`** (`./model-swap`) — interpolated the
  org-chosen alias into the string both retry classifiers read, so an alias
  containing `500`, `502` or `overloaded` turned a terminal failure into a
  retried one. Replaced by **`syntheticAliasClassifierMessage`**, which takes no
  `ModelSwap` and so has nothing org-controlled to interpolate; see the entry
  under Added. The alias moved to `error.model` on the wire body, so operators
  keep the "which model" signal.

### Changed

- **`completionMatches`** (`./connect-handshake`) — narrows on an identifier
  BOTH sides carry. It was a first-match chain, so an identifier only one side
  carried decided in a direction it must not: a completion carrying a `state`
  and no `packageId` fell through to the permissive tail and was accepted by
  EVERY target, including one that identifies nothing — the opposite of the
  fail-closed rule the same doc comment promised. That is the shape the OAuth
  callback emits on its early failures (`popupHtmlError(msg, { state })`, where
  the package is only known once the signed state is decoded — the step that
  failed), so a Gmail OAuth failure drove an unrelated ClickUp connect card into
  its error state. Now a conjunction: a shared identifier that disagrees
  rejects, at least one shared identifier must match, and only a completion
  naming NEITHER a flow nor a package stays for everyone. Signature and origin
  policy unchanged; strictly narrowing — 5 of the 36 target x completion cells
  move accept to reject, none the other way. One accepted cost: a surface
  holding only a `packageId` no longer mirrors the callback's state-only
  failures; the fix for that is to widen the SENDER, not this predicate.

- **`classifyModelError`** (`./model-error`) — behaviour change, name and
  signature unchanged. A known status now decides the verdict over the prose it
  travelled with — BELOW the two categories that are read first and are
  unchanged: a dead credential (`401` `402` `403` → `credential_unavailable`)
  and a throttle (`429` → `rate_limited`, which stays **retryable**). Under
  those, a known 4xx is `invalid_request` (terminal) and a 5xx
  `upstream_unavailable` (retryable). Previously only `400` was named, and the
  generic `"Upstream model error"` this package emits at the alias boundary fell
  through to the transient branch — so `404` `405` `408` `409` `413` `415`, six
  of the fourteen statuses `projectAliasUpstreamStatus` forwards, read as
  retryable while pi-ai read the same sentence as terminal. `413` makes it
  concrete: an oversized prompt was offered a retry, on a request that can never
  succeed. The two classifiers now agree on all fourteen, pinned by a test in
  `@appstrate/runner-pi` (core may not import the SDK). Messages carrying NO
  status are unchanged, the status-less `"Upstream model error"` included.

- **`validateAgainstSchema`** (`./schema-validation`) — no longer throws on a
  schema Ajv cannot compile; it returns `{ valid: false }` carrying the
  compiler's message. `compileCached` stays the throwing path for callers that
  want the compile error, and now strips a root `$schema`, so a document
  declaring draft-04/06/07 or 2019-09 is validated on the 2020-12 dialect
  instead of failing to compile. The server had this workaround and core did
  not, which broke the server/CLI parity this module promises.

- **`sanitizeFilename` truncates on whole code points** (`./naming`), and
  `encodeFilenameHeader` / `attachmentDisposition` are now total. The cap was a
  `slice` over UTF-16 code units, so a name whose 255th unit was the first half
  of a surrogate pair became a LONE surrogate — a string `encodeURIComponent`
  throws `URIError` on. That name is durable (`files.name`, part of the
  `(run_id, sha256, name)` dedup identity), so every later download of the file
  500'd on both serving branches. The orphaned half is now dropped, and an
  unpaired surrogate reaching either encoder from any other producer becomes
  U+FFFD instead of a throw. No signature changes; a well-formed name — emoji
  and CJK included — encodes byte-identically to before.
- **`PUBLISHED_FILE_LOG_EVENTS` is deprecated** (`./file-uri`) — both readers
  (the web shell's run page, the chat module's run card) now compare against
  the singular `PUBLISHED_FILE_LOG_EVENT` the sink writes, so the list has no
  in-repo consumer left. It stays exported, unchanged and still `["file"]`,
  because removing a published name is breaking; delete at the next major.
  Nothing on the wire moves.
- **`@appstrate/afps-shared` dependency range moved to `^0.5.0`.**
  `@appstrate/core/zip`'s `stripWrapperPrefix` is now a verbatim re-export from
  the new `@appstrate/afps-shared/archive-prefix` — the export, both overloads
  and the identity-return behaviour are unchanged, so this is not a surface
  change. It moved because `packages/afps-runtime` carried a token-for-token
  copy of the same algorithm, each pointing at the other and asking a human to
  keep them aligned, with no parity test. That is the shape that had already
  drifted three times for the MIME set, one of those corrupting every OOXML
  download.

  **Publish `afps-shared@0.5.0` before this release.** The ordering is already
  enforced — `verify-package-resolves.ts` packs the real tarball, installs it
  outside the monorepo and typechecks every subpath, so an unpublished leaf
  fails the publish rather than the first consumer's `npm install`. Declaring
  `^0.5.0` rather than leaving `^0.4.0` only changes WHICH error it fails with:
  `ETARGET / no matching version` at install, which names the missing artifact,
  instead of a `TS2307` three layers down inside `node_modules`.

### Added

- **`syntheticAliasClassifierMessage`** (`./model-swap`) — REPLACES
  **`syntheticAliasErrorMessage`**, which is REMOVED. Same neutral prose, one
  difference: it takes no `ModelSwap`, so an alias cannot be interpolated into
  it. Both classifiers that read this string are substring matchers — pi-ai's
  `isRetryableAssistantError` alternates over `429`/`500`/`502`/`503`/`504`/
  `524`/`overloaded`/`rate.?limit`/the timeout family, and this package's own
  `classifyModelError` reads a `\b[45]\d\d\b` out of it — while an alias is
  ORG-CONTROLLED text. An alias named `gpt-500-fast` (not a contrived name)
  made EVERY failure on it retryable, terminal `400` included, on both
  classifiers. The status is still interpolated, and only from the enumerated
  forwardable set, so the integers that can appear are a closed list of
  fourteen. Callers of the old helper drop the swap argument and pass the
  status alone.
- **`syntheticAliasErrorBody`** (`./model-swap`) — **behaviour change**, name
  and signature unchanged. The alias moved OUT of `error.message` and into a
  new `error.model` field — `error.message` is now
  `"Upstream model error (status 502)"` and `error.model` is `"<alias>"`. An
  operator still reads which model failed; the sentence a classifier consumes
  no longer carries org-controlled text. A consumer parsing the alias out of
  `error.message` must read `error.model` instead.
- **`projectAliasUpstreamStatus`**,
  **`ALIAS_COLLAPSED_TRANSIENT_UPSTREAM_STATUS`** and
  **`ALIAS_COLLAPSED_TERMINAL_UPSTREAM_STATUS`** (`./model-swap`) — the
  allowlist an aliased upstream status must pass before it is disclosed, and
  the two codes the rest collapse to. A status describes the transaction, not
  the backing, which is why forwarding one costs no opacity and buys back the
  container's retry budget — but that reasoning holds only for GENERIC codes.
  `529` is Anthropic's own overload code, `520`–`526` say the backing sits
  behind Cloudflare, `402` is an aggregating gateway out of credit, `422` is
  Mistral's validation verdict where Anthropic and OpenAI answer `400`, and
  `431` is an edge code no model API emits: each names a backing as surely as
  its prose does, so each is collapsed. The collapse target is chosen by the
  status CLASS, because pi-ai's retry classifier reads the projected status out
  of the message text and a single target would decide retryability for every
  failure alike: a 4xx collapses to `400`
  (`ALIAS_COLLAPSED_TERMINAL_UPSTREAM_STATUS`, matched by neither of pi-ai's
  patterns, so a permanent failure fails fast) and everything else to `502`
  (`ALIAS_COLLAPSED_TRANSIENT_UPSTREAM_STATUS`, retryable). An allowlist, not a
  denylist: the space of vendor- and CDN-specific codes is unenumerable, so a
  new one must default to opaque — and the class-based target makes that
  default right on the retry axis too. Both boundaries that replace an upstream
  failure — the sidecar's re-originated `pi-messages` error event and the
  platform gateway's synthesized response — now call it, so they cannot drift
  apart. Additive; nothing removed or renamed.
- **`isUnconstrainedSchema`** (`./schema-validation`) — "can this schema reject
  any object at all?", the predicate the validators short-circuit on. Additive;
  nothing is removed or renamed. It replaces the `!schema.properties ||
Object.keys(schema.properties).length === 0` test that three validators
  carried, which answered a DIFFERENT question: `properties` says what a named
  key must look like, and a schema constrains plenty without naming one.
  `{properties: {}, required: [...]}`, `{properties: {},
additionalProperties: false}` and `{allOf: [{required: [...]}]}` were all
  returned as `valid: true` before Ajv ran — under `strict: false` Ajv would
  have enforced every one. **Behaviour change**: such a schema is now enforced,
  so a value that used to pass may now be rejected. A schema carrying nothing
  but `type` / `title` / `description` / `$schema` / `$comment` (and an empty
  `properties`) still short-circuits exactly as before.
- **`./model-error`** — `classifyModelError`, `ModelErrorCategory`,
  `ModelErrorInput`, `ModelErrorClassification` and
  `MODEL_ERROR_RETRYABLE_BY_CATEGORY`. THE rules that turn a raw provider
  failure string into a provider-neutral verdict, moved out of the chat module
  so the run surface classifies with the same ones. `ChatTurnErrorCategory`
  (`./chat-turn-metadata`) is now an alias of `ModelErrorCategory` — same five
  values, same persisted field, no behaviour change for any input.
  `retryable` is derived from the category alone, so every path that rebuilds
  one (live classification, stream marker, persisted turn) reaches the same
  answer.
- **`./connect-handshake`** — `INTEGRATION_CONNECT_CHANNEL`,
  `INTEGRATION_CONNECT_MESSAGE_TYPE`, `IntegrationConnectCompletion`,
  `buildIntegrationConnectCompletion`, `integrationConnectOrigin`,
  `isIntegrationConnectCompletion`, `isIntegrationConnectMessage`,
  `completionMatches` and `acceptsCompletionMessage`. The
  completion handshake an integration-connect flow uses to tell the surface
  that started it that the connection landed — the `BroadcastChannel` name, the
  `postMessage` type, the payload, and the origin policy for both directions.
  These were private constants duplicated across the API, the SPA and the chat
  module, kept aligned by "must match" comments, and the two senders had
  already drifted: one scoped its `postMessage` to the platform origin, the
  other posted to `"*"`. Additive; nothing is removed or renamed. Out-of-tree
  modules that render their own connect surface should read the constants from
  here rather than re-declaring them, and MUST validate `event.origin` with
  `isIntegrationConnectMessage` before acting on a `message` event.

  `completionMatches` (which waiting surface a completion is addressed to, by
  `state` and `packageId`) and `acceptsCompletionMessage` (that correlation
  behind the origin check, for the `postMessage` carrier) are part of the same
  contract and were added in the same unreleased window. They were briefly
  declared inside `@appstrate/module-chat` instead, where the dashboard's own
  connect popup could not import them — so it re-implemented the gate with no
  correlation at all and any successful completion, for any integration,
  settled it. Both carriers fan out (`BroadcastChannel` to every listener on
  the origin, `postMessage` to every listener on the window), so a surface that
  waits on a specific integration MUST correlate. `completionMatches` is a type
  guard narrowing `unknown` to `IntegrationConnectCompletion`, so it can be
  applied directly to a raw `event.data`.

## [8.0.0] — 2026-08-25

Breaking, batched per the release policy in `.github/workflows/publish-core.yml`:
these changes accumulate here until a deliberate major. **This is that major —
`8.0.0`** — and the version moved in `package.json` ahead of publication, which
is the opposite of what this section said for most of the cycle. The reason it had to move is worth stating, because the argument for
holding it at `7.0.0` was sound about the thing it was reasoning about and
silent about the thing that actually breaks.

`CORE_VERSION` (`src/module.ts`) is not documentation. It is the **only** input
to the platform's module-compatibility gate: `enforceCoreVersionContract` reads
the `@appstrate/core` range a module declares and calls
`matchVersion([CORE_VERSION], declared)`, and a `null` result throws at boot
under the default `MODULE_CONTRACT_ENFORCE=fail`. That check runs against the
declared range regardless of how the module resolves core — so "cloud never
resolves core from npm" (true, and stated below) does not exempt it. With
`cloud` declaring `>=8.0.0` and the constant reading `7.0.0`,
`maxSatisfying(["7.0.0"], ">=8.0.0")` is `null` and **Cloud mode does not
boot**. `@appstrate/cloud` is not a built-in, and `>=8.0.0` matches none of
`IN_TREE_RANGE_PREFIXES`, so no carve-out applies.

The symmetric half is worse, because it is silent: a module declaring the
`^7.0.0` this file recommended is **admitted** by the same comparison and then
calls `services.setDocumentStorageLimit`, which the removals below deleted.
That is verbatim the risk the gate's own message names — "a stale module can
call a platform service whose signature moved under it — silently, without an
error." Holding the constant at a version whose surface no longer exists is
what produced both halves.

Publishing `8.0.0` to npm was gated on the `core@8.0.0` tag, independent of the
branch that wrote this; what moved here is the constant the platform compares
against, plus the `version` field the drift guard
(`test/core-version.test.ts`) pins it to.

**Out-of-tree consumers.** The config removals below touch nothing `cloud` or
`connect-helper` import. The `document` → `file` rename (#1177) does: both
consume `module`, `api-errors`, `telemetry` and `permissions`, and the rename
lands on all four — the symbols a consumer imports today are
`PlatformServices.cleanupSessionDocuments` / `setDocumentStorageLimit`,
`documentCountExceeded`, `recordDocument*` and `CoreResources.documents`.

Holding the version at the published `7.0.0` would have protected them at the
TYPE level only, which is the second reason it was the wrong lever. `cloud`
also binds one of these off the LIVE services object the platform injects at
runtime — until #1177 that read was
`services.setDocumentStorageLimit.bind(services)`
(`cloud/src/billing/storage-entitlement.ts`; it binds `setFileStorageLimit`
today, see below) — and a compile-time pin does nothing for a property read at
boot.

That seam was held open for a while by a deprecated `setDocumentStorageLimit`
alias declared beside the canonical `setFileStorageLimit`. **The alias is now
gone**, and the two repos move in lockstep instead: `cloud` binds
`setFileStorageLimit` and declares `@appstrate/core` `>=8.0.0`. That range is
not cosmetic — the published `7.0.0` exposes ONLY the old name, so a cloud
build resolving `7.0.0` would typecheck against a services object without the
member it now reads. Local dev resolves core through a workspace symlink and
would not have caught it.

**Ship order is therefore fixed, and it is the platform FIRST**: platform
release → `cloud` (appstrate/cloud#52) → npm publication of core `8.0.0`
whenever it suits other consumers. The instinct is the opposite, so the reason
is worth stating: the cloud image is built
`FROM ghcr.io/appstrate/appstrate:${APPSTRATE_VERSION}` and resolves core out
of that image at `/app/packages/core`, so platform and cloud are ONE deployed
artifact and cannot drift apart at runtime. What does gate cloud is its CI,
which typechecks inside the newest PUBLISHED appstrate release — and
`v1.0.0-beta.51` carries only the old name, so cloud stays red until a release
ships the new one. Cloud never resolves core from npm at all.

`cleanupSessionDocuments` → `cleanupSessionFiles` never had such an alias. Its
only consumer is the in-tree `@appstrate/module-chat`, which ships in the same
image and was renamed in the same commit, so an alias would have needed a
ledger owner in `scripts/verify-module-contract.ts` that does not exist — a
fiction rather than a contract. An out-of-tree module binding the old name off
the live services object WILL break; that is the accepted cost, recorded here
rather than left as an oversight. The same now goes for the storage-limit
capability.

`connect-helper` reads none of this surface and is unaffected either way.

The eventual major release of this branch still requires a matching code change
in `cloud`, not just a version bump.

An AFPS agent manifest used to declare TWO parameter schemas — `input` (asked
per run) and `config` (set once at setup). AFPS 0.3 removed `config`; whether a
value is asked every time or stored once is a deployment policy, not a property
of the package. Core no longer reads `manifest.config` at all.

`document` is a false friend: the entity is any file an agent produced —
Markdown, HTML, source code, a PDF, an image — but the word promises a Word or
PDF document to every reader, the model included. The concept is renamed to
`file` throughout (#1177).

The rename first landed here with a read alias on every wire-visible and
persisted spelling. **Those aliases are gone**, and they never reached npm: they
were added and removed inside this same unreleased window, so relative to the
published `7.0.0` they are not a deprecation, they simply never existed. What
went with them is listed under Removed — the legacy permission-resource table,
the retired runtime-tool event type, and the `document://` URI prefix.

**No read alias survives this release.** The two that were argued for on the
grounds that a RELEASED build had written values a current build still reads —
the `"document"` tag in `PUBLISHED_FILE_LOG_EVENTS` (a `run_logs` row is
immutable once written) and the `publish_document` runtime-tool id on a
persisted manifest (a published package version is immutable) — are gone too:
no such row and no such manifest exists. A deployment that held one would see
that single log row render without its attachment, and that one tool id
dropped from the manifest with the drop reported — never a silent
reinterpretation. The platform-side environment variables moved too, with no alias
(`FILE_MAX_BYTES`, `RUN_MAX_FILES`, `FILE_RETENTION_DAYS`,
`WORKSPACE_MAX_FILES_BYTES`) — see the platform CHANGELOG; core reads none of
them, it only names them in docblocks.

### Added

- **Alias-opacity surface** (`./model-swap`, #1202) — `ALIAS_CLIENT_API_SHAPE`,
  `AliasBackingApiShape`, `isAliasBackingShape`, `isAliasClientShape`,
  `isAliasInferenceCall`, `syntheticAliasErrorMessage`, and `ModelSwapBacking`
  (`./sidecar-types`). Together they let a caller-facing surface answer about an
  aliased model without naming the vendor behind it.
- **`isImageMime`** (`./mime`) — the one image-media-type test, replacing four
  copies.
- **`runProducedFilesPath`** (`./run-and-wait-client`) — the run-scoped files
  path, so callers stop building it by hand.
- **`anthropicThinkingBudgets`** (`./model-generation`) — the reasoning-budget
  table, published now that two runtimes read it.
- **`MAX_CACHED_VALIDATORS`** (`./schema-validation`) and **`OCI_REVISION_LABEL`,
  `ParsedImageRef`, `RuntimeImageMember`, `RuntimeImageTagMismatch`,
  `RuntimeImageTrio`** (`./image-ref`) — the bounds and types behind the
  compiled-validator cache and the image trio check.
- **`authorDefaults(schema)`** (`./form`) — the top-level properties of a JSON
  Schema that declare a `default`, as a plain value map. This is the author
  layer of input resolution, published so the platform and the CLI compute it
  identically: the same bundle must yield the same parameters whether the run
  is launched locally or on a platform. A property with no `default` stays
  ABSENT rather than becoming `null`, so a lower layer — or the schema's own
  `required` check — sees the truth.
- **`validateAgainstSchema` / `SchemaValidationResult`** (`./schema-validation`)
  — `validateConfig` / `ConfigValidationResult` under a name that describes
  what they do. Same signature, same verdict.
- **`./file-uri`** — the URI helpers, renamed from `./document-uri`.
  `appfile://<id>` is the only spelling written AND the only one read.
  Deliberately NOT `file://` — that scheme already means the local filesystem
  and MCP uses it for local resources, so an opaque platform id under it is
  ambiguous to the model and to every MCP client. Exports `FILE_URI_PREFIX`,
  `FILE_ID_RE`, `isFileUri`, `parseFileUri`, `fileUri`, `extractFileIds`,
  `extractFileIdsFromText` (plus the unchanged `upload://` helpers).
  `FILE_ID_RE` matches the `file_` row-id prefix — it was `doc_` until the
  rename reached the physical layer, and the old shape is no longer accepted,
  which is what made the `document://` prefix unreachable (see Removed).
- **`PUBLISHED_FILE_LOG_EVENTS`** (`./file-uri`) — every `run_logs.event` tag
  that announces a published file. It is `["file"]`: no retired spelling
  survives, for the reason stated under "No read alias survives this release"
  above. It lives beside `FILE_URI_PREFIX` because it is the same kind of
  thing — pure data about a wire spelling that two independent readers (the web
  shell's run page and the chat module's run card) must agree on, and two
  copies of it is how one of them silently stops matching and a file list never
  refreshes, with no error anywhere. It stays a list rather than a bare string
  so a future second tag is a data change here, not a predicate change in both
  readers.
- **`isFileProducedByRun`, `AGENT_OUTPUT_FILE_PURPOSE`** (`./file-uri`) — the
  one predicate answering "was this file row produced by this run, as opposed
  to merely consumed by it". Both halves of the pair are load-bearing:
  `GET /api/files?run_id=X` answers the run's whole CONTAINER, so a file
  chained in from an earlier run still carries `purpose: "agent_output"`, while
  an upload made FOR this run carries this run's id under
  `purpose: "user_upload"`. It had three independent implementations (the run
  page, the chat module's run card, the server-side `run_and_wait` payload) kept
  in step by a comment naming the other two; they now share this one. Lives in
  `./file-uri` for the same reason `PUBLISHED_FILE_LOG_EVENTS` does — a package
  may not import from `apps/web`, but all three can import core.
- **`./input-resolution`** — the platform's input resolution, previously
  private to `apps/api` and re-implemented by the CLI down to a byte-identical
  error message. `resolveEffectiveInput` collapses author defaults
  (`authorDefaults`), the editor's stored values and an ordered list of
  `overlays` into what a run executes with; `assertFieldsUnlocked` and
  `withoutLockedFields` are the two rules around locked fields. The overlays are
  a LIST rather than named fields because the hosts do not have the same layers:
  the platform resolves a scheduled trigger's frozen values under the caller's
  input, a local `appstrate run` has no schedules at all, and a named
  `scheduleValues` would leave the CLI carrying a field it can never fill. The
  refusal is injected (`lockedFieldError`) so each host keeps its own error
  surface — `ApiError(400, "locked_input_field")` on the platform, a CLI error
  type locally — without re-deriving the rule. The shape of all that is public
  too: `InputLayers` (one run's layers in precedence order), `InputOverlay` and
  `InputOverlayOrigin` (a layered source and the words the refusal quotes back —
  "schedule input" or "input"), and `LockedFieldErrorFactory` (the host-supplied
  error constructor).
- **`compileCached`, `MAX_CACHED_VALIDATORS`** (`./schema-validation`) — the
  module's compiled-validator cache, exported so `apps/api`'s three server-only
  validators compile through it instead of standing up a second Ajv instance.
  The second instance had diverged: no `removeSchema`, so its registry grew
  unbounded in a long-lived process and a schema carrying `$id` threw the second
  time it was compiled; and it evicted by clearing the whole map rather than
  FIFO.
- **`ACCEPTED_RUNTIME_TOOL_IDS`, `canonicalizeRuntimeToolIds`**
  (`./runtime-tools-catalog`) — the set of `runtime_tools` ids a PERSISTED
  manifest may carry, and the one helper every read path funnels stored ids
  through. It drops ids the platform does not know, collapses duplicates,
  preserves the author's order, and — the part that matters — REPORTS every
  drop to its caller rather than swallowing it, through the published
  `CanonicalizedRuntimeToolIds` result type.

  An alias table (`LEGACY_RUNTIME_TOOL_ALIASES` and friends, mapping the
  retired `publish_document` forward to `publish_file`) was drafted for this
  release and removed again before it shipped, so it never reached npm and
  needs no deprecation. Nothing carries the retired spelling: no system
  package, no stored manifest. An unknown id is now refused on author input
  and dropped-with-a-report on read — never guessed at.

- **`./image-ref`** — the image-reference parser and the runtime-image version
  contract, added after `7.0.0` was published and undocumented here until now.
  `parseImageRef` splits a ref into repository / tag / digest;
  `findRuntimeImageTagMismatch(trio)` compares the platform's own version
  against the `PI_IMAGE` and `SIDECAR_IMAGE` tags and reports which member
  stands alone; `OCI_REVISION_LABEL` is the label the complementary
  same-tag-two-builds check reads. Types: `ParsedImageRef`, `RuntimeImageTrio`,
  `RuntimeImageMember`, `RuntimeImageTagMismatch`. `packages/env` composes the
  operator wording; the rule and both its carve-outs live here.

- **`recordFileCreated`, `recordFileDeleted`, `recordFilePartialPublication`,
  `recordFileStorageLimitRejection`** (`./telemetry`) — the file-lifecycle
  counters behind `appstrate.files.created` / `.deleted` /
  `.partial_publications` / `.storage_limit_rejections`. They are published
  because the seam that calls each one is the caller's, not core's, which makes
  that seam part of the contract — so it is documented on every function.
  Three of the four are single-seam EVENT counters, where a second call site
  would report a number nobody can interpret: `commitFileRow` for a create (so a
  deduped agent-output republish, which never commits, is correctly not
  counted), `assertWithinOrgQuota` for a rejection (it fires once per logical
  refusal — the pre-flight reject OR the `FOR UPDATE` re-check, never both), and
  the finalize CAS winner for a partial publication. `recordFileDeleted` is
  deliberately the exception: it counts ROWS removed from the `files` table
  rather than events, so every row-removing path calls it — explicit delete,
  container-teardown detach-or-delete, and the retention GC sweep — and the sum
  stays interpretable. Its docblock names all three.

- **`CONTEXT_FREE_FILENAMES_PHRASE`** (`./naming`) — the six context-free
  deliverable filenames (`report.md`, `summary.md`, …, `file.md`) rendered as a
  prompt sentence fragment, to interpolate after "never use context-free names
  such as ". Published so every prompt-assembling runtime discourages the same
  six: the list and its rendering are one fact, and a second hand-written copy
  is how one runtime keeps steering models toward a name #1177's vocabulary
  made attractive. It supplies no trailing punctuation.

### Changed

- **`SubscriptionChatResolution` → `ChatModelResolution`** (`./chat-contract`),
  and the `PlatformServices` member `resolveSubscriptionChatModel` →
  `resolveChatModel` (`./module`). Both were named after ONE of the two arms
  they describe. The type's own discriminant is `subscription: boolean` and its
  `{ subscription: false }` arm is the API-key path, so the old name said the
  opposite of what half its values mean — and since the Pi unification put every
  chat turn on one engine, resolving the row is what the call does regardless of
  which credential backs it.

  `SubscriptionChatModel` deliberately keeps its name: it describes only the
  oauth2 arm, which is what it is. The `subscription` discriminant keeps its
  name too — it is accurate, and it is a shape crossing `ctx.services`.

  This is the item `docs/plans/post-pi-unification-cleanup.md` parked "for the
  next core major". That major came and went as 7.0.0 without it; doing it here
  is what stops it waiting for 9.0.0. Neither out-of-tree consumer (`cloud`,
  `connect-helper`) imports `./chat-contract`, and the only in-tree consumer is
  `@appstrate/module-chat`, which ships in the same image.
  `scripts/verify-module-contract.ts` pins the service name and was updated in
  the same commit.

- **`ModelSwap`** (`./sidecar-types`) gains two **required** members,
  `clientApiShape` and `backingApiShape`. This is the one breaking change in
  this release that hits a CONSTRUCTOR rather than a reader: code that builds a
  `ModelSwap` against 7.0.0 does not compile against 8.0.0. Both are needed
  because an aliased call is re-originated against the real backing — the
  client speaks one protocol shape and the backing another, and the sidecar's
  inbound allowlist keys on the CLIENT one (keying it on the backing would
  refuse every aliased call). The optional `backing` member is additive.
- **`./document-uri` → `./file-uri`**, symbol by symbol so a consumer can find
  the name it is holding: `DOCUMENT_URI_PREFIX` → `FILE_URI_PREFIX`,
  `DOCUMENT_ID_RE` → `FILE_ID_RE`, `isDocumentUri` → `isFileUri`,
  `parseDocumentUri` → `parseFileUri`, `documentUri` → `fileUri`,
  `extractDocumentIds` → `extractFileIds`, `extractDocumentIdsFromText` →
  `extractFileIdsFromText`. The `upload://` helpers are unchanged.
  No deprecated subpath alias is kept: the module is consumed in-tree only, and
  both out-of-tree consumers stay on the published version.
- **`findImageTagMismatch` → `findRuntimeImageTagMismatch`** (`./image-ref`),
  and it now takes the whole trio — `{ platformVersion, piImage, sidecarImage }`
  — rather than the two image refs. The old signature compared the pair to
  itself, so a platform at version X with both runtime images at X−1 passed. A
  platform version that is absent, empty or `dev` means "no release identity"
  and drops out of the comparison, degrading the rule to exactly the pair rule;
  a digest-pinned ref on either image still silences it entirely. The returned
  `oddOneOut` names the member whose value stands alone, which is NOT
  necessarily the thing to fix: a platform at X against a matched pair at X−1
  reports `"platform"`, and the fix there is to move the two images. Both names
  are post-`7.0.0`, so nothing published ever saw the old one.
- **`publish_document` → `publish_file`** — the runtime tool id, with
  `buildPublishDocumentDef` → `buildPublishFileDef`, `DocumentUploader` →
  `FileUploader`, `PublishedDocument` → `PublishedFile`,
  `DocumentPublishedEvent` → `FilePublishedEvent` (field `document_id` →
  `file_id`), `documentPublishedEvent` → `filePublishedEvent`, and the canonical
  event `document.published` → `file.published`. The legacy id is NOT accepted
  and NOT normalized: `publish_document` is refused on author input and
  dropped-with-a-report on read (`canonicalizeRuntimeToolIds`), never guessed
  at. See the `ACCEPTED_RUNTIME_TOOL_IDS` note under Changed.
- **`CoreResources.documents` → `CoreResources.files`** (`./permissions`), with
  `documents` removed from `CORE_RESOURCE_NAMES`. A stored `documents:read` /
  `documents:delete` scope no longer grants anything — see Removed.
- **`documentCountExceeded` → `fileCountExceeded`** (`./api-errors`), problem
  code `document_count_exceeded` → `file_count_exceeded`.
- **`recordDocumentCreated`, `recordDocumentDeleted`,
  `recordDocumentStorageLimitRejection`, `recordDocumentPartialPublication` →
  `recordFile*`** (`./telemetry`), metrics `appstrate.documents.*` →
  `appstrate.files.*`. Same rename on the `TelemetryProvider` interface.
- **`PlatformServices.cleanupSessionDocuments` → `cleanupSessionFiles`** and
  **`PlatformServices.setDocumentStorageLimit` → `setFileStorageLimit`**
  (`./module`).
- **`RunAndWaitDocument` → `RunAndWaitFile`**, **`fetchRunDocuments` →
  `fetchRunFiles`**, **`runAndWaitStepsWithDocuments` →
  `runAndWaitStepsWithFiles`** (`./run-and-wait-client`). The tool argument
  `context_documents` becomes `context_files`, the terminal payload key
  `documents` becomes `files`, the inline default `runtime_tools` selects
  `publish_file`, and the client calls `GET /api/files`.
- **`schema/agent.schema.json`** — the `runtime_tools` enum lists the canonical
  ids only. `publish_document` is not among them: an author manifest naming it
  fails validation, and a stored one has it dropped and reported.

### Removed

- **`mergeWithDefaults`** (`./form`) — replaced by `authorDefaults`. It
  materialised `null` for every declared property without a `default` and
  dropped undeclared caller keys, so a local `appstrate run` diverged from the
  same bundle on a platform.
- **`deepMergeConfig`** (`./schema-validation`) — nothing deep-merges any more.
  Input resolution is a shallow per-property overlay of four layers, which is
  what makes "which layer did this value come from" answerable at every call
  site. Its prototype-pollution guard goes with it because the recursion it
  guarded is gone, not because the concern was dismissed: a shallow spread of a
  `JSON.parse`d object cannot write through `__proto__`.
- **`validateConfig` / `ConfigValidationResult`** (`./schema-validation`) —
  renamed, see Added.
- **`LEGACY_PERMISSION_RESOURCE_ALIASES`, `canonicalPermission`,
  `canonicalPermissions`, `acceptedPermissionSpellings`** (`./permissions`) —
  the retired permission-resource table and the normalizer for stored scope
  strings, together with the second-chance branch inside `makePermissionGuard`
  that accepted a retired spelling directly. All three permission guards
  (`requirePermission`, `requireCorePermission`, `requireModulePermission`)
  delegate to that guard, so the removal reaches every one of them: a
  `documents:read` scope is now denied where `files:read` is required, along
  with the near-misses `file:read`, `files` and `files:read:extra`, and the
  denial is pinned unit-level for all three.

  This one has a caller behind it and the trade is deliberate. The alias never
  shipped — it was added and removed inside this unreleased window — but
  `documents:*` **is** the spelling every released Appstrate advertised, so a
  third-party OAuth client integrated against `v1.0.0-beta.51` holds it in
  config and now gets `invalid_scope` rather than a silent rewrite. For a beta
  with no production data a loud refusal is the right failure and a silently
  under-granted scope is not. Read-time normalization is also a translation
  layer that would have to be applied at every site forever, and each site that
  forgets it degrades silently: the scope is not rejected, it is dropped, and
  the credential merely does less than it was granted. Three platform tests
  were passing only because of the alias, which is the finding that justifies
  the removal on its own.

- **`LEGACY_RUNTIME_TOOL_EVENT_TYPES`** (`./runtime-tool-defs`) — the
  retired `document.published` runtime-tool event type. Its removal is safe for
  a structural reason rather than a version one: the only producer of that name
  is core's own `filePublishedEvent`, bundled into the SAME artifact as the
  trust-boundary acceptor that consumes it, so there is no version boundary
  between them and the retired name can now only arrive from a forged upstream
  event — which is what that acceptor's drop is for. Also post-`7.0.0` on both
  ends.
- **`LEGACY_DOCUMENT_URI_PREFIX`, `ACCEPTED_FILE_URI_PREFIXES`**
  (`./file-uri`) — the `document://` scheme and the accept-list that carried
  it. It survived to read historical rows, and finishing the rename at the
  physical layer made it unreachable: every URI ever written under the old
  scheme addresses a `doc_` id, and `FILE_ID_RE` accepts only `file_`. The one
  pair the accept path could still have matched — `document://` + `file_…` — is
  a form no build has ever emitted, since the scheme was replaced while ids
  were still `doc_`. A `document://` value now fails at `parseFileUri` instead
  of one line later on the id, in the same rejection.
- **`swapRequestModel`** (`./model-swap`) — the alias→real request-body rewrite.
  Its last caller was deleted with the alias-opacity change (#1202); the
  adaptive-Anthropic branch it still carried had become a second implementation
  of the live `compat: { forceAdaptiveThinking: true }` path. Verified to have
  no reader in this repo, in `cloud`, or in `connect-helper`.
- **`ALIASABLE_API_SHAPES`, `isAliasableApiShape`** (`./model-swap`) — the
  set of protocol shapes an alias could be backed by, and its membership test.
  Replaced by `AliasBackingApiShape` + `isAliasBackingShape`, which name the
  same concept from the side that matters at the sidecar's inbound allowlist.
- **`canonicalizeApiToolName`** (`./integration`) — collapsed to the identity
  function once the raw long-auth-key `api_call` aliases went, so its six call
  sites now test the name directly. Not re-exported under another name: there
  is nothing left to canonicalize.
- **`NpmVendorInput`, `PypiVendorInput`, `PypiRegistryResponse`**
  (`./mcp-server-bundle`) — un-exported, not deleted. They describe the vendor
  helpers' internal inputs and had no reader outside their own modules.
- **`InlineRunBody.config`** (`./platform-types`) — the inline-run routes no
  longer accept the field.
- **`publish_document.presentation`** (`./runtime-tool-defs`) — the
  `presentation: "primary"` argument, the `presentation` field on
  `PublishedDocument` / `DocumentPublishedEvent` (now `PublishedFile` /
  `FilePublishedEvent`), and the primary-selection rule the tool description
  carried. It conflated how important a file is with whether the UI opens it,
  allowed at most one per run, and made the producing agent arbitrate a
  presentation decision that was never its call — an agent writing three peer
  files had to crown one or leave the run looking empty. Which file a run
  features is now derived by the consumer from what the run produced (0 → none,
  exactly 1 → that one, N → none), so core neither declares nor transports it.
  `buildPublishFileDef` reads only `path` and `name`; an undeclared key, the
  retired `presentation` included, is ignored rather than rejected — losing a
  real deliverable over a dead argument would be the worse failure.

## [7.0.0] — 2026-08-21

Breaking release. Adds two names, and removes six with zero consumers anywhere — verified
across this repo and both out-of-tree consumers (`cloud`, `connect-helper`),
which import only `module`, `logger`, `api-errors`, `telemetry`, `permissions`
and `pairing-token`. Neither needs a code change; the lockstep is a version
bump on each side.

### Added

- `MODEL_API_SHAPES` (`./sidecar-types`) — the runtime array `ModelApiShape` is
  now derived from. See the `Changed` note below for why the type-only union
  was not enough.
- `OrchestratorRegistration.appliesWorkspaceTmpfsCap?: boolean`
  (`./platform-types`) — lets a backend declare that it enforces the workspace
  tmpfs size cap itself, so the prompt builder can tell the agent whether the
  cap is real. Optional, so existing out-of-tree registrations stay assignable.

### Removed

- `isFinalChatStep` (`./chat-turn-metadata`) — its only caller was the AI-SDK
  step loop deleted in #1173.
- `normalizeToolName` (`./naming`) — superseded by the
  `normaliseMcpToolNamespace` / `normaliseMcpToolBody` pair this same module
  already re-exports from `@appstrate/afps-shared`; the single-function
  normalizer was a strictly weaker version of the split.
- `isApiUploadToolName` (`./integration`) — the twin `isApiCallToolName` is
  live; this one never had a caller.
- `IntegrationUploadProtocol` (`./integration`) — an alias for a bare `string`,
  referenced once. Use `string[]`.
- `RunConnectionMissingError` (`./module`) — an alias of `ValidationFieldError`
  used once, in its own file. Use `ValidationFieldError`.
- `WorkloadResources.pidsLimit` (`./platform-types`) — no producer ever set it,
  so the Docker backend's own 256 default was always the effective policy.

### Changed

- `RunOrchestrator.stopWorkload(handle, timeoutSeconds?)` →
  `stopWorkload(handle)`, and `stopByRunId(runId, timeoutSeconds?)` →
  `stopByRunId(runId)`. The parameter was `undefined` at every production entry
  point, so every backend fell back to its own 5-second SIGTERM grace — now
  stated once, as a single `SIGTERM_GRACE_SECONDS` the docker, process and
  firecracker backends all read. Out-of-tree implementers stay
  assignable: an implementation that still declares the optional parameter
  satisfies the narrowed signature.
- `ModelApiShape` (`./sidecar-types`) is now derived from a new exported
  runtime array, `MODEL_API_SHAPES`. It was a type-only union, which forced
  consumers needing a runtime list to hand-mirror it —
  `runtime-pi/env.ts` did, guarded by `satisfies readonly ModelApiShape[]`.
  That guard proves membership, never completeness, so adding a shape here and
  emitting it from the platform typechecked green everywhere and then threw
  `MODEL_API: unknown api` at every container boot.

### Fixed

- `getTraceContext` (`./logger`) kept, but its docstring no longer claims it is
  "useful when forging child spans for outbound HTTP calls" — nothing ever did
  that. It is the read counterpart of `runWithTraceContext` and the observation
  port the observability module's tests use.

### Release order

`@appstrate/afps-shared@0.4.0` MUST be published before this release: core's
`./mime` is now a verbatim re-export of the new `@appstrate/afps-shared/mime`
subpath, which does not exist in the published 0.3.1. The dependency range here
moved to `^0.4.0` accordingly.

## [6.2.0] — 2026-08-07

Additive release. Four export subpaths landed in `packages/core/src` after
`6.1.0` without a version bump — `./package-files`, `./mcp-server-meta`,
`./model-generation` and `./url`. The code is on `main`, but npm's `6.1.0`
tarball does not carry them, so none of the four can resolve for a consumer
that installs core from the registry, whatever range it declares. No export
was removed, so a **minor**.

### Added

- **`@appstrate/core/package-files`** — `PACKAGE_FILE_INLINE_MAX_BYTES`, the
  inclusive size ceiling above which the file explorer neither inlines a file
  server-side nor previews it client-side, and `PACKAGE_CONTENT_ENTRY`, the
  archive entry holding each package type's primary content: its `path`
  (`prompt.md`, `SKILL.md`, `INTEGRATION.md`, and `null` for `mcp-server`,
  whose content _is_ its manifest) together with whether that entry is
  `required`. `PACKAGE_CONTENT_FILE` is the name-only projection of the same
  table, derived rather than declared, so the two cannot drift; readers that
  need only the filename keep using it unchanged. These facts previously had
  independent declarations kept in manual lockstep, where a drift would either
  erase a real file or invent one the package does not ship. Free of value
  imports by design — the SPA bundles it.
- **`@appstrate/core/mcp-server-meta`** — `MCP_SERVER_APPSTRATE_META_KEY`,
  `MCP_SERVER_RUNTIME_CAPABILITIES`, `MCP_SERVER_RUNTIMES`,
  `isMcpServerRuntime()`, `getMcpServerRuntime()` and the `McpServerRuntime`
  type. All of them are re-exported from `@appstrate/core/mcp-server`, so
  backend callers are unaffected and each fact is still declared exactly once.
  The split exists for bundlers: `./mcp-server` pulls in `@afps-spec/schema`,
  which constructs an Ajv instance at module scope and ships no
  `sideEffects: false`, costing the SPA 65 kB gzipped for what is only a
  runtime label.
- **`@appstrate/core/model-generation`** — temperature and reasoning settings
  as a shared contract: `modelGenerationSettingsSchema`,
  `modelGenerationCapabilitiesSchema`, `resolveModelGenerationSettings()`,
  `reconcileModelGenerationSettings()`,
  `applyModelGenerationCapabilitiesOverride()`,
  `toNativeModelReasoningLevel()`, `anthropicReasoningBudgetTokens()`,
  `ModelGenerationError` and the `MODEL_REASONING_LEVELS` catalog. Capability
  support is tri-state (`supported | unsupported | unknown`) so a model whose
  support cannot be established is not reported as unsupported.
- **`@appstrate/core/url`** — `normalizeHttpUrl()`, which parses an absolute
  URL and returns its WHATWG-normalized href when the protocol is `http:` or
  `https:`, and `null` otherwise. It settles URL syntax and the protocol
  allowlist and nothing else: it is deliberately NOT an origin-trust or SSRF
  decision, and a caller with either requirement must still apply its own
  policy on top.
- `publish_document.presentation: "primary"` — lets an agent explicitly select
  the run's featured deliverable after writing its final bytes. The published
  document and `document.published` event carry the selected presentation. The
  public uploader keeps its existing positional signature with an optional
  third argument, so existing 6.x consumers remain source-compatible.
- `@appstrate/core/platform-types` — `InlineRunBody.connection_overrides`, the
  flat `{ "@scope/integration": "<connection_id>" }` map (resolver mechanism #2).
  `POST /api/runs/inline` and `/inline/validate` read it, so an inline caller can
  escape a `412 must_choose_connection` by re-posting its pick — until now that
  remedy existed only on the cataloged run route. Optional and NOT nullable:
  both routes reject an explicit `null` on the wire.

### Changed

- `@appstrate/core/run-and-wait-client` — inline `run_and_wait` accepts a
  partial canonical AFPS manifest. It derives `name` from `display_name` and
  fills omitted boilerplate, runtime tools, and an open output schema. The
  materialization is deliberately shallow: every supplied top-level field is
  preserved exactly, including nested deterministic schemas and
  `runtime_tools: []`; no runtime capability is injected into an explicit
  selection.

- `@appstrate/core/run-and-wait-client` — `launchRunAndWait` forwards the new
  `connection_overrides` argument on BOTH kinds (`agent` and `inline`), and
  refuses it pre-dispatch whenever it is present but is not a plain object
  (a JSON-encoded string, an array, a number, a boolean, `null`). A dropped map
  produces the identical `412` on retry with nothing saying the argument was
  ignored, so the refusal — with a message naming the mistake — is the only
  signal the caller can act on.

### Fixed

- `publish_document` now carries the complete conditional primary-selection rule in its shared
  tool descriptor, so named agents and inline runs receive identical guidance whenever the
  capability is available. `run_and_wait` no longer rewrites prompts with a second copy of that
  policy.

- `@appstrate/core/run-and-wait-client` — `fetchRunDocuments` now returns only
  the documents the run itself produced. `GET /api/documents?run_id=…` answers
  the run's whole document CONTAINER, inputs included, and a `document://`
  chained in from an earlier run keeps `purpose: 'agent_output'` — so the
  purpose filter alone let a previous run's output be reported (and rendered in
  the chat run card) as this run's deliverable. Rows are now kept only when
  their own `run_id` matches.

## [6.1.0] — 2026-07-29

Additive release. It exists because `packages/core/src` had drifted from the
published `6.0.0` by 191 lines while carrying the same version number — npm and
the in-tree source were no longer the same code under the same label, which is
invisible to anyone consuming core from the registry.

### Added

- **`findRetiredDependencyKeys()`**, plus the `RetiredDependencyKey` and
  `RetiredDependencyKeyUse` types (`@appstrate/core/dependencies`). Lists the
  AFPS 1.x `dependencies` keys that AFPS 2.0 retired, each paired with its
  replacement: `tools` → `mcp_servers`, `providers` → `integrations`. Pure and
  non-mutating — it reports what it found and decides nothing, so callers apply
  the direction-dependent policy themselves (reject on author input, warn and
  never rewrite on already-persisted manifests).
- **`totalTokens()`** (`@appstrate/core/token-usage`). Sums a `TokenUsage`
  across all four counters, cache creation and cache read included. Summing
  only `input_tokens + output_tokens` under-reports every cached turn.
- **`LlmUsageLedgerRow.pricingStatus`** (`@appstrate/core/module`), optional,
  `"priced" | "partial" | "unpriced" | null`. Lets a reader distinguish a row
  priced at zero from a row whose price could not be resolved — previously
  indistinguishable, both surfacing as `0`.

### Changed

- **`validateManifest()` under `retiredRuntimeTools: "reject"` now also rejects
  retired `dependencies` keys**, naming the replacement key in the error.
  Author input carrying `dependencies.tools` or `dependencies.providers` was
  silently accepted and then inert; it now fails at authoring time.

  Note the asymmetry, which is deliberate: this is a policy on author input,
  not a shape constraint. `dependencies` stays a loose object (AFPS §10
  mandates extensibility for objects it does not explicitly close), so
  **already-published manifests carrying a retired key keep validating and keep
  running**. Only the `"reject"` policy path is affected — a caller that
  previously passed such a manifest through `validateManifest` and got a pass
  will now get a failure.

## [6.0.0] — 2026-07-26

Major release grouping every contract change the repository accumulated after
`5.0.0` into ONE coordinated break, so consumers pay a single lockstep cycle:
the `report` runtime tool is retired in favour of published documents,
`checkUsageAllowed` gains a required argument, two module-contract signatures
that were optional-but-always-supplied become required, a model provider's
`featuredModels` / `modelDiscoveryCandidates` widen to `ModelIdSelection` and
break every READER of those fields, `ChatTurnFinishReason` gains a `"deadline"`
member that breaks exhaustive switches, `isFinalChatStep` loses its `maxSteps`
parameter, and a set of exports with no importer anywhere is deleted.

> **How this one shipped:** published 2026-07-27 through the
> `CONSUMER_DRIFT_POLICY=warn` bypass — variable set, tag pushed, variable
> deleted immediately. The `X.0.0` carve-out did not exist yet, and three
> consumers (`registry`, `portal`, `connect-helper`) were four majors behind on
> a list that still included them. The procedure lives in
> [`docs/deployment/RELEASING_CORE.md`](../../docs/deployment/RELEASING_CORE.md).

> **Deploy ordering — modules BEFORE the platform**, for the same reason as
> `5.0.0`: a module implementing `beforeUsage` / `checkUsageAllowed` must be on
> this contract before the platform starts passing the new `subscription` fact.

### Added

- **`CORE_VERSION`** (`@appstrate/core/module`) — the core version this build
  ships, as a string literal (`"6.0.0"`). A module author does not read it; the
  host platform does, to check it against the range each loaded module declares.
  It is hardcoded rather than imported from `package.json` because core is
  consumed over npm by repos where an ESM JSON import is a portability hazard,
  and `packages/core/test/core-version.test.ts` asserts it equals the published
  `version` so it cannot drift.

- **`@appstrate/core/oauth-bearer-swap`** — `ANTHROPIC_OAUTH_PLACEHOLDER_API_KEY`
  (`"sk-ant-oat01-placeholder"`). The placeholder `apiKey` handed to pi-ai for
  an Anthropic OAuth subscription binding on every path where the real token is
  swapped in later (the run path's sidecar `/llm` branch, the CLI's llm-proxy
  preset path). It lives beside the swap that consumes it so the producers and
  the consumer agree on one literal: pi-ai's `anthropic-messages` provider
  selects the OAuth request shape from `apiKey.includes("sk-ant-oat")` alone, so
  a placeholder missing that marker silently emits the api-key shape and
  upstream rejects it. Non-breaking; nothing existing changes meaning.

- `@appstrate/core/chat-turn-metadata` — the chat turn's TIME budget alongside its
  existing step budget: `CHAT_TURN_DEADLINE_MS`, `CHAT_TURN_SAFETY_MARGIN_MS`,
  `CHAT_MIN_RUN_BUDGET_MS`, `CHAT_LAUNCH_THRESHOLD_MS`, plus the pure
  `computeTurnRunBudget()`, `formatBudgetDuration()` and `formatTurnBudgetNote()`.
  Both chat engines derive a child call's wait from an absolute turn deadline
  instead of silently taking `RUN_AND_WAIT_MAX_MS` (30 min), which is three times
  longer than a turn.

- `@appstrate/core/bearer` — `parseBearer()`, the `Authorization` header parser
  the module-authoring contract now points `authStrategies()` at: RFC 9110 §11.4
  makes the auth-scheme a case-insensitive token separated from the credentials
  by `1*SP`, so a conformant `authorization: bearer ey…` must match, which
  `startsWith("Bearer ")` rejects. First release carrying the subpath — a module
  built against an earlier core must parse the header itself.

- `@appstrate/core/run-and-wait-client` — `RUN_RESULT_INLINE_MAX_BYTES` (32 KB) and
  `truncateRunAndWaitPayload()`: a run result over the cap is cut to a usable
  head that points back at the run, whose
  `runs.result` already holds the whole payload (`getRun` returns it) — no copy is
  made. `launchRunAndWait` forwards the new `context_documents` argument (inline
  runs only).

- `@appstrate/core/module` — `CatalogModelSelector`, `ModelIdSelection` and the
  `isCatalogModelSelector()` narrowing guard: a model provider can declare its
  model lists as `{ catalogFamilies, generations }` instead of enumerating ids.
  The platform resolves a selector against its vendored pricing catalog on every
  read, so a new vendor generation reaches the picker with the weekly catalog
  refresh and no module edit. Meant for providers that track the vendor's
  current generation and cannot probe (`claude-code`); an explicit array stays
  right when the served set is defined outside the catalog (`codex`).

### Changed

- `buildPublishDocumentDef()` — the `publish_document` tool description now leads with what
  only the tool can do (publish DURING the run, get the durable `document://` URI back) instead
  of steering agents away from it. The `outputs/` sweep is unconditional and shares the same
  uploader, so the previous "use this tool only to publish a deliverable that lives elsewhere in
  the workspace" named the one replaceable case and hid the reason to call it at all. Behaviour
  and schema are unchanged.

### Changed (BREAKING)

- **`PlatformServices.checkUsageAllowed` gains a required `subscription: boolean`.**
  The full argument shape is now
  `{ orgId, presetId, sessionId, subscription }`. It is the one fact the caller
  owns and the platform cannot derive: the turn runs on a provider subscription
  the organization authorized over OAuth (claude-code, codex), driven in-process
  rather than through the inference gateway. Such a turn is
  `credentialSource: "org"` whatever its preset resolves to, and it is now
  dispatched like any other — it still occupies the platform's own process.
  **Every implementer must widen its parameter type**; every caller must pass
  the field. This is what forces the major.

- **`validateManifest(raw, options?)` — unknown `runtime_tools` handling is now
  DIRECTIONAL, and the default still rejects.** For `type: "agent"`, ids absent
  from `SELECTABLE_RUNTIME_TOOLS` fail validation as before **unless** the
  caller passes `{ retiredRuntimeTools: "drop" }`, in which case they are
  filtered out of the parsed manifest and it stays valid.

  Both behaviours are needed, and which one is correct depends entirely on
  where the manifest came from. **Author input** (create, update, import, an
  inline manifest from an API client) must reject: `runtime_tools: ["lgo"]` is
  a typo, and silently dropping it ships an agent missing its tool with no
  signal to anyone. **Already-persisted manifests** (a stored draft, a
  published version snapshot) must drop: a removal is not retroactive, a
  published ZIP is immutable by construction, and a hard enum rejection on the
  run path would make every such agent permanently unrunnable — the runtime
  itself already ignores ids it cannot build (`buildRuntimeToolDefs`).

  On the `valid: true` branch the result now carries
  **`droppedRuntimeTools: string[]`** (always `[]` under the default policy) so
  the drop is observable instead of silent.

  Migration: a consumer that validates author input needs no change. A consumer
  that re-validates something it stored must pass
  `{ retiredRuntimeTools: "drop" }` or it will start rejecting its own
  historical rows. The returned manifest object is the same reference when
  nothing needed dropping.

- **`dropRetiredRuntimeTools(manifest)` is exported** from
  `@appstrate/core/validation`:
  `(manifest: Record<string, unknown>) => { manifest, dropped: string[] }`.
  The same filter `validateManifest`'s `"drop"` policy applies, usable without
  a full validation pass — deliberately structural, with **no Zod round-trip**,
  so key order, unknown fields and the absence of schema defaults survive
  byte-for-byte. That matters for the version-snapshot path, which serialises
  the result into an integrity-hashed artifact: a re-parse that reordered keys
  would silently defeat publish dedup. Non-agent manifests are returned
  untouched. When the filter empties the list, the `runtime_tools` **key is
  removed** rather than left as `[]`: AFPS makes the field optional with no
  default so both parse alike, but they are different bytes, and the agent
  editor's own writer (`setRuntimeTools`) already drops the field on an empty
  selection. Emitting `[]` would give one manifest two integrity hashes
  depending on which path last wrote it.

- **`ModuleInitContext.getOrgName` is required** (was `getOrgName?`). The
  platform has always supplied it (`buildModuleInitContext`), and the optional
  marker only forced every consumer through a `?.` / `!` it could never
  actually need. Modules can call it unconditionally; anything CONSTRUCTING a
  `ModuleInitContext` (module test fakes, essentially) must now provide it.

- **`ModuleHooks.beforeSignup` / `afterSignup` — the `ctx` argument is required**
  (was `ctx?`). Signatures are now
  `(email: string, ctx: BeforeSignupContext) => Promise<void>` and
  `(user: { id, email }, ctx: AfterSignupContext) => Promise<void>`. Both hooks
  have always been dispatched with a context (`ctx.headers` is `null`, not the
  context itself, when Better Auth creates a user outside an HTTP request), and
  the platform's own injection slots already typed it non-optional internally.
  An implementer written against the old signature keeps compiling
  (`ctx?: T` is assignable to `ctx: T`); what changes is that `ctx?.headers`
  and `ctx | undefined` narrowings are now dead code, and any direct
  `callAllHooks("beforeSignup", email)` call must pass the context.

- **`@appstrate/core/zip` — `parsePackageZip` takes an options object, and
  `ParsedPackageZip` gains a required `droppedRuntimeTools: string[]`.** The
  second parameter is now `number | ParsePackageZipOptions`: the bare-number
  form is the original published signature and still reads as `maxSize`, so
  existing calls keep working. The new object form adds `retiredRuntimeTools`,
  which is forwarded verbatim to `validateManifest` and **defaults to
  `"reject"`** — a ZIP is author input unless the caller knows otherwise.

  Pass `"drop"` only for an archive the platform already holds and cannot
  repair in place. In this repo exactly one call site qualifies: the bundle
  installer, which re-ingests what `GET /api/agents/:scope/:name/bundle`
  produced. Without it, an agent published while `report` was still selectable
  could not be re-imported — the artifact is immutable by construction, so the
  400 had no remedy. `POST /api/packages/import` deliberately stays on
  `"reject"`: it shares its parser with `/import-github`, which fetches
  hand-written source, and the policy cannot tell a retired id from a typo.

  What breaks is only the output type. Reading `ParsedPackageZip` is
  unaffected; **constructing one as a literal now needs the new field**
  (`droppedRuntimeTools: []` for a synthesised manifest). It is required rather
  than optional so readers never need a `?? []`.

- **`@appstrate/core/chat-turn-metadata` — `isFinalChatStep` loses its
  `maxSteps` parameter.** The signature is now `(stepNumber: number) => boolean`
  and the function reads `CHAT_MAX_STEPS` directly. The parameter defaulted to
  that same constant and no call site ever passed anything else, in this
  repository or outside it — an option with one possible value is not
  flexibility, it is a second place the step ceiling can be stated. Callers
  passing the constant explicitly drop the argument; callers already relying on
  the default are unaffected. Landed inside this major precisely because it is a
  source break on a symbol that shipped in `5.0.0` (see #1010).

- `ChatTurnFinishReason` gains `"deadline"` — a turn cut by the engine's
  wall-clock ceiling is no longer disguised as its last step's provider reason.
  Breaking for readers: widening the union stops any exhaustive `switch` over it
  from compiling until the new member is handled.

- `ModelProviderDefinition.featuredModels` widens from `readonly string[]` to
  `ModelIdSelection` (`readonly string[] | CatalogModelSelector`), and
  `modelDiscoveryCandidates` with it. **Asymmetric for consumers**: a module
  that only WRITES these fields — every module passing an array — compiles
  unchanged, since the array arm is unchanged. Code that READS
  `def.featuredModels` as a `string[]` (mapping, spreading, `.includes()`) stops
  compiling and must narrow with `isCatalogModelSelector()` first, or resolve
  the selection platform-side.

### Removed (BREAKING)

- **The `report` runtime tool is gone.** It was a deprecated compatibility
  shim whose replacement is a published document (`outputs/report.md`, or the
  `publish_document` tool). Concretely:
  - `EVENT_EMITTER_RUNTIME_TOOLS` no longer contains `"report"`, so
    `EventEmitterRuntimeTool` and the derived `SELECTABLE_RUNTIME_TOOLS` /
    `SelectableRuntimeTool` narrow accordingly.
  - `CANONICAL_RUNTIME_TOOL_EVENT_TYPES` no longer contains `"report.appended"`.
  - `agentManifestSchema`'s `runtime_tools` enum and the published
    `schema/agent.schema.json` enum no longer accept `"report"`.

  A stored manifest still naming `report` remains **runnable** — read paths
  validate with `{ retiredRuntimeTools: "drop" }` (above) and
  `buildRuntimeToolDefs` ignores the id. A manifest _submitted_ naming
  `report` is rejected, like any other unknown tool id. What breaks is code
  that references the literal:
  a consumer typing a variable as `EventEmitterRuntimeTool = "report"`, a
  handler switching exhaustively on `CANONICAL_RUNTIME_TOOL_EVENT_TYPES`, or a
  validator asserting the old enum contents.

- **`@appstrate/core/errors` — `AppError` and `createErrorStatusMap` removed.**
  No importer anywhere in the platform; the RFC 9457 `ApiError` family in
  `@appstrate/core/api-errors` is the error contract. `getErrorMessage` is
  unaffected and stays.

- **`@appstrate/core/api-errors` — `serviceUnavailable()` removed.** No caller
  ever emitted a 503 through it. `badGateway()` (502) is live and stays.

- **`@appstrate/core/platform-types` — the `Run` and `RunLog` interfaces
  removed.** Public DTO shapes with no importer: every consumer of this subpath
  imports orchestrator/workload/pub-sub types instead, and a module that reads
  run rows does so through `PlatformServices`. Nothing else in the file
  referenced them.

- **`@appstrate/core/naming` — `TOOL_NAME_INNER_PATTERN` removed.** It was a
  pure alias of `CREDENTIAL_KEY_RE`, kept for a consumer that no longer exists.
  Use `CREDENTIAL_KEY_RE` — same regex, same alphabet.

- **`@appstrate/core/chat-turn-metadata` — `CHAT_TOOL_STEP_BUDGET_DENIAL`
  removed.** Unused prompt string. Its three siblings (`CHAT_MAX_STEPS`,
  `CHAT_TOOL_STEP_BUDGET`, `CHAT_FINAL_STEP_SYSTEM_PROMPT`) are live and stay.

- **`@appstrate/core/validation` — `PACKAGE_TYPES` removed.** It was
  `packageTypeEnum.options` under another name. Use
  `packageTypeEnum.options` (the enum itself is live and re-exported from
  `@afps-spec/schema`).

- `appendFinalStepSystemPrompt()` — the final-step directive is now carried as a
  separate system block rather than concatenated, leaving this with no importer.

- **`@appstrate/core/semver` — `satisfiesRange()` removed.** No caller.
  `matchVersion`, `isValidRange`, `normalizeVersion`, `compareVersionsDesc`,
  `bumpVersion`, `bumpPatch` are unaffected.

- **`@appstrate/core/companion-files` (whole subpath) removed.** It was a
  100% re-export of `@appstrate/afps-shared/companion-files` with no importer.
  Import from `@appstrate/afps-shared/companion-files` directly — identical
  surface (`CompanionViolationReason`, `CompanionFileViolation`,
  `CompanionFileSource`, `companionFilesFromMap`, `companionFilesFromRecord`,
  `checkCompanionFiles`).

- **`@appstrate/core/credential-template` (whole subpath) removed.** Same
  profile — a pure re-export. Import from
  `@appstrate/afps-shared/credential-template` (`CREDENTIAL_REF`,
  `RenderCredentialTemplateOptions`, `renderCredentialTemplate`).

  `@appstrate/core/ssrf` is the third file of this shape and is deliberately
  **kept**: it has ~20 live importers on fail-closed SSRF paths, and churning
  them buys nothing.

## [5.0.0] — 2026-07-25

Major release: the durable **documents** surface (URIs, storage enumeration +
download presign, filename transport, RBAC resource, telemetry, the
`publish_document` runtime tool), a **module-contract cleanup** that removes two
extension points with zero implementers and makes hook dispatch modes type-safe,
and **quote-based admission** — `beforeUsage` now reports neutral execution facts
for EVERY run and EVERY chat turn instead of firing only for operations the
platform had pre-classified as metered.

> **Release ordering.** Everything published between `core@4.0.0` and this tag
> shipped in the platform without a version bump — the surface below therefore
> accumulated across several PRs. `cloud` read `PlatformServices.setDocumentStorageLimit`
> through a structural cast with a silent degradation path (log once, then
> no-op) because the dependency range never moved past `^4.0.0`, so per-plan
> storage entitlements never applied. Bump every consumer (see
> `scripts/check-consumer-versions.ts`) and drop that cast.

> **Deploy ordering — modules BEFORE the platform.** `beforeUsage` now fires for
> operations it never fired for before (see Changed). A module still running the
> old code will be asked to admit operations it has no policy for, and — because
> the platform no longer decides on its behalf that an operation consumes
> nothing — will admit or reject them by accident. Deploy every module that
> implements `beforeUsage` on this contract first, then the platform.

### Added

- **`@appstrate/core/document-uri`** (new subpath) — the shared vocabulary for
  the durable document store: `DOCUMENT_URI_PREFIX`, `UPLOAD_URI_PREFIX`,
  `DOCUMENT_ID_RE`, `UPLOAD_ID_RE`, `isDocumentUri()`, `isUploadUri()`,
  `isAttachmentUri()`, `parseDocumentUri()`, `documentUri()`,
  `extractDocumentIds()`, `extractDocumentIdsFromText()`.

- **`@appstrate/core/storage`** — object enumeration + browser download.
  `Storage.listObjects(bucket, prefix?)` yields `StorageObject`
  (`{ key, size?, lastModified? }`) lazily, paginating internally (S3
  ListObjectsV2 continuation tokens, filesystem recursive walk), for the
  orphan-reconciliation operator tool. `Storage.createDownloadUrl(bucket, path,
opts?)` returns a browser-usable GET URL (S3 presign with
  `response-content-disposition` / `response-content-type` overrides via
  `CreateDownloadUrlOptions`), or `null` when the backend cannot produce one.
  `CreateUploadUrlOptions` gains `sha256` — a client-declared lowercase-hex
  digest bound server-side (`x-amz-checksum-sha256` signed into the presigned
  PUT; encoded into the proxy sink's signed token so the streamed bytes are
  re-hashed). Both backends (`storage-s3`, `storage-fs`) implement all three.

- **`@appstrate/core/naming`** — filename transport, shared because BOTH ends of
  the run-to-platform document channel must apply the same rule (the API
  sanitizes `X-Document-Name` into `documents.name`, which is part of the
  `(run_id, sha256, name)` dedup identity, and the agent container has to
  PREDICT that stored name): `MAX_FILENAME_LEN`, `sanitizeFilename()`,
  `encodeFilenameHeader()`, `decodeFilenameHeader()`.

- **`@appstrate/core/api-errors`** — `storageLimitExceeded()`,
  `documentCountExceeded()`, `checksumMismatch()`, `uploadStagingLimitExceeded()`.

- **`@appstrate/core/permissions`** — new core resource `documents`
  (`"read" | "delete"`), added to `CoreResources` and `CORE_RESOURCE_NAMES`.
  `read` gates the family the way `runs:read` gates runs; the per-document
  container ACL stays the fine-grained layer.

- **`@appstrate/core/telemetry`** — `StorageDeletionStats`,
  `recordStorageDeletionSweep()`, `recordStorageDeletionResult()`,
  `recordDocumentCreated()`, `recordDocumentDeleted()`,
  `recordDocumentStorageLimitRejection()`, `recordDocumentPartialPublication()`.
  The rejection counter is named for the thing it counts — a write refused by
  the per-org **byte ceiling** (403 `storage_limit_exceeded`) — not for a
  commercial allowance: core is Apache-2.0 and carries no billing vocabulary on
  its exported surface. The provider-side counter it feeds is
  `appstrate.documents.storage_limit_rejections`.

- **`@appstrate/core/runtime-tool-defs`** — the `publish_document` runtime tool:
  `PublishedDocument`, `DocumentPublishedEvent`, `documentPublishedEvent()`,
  `DocumentUploader`, `buildPublishDocumentDef(uploader)`. Unlike the pure event
  emitters it performs an HTTP upload, so it is built with an injected uploader
  in the runtime entrypoint rather than by `buildRuntimeToolDefs`.

- **`@appstrate/core/run-and-wait-client`** — `RunAndWaitDocument`,
  `fetchRunDocuments()`, `runAndWaitStepsWithDocuments()`.

- **`@appstrate/core/chat-contract`** — `ChatAttachmentRequest` /
  `ResolvedChatAttachment`: the plain-field shapes the chat module hands across
  `ctx.services` so the platform materializes an `upload://` (or validates a
  `document://`) server-side.

- **`PlatformServices.resolveChatAttachment()`** — materialize/validate a chat
  composer attachment into a stable `document://` URI.
- **`PlatformServices.cleanupSessionDocuments(chatSessionId, tx?)`** —
  detach-or-delete a deleted session's documents inside the caller's own
  transaction, so the teardown and the `chat_sessions` delete commit atomically.
- **`PlatformServices.setDocumentStorageLimit(orgId, bytes)`** — set/clear an
  org's document-storage byte ceiling, enforced by the platform inside its own
  document-write transaction.

- **`@appstrate/core/module`** — `FirstMatchHooks` / `BroadcastHooks` (see
  Changed).

- **`BeforeUsageParams` carries the operation's execution facts.** Both members
  of the union gain `credentialSource` and `executionPlane`; the `run` member
  also gains `timeoutSeconds`. They are FACTS, not verdicts — the module turns
  them into a policy decision. The widening is BREAKING for anything that
  CONSTRUCTS these params (module test fakes, essentially): the new fields are
  required. A hook that only READS its params keeps compiling.
  - **`credentialSource`** — whose credential is spent on inference.
    `"system"` (a platform-supplied credential: a `SYSTEM_PROVIDER_KEYS` entry
    or a system model preset), `"org"` (the organization spends its OWN
    credential — a BYOK API key or a provider subscription it authorized over
    OAuth), or, on `run` only, `null` when a remote-origin run resolves its
    model later on its own host. `null` is not a coverage gap: if such a run
    routes inference through the platform's system model proxy, that seam
    dispatches its own `beforeUsage` with a `credentialSource` that IS known
    there. The name matches the `llm_usage.credential_source` ledger column a
    metering module reconciles against; the `runs.model_source` database column
    is the same concept under an older, persisted name — deliberately not
    renamed.
  - **`executionPlane`** — whose compute runs the work. `"platform"` (a
    sandboxed container or microVM the platform operates, or the platform's own
    chat process) or `"remote"` (the caller supplies the host). Always
    `"platform"` on `chat`, and present rather than omitted there so a module
    can read the field off either member without first narrowing on `context`.
    Reported as an axis independent of `credentialSource` on purpose: an
    organization can spend its own credential and still occupy platform
    compute, or supply its own host while spending a platform-supplied
    credential. A module that collapses the two into a single signal mis-admits
    one of those combinations.
  - **`timeoutSeconds`** (`run` only) — the run's EFFECTIVE timeout in seconds,
    i.e. the agent's declared timeout after the platform ceiling has been
    applied. It is the upper bound on how long the run may occupy platform
    compute, NOT a prediction of its actual duration. `null` means "contribute
    nothing for compute here", and is deliberate rather than unknown: the
    system-proxy seam admits the inference of an ALREADY-RUNNING run whose
    compute was accounted for when the run itself was admitted (platform
    plane), or is not platform-supplied at all (remote plane). A consumer must
    NOT read `null` as "unknown, assume the worst" — that would account for the
    same run's compute twice. A module that does not account for duration can
    ignore the field entirely.

### Changed (BREAKING)

- **`beforeUsage` is dispatched for EVERY run and EVERY chat turn.** It
  previously fired only for an operation the platform had already classified as
  metered — in practice, only when the resolved model came from a
  platform-supplied credential; an operation on the organization's own
  credential never reached the hook at all. That classification hard-coded "the
  organization brings its own credential ⇒ nothing is consumed", which stops
  holding the moment platform compute is accounted for: such a run still
  occupies a sandbox the platform operates. The platform now reports the facts
  and the module applies its own policy — **including the decision that an
  operation consumes nothing**, which is no longer made on the module's behalf.
  A module that accounts only for platform-supplied inference reaches the same
  outcome as before by returning `null` when `credentialSource !== "system"`;
  one that also accounts for platform compute reads `executionPlane` and
  `timeoutSeconds`, with no change to this type and no change to where the hook
  fires. An operation that consumes neither a platform-supplied credential nor
  platform compute — `credentialSource !== "system"` and
  `executionPlane !== "platform"` — is the case to short-circuit first. Because
  the set of dispatched operations GROWS, this is breaking behaviourally even
  for a module whose code still type-checks: deploy modules before the platform.

- **`PlatformServices.checkUsageAllowed`** — no pre-filter, and one new required
  argument. The platform still resolves system-provided vs. organization-owned
  server-side (that is what keeps the chat module dumb — it has no
  model-registry access), but it now REPORTS the resolution as
  `credentialSource` instead of using it to decide whether to dispatch. A turn
  on the organization's own credential is dispatched all the same, because a
  chat turn always executes in the platform's own process.
  - **`subscription: boolean`** (BREAKING for callers) — the caller reports
    whether the turn runs on an OAuth provider subscription the organization
    authorized (claude-code, codex), driven by the in-process engine rather than
    the inference gateway. Such a turn is `credentialSource: "org"` whatever its
    preset resolves to. Subscription turns are no longer exempt: they DO call
    this now, because the platform funds the compute of a turn running inside
    its own process, and a module gating on subscription status must be able to
    refuse one.

- **The proxy seam gates every call, BYOK included.** `/api/llm-proxy` no longer
  short-circuits admission for a platform-origin run that declared a system
  credential, nor for a call that resolved to an organization-owned preset. A
  preflight quote is issued ONCE per run launch while the number of proxy calls
  attachable to that run id is unbounded, run attribution binds an API-key
  principal only to org + application (so any key of the application can stamp a
  live run's id onto its own calls), and once platform compute is billed the
  organization's balance moves DURING the run. A module therefore sees one
  dispatch per proxy call, carrying the resolved preset's `credentialSource`
  (`"system"` or `"org"`), the referenced run's `executionPlane`, and
  `timeoutSeconds: null`. Unchanged: the `usage_context_required` 400 applies
  only to platform-supplied calls, and a contextless BYOK call still succeeds —
  it dispatches nothing, since `BeforeUsageParams` cannot be built without a run
  or chat context. That gap is deliberate; closing it needs a context-less usage
  surface, not a filter.

- **`ModuleHooks` is split by dispatch mode.** `ModuleHooks` is now
  `FirstMatchHooks & BroadcastHooks`. Modules are unaffected (the declaration
  site, `hooks`, is still `Partial<ModuleHooks>`) but the platform's dispatchers
  now accept only their own half. Previously the mode was a property of the CALL
  SITE alone: `beforeSignup` is broadcast to every module, yet nothing in the
  types stopped a future `callHook("beforeSignup", …)` from silently skipping
  every signup gate but the first, nor a `callAllHooks("beforeUsage", …)` from
  discarding every rejection.

- **`ModulePermissionContribution` is now typed against `ModuleResources`.**
  It distributes over the augmentation, so `resource` pins the legal `actions`
  instead of both being `string`. A module contributing permissions MUST ship
  its `declare module "@appstrate/core/permissions"` block — without it the type
  resolves to `never`. Previously a typo produced a permission that type-checked
  at the guard site but was never granted at boot: a permanent 403 with no
  failing check anywhere.

- **`LlmUsageLedgerRow.source`** is `"proxy" | "runner"` instead of `string` —
  the same column was two different types in the same file, so a cursor consumer
  lost exhaustiveness. Its documentation also now states that `"proxy"` covers
  the in-process chat engine, which never traverses the proxy (distinguish a
  chat turn by `contextType`, never by `source`).

- **`SubscriptionChatModel.apiShape` / `ChatUsageRecord.apiShape`** are
  `ModelApiShape` instead of `string`, and both `cost` fields are `ModelCost`
  instead of a re-inlined structural copy whose JSDoc already claimed to be that
  type.

- **`RUNTIME_TOOL_CATALOG` no longer lists `report`; `SELECTABLE_RUNTIME_TOOLS`
  gains `publish_document`.** `report` stays selectable at the manifest/runtime
  boundary but is hidden from the editor — new agents publish `report.md` as a
  document. `SELECTABLE_RUNTIME_TOOLS` is now composed from the new
  `EVENT_EMITTER_RUNTIME_TOOLS` (`EventEmitterRuntimeTool`), which is the subset
  `buildRuntimeToolDefs` can construct standalone. `schema/agent.schema.json`
  accepts `publish_document` in `runtime_tools`.

- **`BeforeUsageParams` (`context: "run"`) — `runningCount` semantics.** It is
  now the PROJECTED in-flight count INCLUDING the run being admitted, so a
  concurrency-aware gate no longer treats the first run as zero cost. Type
  unchanged; a module's arithmetic must be reviewed.

### Removed (BREAKING)

Both removals are extension points with **zero implementers** across oss +
`packages/module-*` + cloud. `scripts/verify-module-contract.ts` now audits hook
and event names individually (not just the `hooks`/`events` contract members),
so a re-added name with no owner fails the check instead of surviving a release.

- **`ModuleHooks.afterRun` removed.** The post-run metadata patch (`(params:
RunStatusChangeParams) => Promise<Record<string, unknown> | null>`, whose
  result was persisted to `runs.metadata`). Its last consumer moved to sweeping
  the `llm_usage` ledger by cursor. `RunStatusChangeParams` is unchanged and
  still carries the same terminal payload — a module that needs the terminal
  fact listens to `onRunStatusChange`, which now fires with exactly the params
  `afterRun` received. The one capability lost is writing to `runs.metadata`;
  nothing used it.

- **`ModuleEvents.onUsageRecorded` + `UsageRecordedParams` removed.** The
  per-row ledger broadcast was emitted on every `llm_usage` write and listened
  to by nobody, while documenting a subtle contract (a `source:"runner"` row is
  cumulative and re-fires under one stable id, so consumers had to
  replace-by-id and never sum). The ledger is a PULL surface:
  `PlatformServices.usage.list` / `usage.settledFrontier` sweep it by serial-`id`
  cursor, which is what a consumer that must not miss spend had to use anyway.

### Changed (documentation)

- **`PlatformServices.usage.list` — row invisibility is now documented.** The
  service hides the runner's cumulative mirror row of a proxy-metered run, so
  returned ids are not contiguous and a consumer must not re-apply the rule.
  Behaviour unchanged; see the member's JSDoc for the full cursor contract.

- **License neutrality in the published contract.** The Apache-2.0 module
  contract named the proprietary `cloud` module six times in JSDoc and used
  "Billing-neutral" / "plan/quota" / "over-quota" vocabulary. Identifiers were
  already neutral; the comments now are too.

## [4.0.0] — 2026-07-21

> **Release ordering.** This release bumps `@appstrate/afps-shared` to
> `^0.3.0` (new `api-tool-naming` / `mcp-naming` subpaths). Publish
> `afps-shared@0.3.0` to npm (tag `afps-shared@0.3.0`) **before** tagging the
> next `core@` release, or `npm install @appstrate/core` will fail to resolve
> the range for registry/cloud/portal.

Collapses the multi-engine execution model onto the single Pi engine
(`@mariozechner/pi-coding-agent`). API-key and OAuth subscription runs (Claude
Pro/Max, ChatGPT Codex) all execute on Pi, whose SDK (`@mariozechner/pi-ai`)
emits each provider's subscription request fingerprint natively — the platform
forges nothing. Removes the provider→execution-engine binding contract in favour
of a provider-neutral bearer-swap.

### Added

- **`ModuleInitContext.getOrgName?`** — optional query helper resolving an
  organization's display name (`(orgId) => Promise<string | null>`, null when
  the org no longer exists). Lets modules label org-scoped outbound messages
  (e.g. transactional emails) with the organization concerned. Optional so
  modules degrade gracefully on older platforms that don't inject it.

- **`api_upload` is a first-class catalog member (#881)** —
  `resolveIntegrationToolCatalog` now appends the `api_upload` companion after
  each `api_call` whose auth declares `_meta["dev.appstrate/api"].auths.<key>
.upload_protocols`, matching the tool the sidecar already advertises at
  runtime. New exports: `API_UPLOAD_TOOL_NAME`, `apiUploadToolNameFor()`,
  `isApiUploadToolName()`. `ApiCallConfig` gains
  an optional `uploadToolName`, present iff `uploadProtocols` is non-empty.
  Previously the catalog listed only `api_call`, so
  `validateAgentIntegrationScopes` rejected an agent that selected `api_upload`
  with `unknown_tool` even though the runtime served it.

- **`@appstrate/core/oauth-bearer-swap`** — `applyOauthBearerSwap(headers,
accessToken)`, the sidecar `/llm` oauth branch's only header policy. Forces the
  real subscription bearer onto `authorization`, drops any `x-api-key`, and
  forwards every other header verbatim. Provider-neutral — it touches no
  provider-specific header, so the Pi SDK's own request fingerprint (user-agent,
  `anthropic-beta`, `chatgpt-account-id`, …) rides through unchanged. Pure (no
  credential lookup, no I/O); the caller owns SSRF + credential resolution.

- **Unified LLM usage metering contract.**
  - **`ModuleHooks.beforeUsage`** — one admission gate over metered LLM usage,
    replacing `beforeRun` (see Removed). `BeforeUsageParams` is a discriminated
    union: `{ context: "run"; packageId; runningCount }` and
    `{ context: "chat"; sessionId }` (both carry `orgId`). Same return contract
    as the old gate: `UsageRejection { code, message, status? }` to block, or
    null to allow. `RunRejection` is renamed to `UsageRejection`. _(Params
    widened in 5.0.0 with `credentialSource` / `executionPlane` /
    `timeoutSeconds`.)_
  - **`ModuleEvents.onUsageRecorded`** (`UsageRecordedParams`) — broadcast after
    each `llm_usage` ledger row is appended, carrying per-row attribution
    (source, principal, context, credential source, token counts, `costUsd`).
    Advisory; consumers that must not miss a row read the ledger by `id` cursor.
  - **`PlatformServices.usage`** — `list({ afterId?, limit?, credentialSource? })`
    and `settledFrontier()`: a serial-`id` cursor sweep of the append-only
    `llm_usage` ledger (returns `LlmUsageLedgerRow`, including the `settled` flag
    that marks when a runner row's growing cost is final). `settledFrontier()` is
    the safe cursor-init point at cutover — the highest id below which every row
    is settled (not a plain `MAX(id)`, which would strand an in-flight runner
    row's low, still-unsettled serial id below the watermark and drop its usage
    when it later settles). Replaces the runId-keyed `runs.listLlmUsage` (see
    Removed). Never projects `real_model` / `api`.
  - **`PlatformServices.checkUsageAllowed`** — chat-surface entry into
    `beforeUsage`; the platform decides system-provided vs. org-owned and only
    dispatches the hook for a system-provided model. _(Superseded in 5.0.0: the
    hook is dispatched for every turn and the resolution is reported as the
    `credentialSource` fact — this describes 4.0.0 behaviour, not current
    behaviour.)_
  - **`ChatUsageRecord.cost`** — the model's catalog per-token rates; the
    platform seam computes the equivalent USD via the shared `computeTokenCost`
    formula so the chat / proxy / runner producers can't drift.

### Fixed

- **`isValidToolName` accepts a digit-leading namespace.** The namespace token
  of a `{namespace}__{tool}` MCP name derives from a package id, and both
  `SLUG_PATTERN` and the AFPS name pattern allow a digit-leading scope
  (`@1password/connect`). The old pattern rejected such names, which made the
  sidecar's trusted registration path fail the whole integration — aborting
  the run — for any integration published under a digit-leading scope. The
  tool token keeps the stricter letter-leading alphabet.

### Removed (BREAKING)

- **`@appstrate/core/subscription-engines` removed.** The provider→execution-engine
  binding registry (the `"claude"|"codex"` engine vocabulary, the binding shape,
  and the read/write accessors, added in 3.0.0) is gone. There is a single Pi
  execution engine; runs are no longer routed by a per-provider engine binding.
- **`@appstrate/core/claude-oauth-gateway` removed.** The anthropic-specific OAuth
  gateway header helper (`applyClaudeOauthGatewayHeaders`, which forced the
  bearer and ensured `anthropic-beta: oauth-2025-04-20`) is superseded by the
  provider-neutral `@appstrate/core/oauth-bearer-swap`.
- **`ModelProviderHooks.beforeLlmProxyRequest` removed** (with the
  `ModelProviderProxyContext` / `ModelProviderProxyPatch` types from
  `@appstrate/core/module`). The per-request header-patch hook had no platform
  caller once the forging wire-format path was deleted — the sidecar's only
  oauth header policy is the provider-neutral bearer-swap, and any
  provider-specific routing header (e.g. `chatgpt-account-id`) is emitted by
  Pi's SDK from the token itself.
- **`LlmProxyOauthConfig.modelSwap` removed** (`@appstrate/core/sidecar-types`).
  The oauth sidecar mode is a pure bearer-swap and never rewrites the
  request/response body; model aliases are rejected for oauth-subscription
  providers instead. `checkAliasInvariants` (`@appstrate/core/model-swap`) now
  requires an `authMode` input and returns the new `"oauth_provider"`
  violation for an alias backed by an oauth credential. `modelSwap` remains on
  `LlmProxyApiKeyConfig` (api_key aliases are unchanged).
- **`@appstrate/core/subprocess-env` removed.** The vendor-binary spawn helpers
  (`buildIsolatedSubprocessEnv`, `makeScopeResolver`, `BinaryResolver`) existed
  solely for the deleted Claude Agent SDK runner (`@appstrate/runner-claude` /
  `claude-binary.ts`); nothing spawns a vendor CLI on the single Pi engine and
  the subpath had zero importers left.

- **`ModuleHooks.beforeRun` removed** (with `BeforeRunParams` and `RunRejection`
  from `@appstrate/core/module`). Replaced by the unified `beforeUsage` hook
  (see Added) — no back-compat alias. A module gating runs moves its handler to
  `beforeUsage` and switches on `params.context === "run"`; the rejection type
  is now `UsageRejection`.
- **`PlatformServices.runs.listLlmUsage` removed** (the `runs` group is gone).
  The runId-keyed per-run ledger read is replaced by the generic serial-`id`
  cursor `PlatformServices.usage.list` (see Added), which spans run and chat
  attribution and exposes the `settled` flag a cursor consumer needs.

  These are removed public API → requires a major version bump on next
  publish. Consumers on the `claude`/`codex` engine vocabulary should drop it;
  the run path is provider-neutral.

## [3.0.0] — 2026-07-08

Major release: removes forging OAuth subscription wire-format, the deprecated
`ContainerOrchestrator` alias, and the dead `RealtimeEvent` envelope (all
BREAKING). Adds the orchestrator/subscription-engine module extension points,
proxy-upload storage mode, and the shared model-alias swap. `ssrf` DNS layer
now lives in `@appstrate/afps-shared` ^0.2.0.

### Added

- **`@appstrate/core/storage-s3`** — proxy-upload mode (issue #829).
  `S3StorageConfig` gains optional `uploadBaseUrl` + `uploadSecret`: when set
  and no `publicEndpoint` is configured, `createUploadUrl()` returns an
  HMAC-signed app-domain URL (`PUT /api/uploads/_content`) instead of a
  presigned direct-to-bucket URL, so the blob store (e.g. a compose-internal
  MinIO) never needs to be publicly reachable. Setting `publicEndpoint`
  opts back into direct presign. Existing configs are unaffected.
- **`@appstrate/core/storage-fs`** — exports `createProxyUploadDescriptor` +
  `ProxyUploadUrlConfig`, the shared app-domain signed-URL builder now used
  by both the filesystem backend and the S3 backend's proxy mode.

### Fixed

- **`@appstrate/core/storage-s3`** — `uploadStream()` now explicitly aborts
  the S3 multipart upload when it fails AFTER the parts were uploaded.
  `@aws-sdk/lib-storage` cleans up after part-upload failures but not when
  the final `CompleteMultipartUpload` fails — which is exactly the
  `If-None-Match` 412 path taken by a concurrent or replayed
  `exclusive: true` PUT (> 5 MiB). Without the abort, every such failure
  stranded an incomplete multipart upload: MinIO expires those after ~24 h,
  but AWS S3 / R2 retain (and bill) the parts indefinitely unless the bucket
  has an `AbortIncompleteMultipartUpload` lifecycle rule.
- **`@appstrate/core/run-and-wait-client`** — `kind:"inline"` now rejects a
  missing top-level `prompt` before dispatching, with an actionable message.
  When the prompt is found nested inside `manifest` (the common LLM mistake —
  AFPS agents ship a `prompt.md`, so models naturally put it there), the error
  says to move it to the top level instead of forwarding a promptless body to
  `POST /api/runs/inline` and surfacing the route's bare
  `prompt: must be a string`.

### Added

- **`@appstrate/core/module`** — new optional extension point
  `AppstrateModule.orchestrators?(): Record<string, OrchestratorRegistration>`.
  Modules can contribute execution backends (run orchestrators) keyed by
  `RUN_ADAPTER` value; a duplicate id across modules/core is a fatal boot
  error. The registration type (`isolatesWorkloads`, `supportsSidecarOnly`,
  `create`) lives in `@appstrate/core/platform-types` next to
  `RunOrchestrator`.
- **`@appstrate/core/subscription-engines`** — the provider→execution-engine
  binding registry contract: the `"claude"|"codex"` engine vocabulary, the
  binding shape (credential-delivery mode, egress allowlist, native-output
  capability, chat handler), and the read/write accessors. Ships zero bindings —
  the `claude` / `codex` bindings are contributed at boot by their opt-in
  provider modules.
- **`@appstrate/core/subprocess-env`** — `buildIsolatedSubprocessEnv()`, a
  curated, no-secret-leak environment for spawned subprocesses.
- **`@appstrate/core/runtime-event-drain`** — runtime-tool event drain helpers
  that relay sidecar runtime-tool events into the run-event pipeline.
- **`@appstrate/core/sidecar-types`** — `LlmProxyOauthConfig`
  (`authMode: "oauth"`) is now the single, **non-forging** OAuth `/llm` mode: the
  sidecar swaps the bearer + ensures the OAuth beta only, leaving the driver's own
  fingerprint untouched (the official Claude Agent SDK binary signs its own). The
  `LlmProxyConfig` union is `LlmProxyApiKeyConfig | LlmProxyOauthConfig`.

### Removed — OAuth subscription fingerprint forging (BREAKING)

- **`OAuthWireFormat` interface + `OAuthAdaptiveRetryPolicy` removed** from
  `@appstrate/core/sidecar-types`, and **`ModelProviderDefinition.oauthWireFormat`
  removed** from `@appstrate/core/module`. Provider modules no longer declare
  identity headers / system-prepend / body coercions / adaptive retries.
- The previous (forging) `LlmProxyOauthConfig` and the transitional
  `LlmProxyOauthPassthroughConfig` are gone — folded into the single non-forging
  `LlmProxyOauthConfig` above.

- **`@appstrate/core/model-swap`** — the model-alias swap (LLM-gateway alias
  pattern, appstrate#727). Exports `swapRequestModel`, `swapResponseModelJson`,
  `createSseModelSwapStream`, `scrubModelText`, `isAliasableApiShape`, and
  `ALIASABLE_API_SHAPES`. Single source of truth shared by both inference data
  paths — the in-container sidecar proxy and the platform LLM gateway — so a
  public alias id is rewritten to/from its real backing id at exactly one
  implementation. The `ModelSwap` interface remains in
  `@appstrate/core/sidecar-types`.

### Removed

- **BREAKING: `ContainerOrchestrator` removed from `@appstrate/core/platform-types`.**
  Deprecated alias of `RunOrchestrator` (the pre-rename name, kept "for npm
  consumers") with zero remaining consumers — import `RunOrchestrator` instead.
- **BREAKING: `RealtimeEvent` removed from `@appstrate/core/platform-types`.**
  The loose `{ event: string; data: Record<string, unknown> }` envelope was
  dead — the platform's SSE pipeline uses the typed discriminated union in
  `@appstrate/shared-types` (`realtime-events`). External consumers that
  imported it should define their own equivalent or adopt the typed union.
  Requires a major version bump on next publish.

### Changed

- **`dist-tags` `isProtectedTag` now also protects `draft` and `published`**
  (appstrate#670) — previously only `latest`. These are reserved
  `version_ref` selector keywords; allowing same-named dist-tags would let a
  tag shadow the selector. Consumers that create/delete dist-tags must treat
  all three names as reserved.
- **`ssrf` DNS layer moved to `@appstrate/afps-shared/ssrf-dns`** —
  `@appstrate/core/ssrf` re-exports `resolveAndCheckHost`/`HostResolver`/
  `ResolvedHostCheck` verbatim (import paths unchanged); the implementation
  now lives in the leaf package so `@appstrate/afps-runtime` (standalone
  `afps` CLI) shares the exact same rebind protection. Requires
  `@appstrate/afps-shared` ^0.2.0. The `defaultHostResolver` export was
  dropped from `@appstrate/core/ssrf` (never consumed; inject via the
  `deps.resolve` parameter instead).

### Fixed

- **`storage-s3` presigned upload URLs no longer bind a placeholder CRC32
  checksum** (appstrate#630). AWS SDK ≥3.729 defaults
  `requestChecksumCalculation` to `WHEN_SUPPORTED`, signing
  `x-amz-checksum-crc32=AAAAAA==` (CRC32 of the empty presign body) into
  `createUploadUrl`'s query string — S3 then rejected every plain PUT unless
  the client sent the real base64 CRC32 as a header. The presign client now
  uses `WHEN_REQUIRED`, so the returned descriptor's `headers` are the
  complete client contract. Server-side uploads keep the SDK's default
  checksum behaviour.

## [2.26.0] — 2026-06-07

Canonical packageId path encoding. Additive — no removals, no breaking changes.

### Added

- **`encodePackageIdPath(packageId)`** (`@appstrate/core/naming`) — encodes an
  `"@scope/name"` packageId into a URL path segment, keeping the `@`/`/`
  separators literal so it matches both route shapes (`/:scope{@…}/:name` and
  `/:packageId{@…/…}`). Replaces hand-rolled `encodeURIComponent(packageId)`,
  which percent-encodes `@`→`%40` and `/`→`%2F` and 404s every scoped route.
  The one contract all consumers (frontend, SDK, github-action, MCP) should
  import. Throws on invalid packageId.

## [2.25.0] — 2026-06-07

Storage streaming + integration spawn/egress contract additions. All additive — no removals, no breaking changes.

### Added

- **`Storage.uploadStream(bucket, path, stream, opts?)`** — pipe binary data to a
  backend without buffering the whole payload in memory (S3 multipart via
  `@aws-sdk/lib-storage`; filesystem pipes the web stream straight to disk).
  `opts.exclusive` is unsupported on this path and throws. Implemented in both
  `storage-s3` and `storage-fs` backends.
- **`IntegrationSpawnSpec.mcpServer.version`** — the concrete published version
  the run resolved at kickoff, forwarded to the mcp-server-bundle byte route so
  runnable bytes match the manifest version (eliminates manifest/bytes skew,
  issue #588). Omitted for system mcp-servers and remote/serverless integrations.
- **`IntegrationSpawnSpec.needsEgress`** — explicit egress signal for a
  local-source runner that needs a controlled outbound route but no header
  injection (e.g. a `delivery.env` integration that authenticates itself); the
  sidecar mounts a plain CONNECT egress listener (issue #543).

### Changed

- **`connectableAuthKeysForAgent`** — an integration exposing `api_call` is now
  its own selection signal: it returns the declared auth keys even when the agent
  picked zero tools and zero scopes, since `api_call` is consumed with an explicit
  `auth_key` pin and still needs a connection. Returns `[]` only when there are no
  tools, no scopes, AND no `api_call` configs.

## [2.24.0] — 2026-06-05

Module-contract cleanup + table-centralization (PR #586, supersedes #577/#583).

> **BREAKING (type surface).** Members were removed from the published
> `@appstrate/core/module` and `@appstrate/core/platform-types` subpaths. No
> in-tree or first-party consumer references the removed members (the only
> `PlatformServices` consumer, `@appstrate/cloud`, reads solely
> `runs.listLlmUsage`, which is retained), so the practical blast radius is
> zero — hence a minor bump rather than a major. An external module that
> implemented any removed member under `satisfies`/excess-property checks would
> need to drop it.

### Removed

- **`AppstrateModule` contract** — dead members with no real consumer:
  `appScopedPaths`, `api` (+ `OidcModuleApi`), `oidcScopes`, `drizzleSchemas`.
- **`ModuleInitContext`** — `applyMigrations`, `databaseUrl`, `isEmbeddedDb`
  (modules own no tables; a separate-tenant module runs its own DB/migrations).
- **`PlatformServices`** trimmed to `{ logger, runs: { listLlmUsage } }` —
  removed the speculative chat-era surface (`orchestrator`, `pubsub`, `env`,
  `models`, `packages`, `applications`, `inline`, `realtime`, `modules`, and
  `runs` CRUD/`abort`), plus the now-orphaned `RunUpdate` / `RunLogLevel` types.
- **`@appstrate/core/platform-types`** — types that only shaped the removed
  `PlatformServices` members: `PlatformPackage`, `PlatformPackageDependency`,
  `PlatformModel`, `PlatformApplication`, `RealtimeSubscriber`,
  `RealtimeSubscriberFilter`, `InlinePreflightInput`, `InlinePreflightResult`,
  `InlinePreflightMode`.

### Added

- **`PlatformServices.runs.listLlmUsage`** — billing-free read into the platform
  `llm_usage` ledger (`{ id, costUsd, source }[]`), letting a metering module
  reconcile per-call usage without a cross-module SQL join.

## [2.20.0] — 2026-05-16

### Added

- `@appstrate/core/sidecar-types` — `TokenBudget` gains
  `contextWindowTokens` + `reserveTokens` fields, enabling a pre-flight
  context-window guard for parallel tool-call outputs. A
  `provider_call` output that would push `consumed + estimated` past
  `contextWindow − reserve` now spills with reason
  `exceeds_context_window`, even when it fits under the per-call inline
  cap and the run-budget ceiling. Fixes a class of parallel-fan-out
  failures where a batch of individually-safe outputs blew past the
  model's context window before turn-boundary auto-compaction could
  fire (e.g. Claude Haiku 4.5 + Gmail parallel fetch).

- `@appstrate/core/sidecar-types` — `RuntimeReady` event surface
  formalised for the platform's `runtime-ready` event-pipeline
  contract, alongside the parallel agent/sidecar boot reorganisation
  in `runtime-pi`. No new top-level export — the contract lives on the
  existing `sidecar-types` surface that runtime-pi consumes.

### Changed

- `@appstrate/core/module` + `@appstrate/core/platform-types` — minor
  shape refinements around the `pricing catalog` + `providerId`
  hardening landed in #439 (Portkey migration epic, net −1860 LoC).
  Module init context types align with the new pricing-catalog read
  path. No public API renames; existing module authors are unaffected
  unless they used the previously-internal `apiShape`/`baseUrl` model
  fields, which were dropped in the same PR (see migration `0022`).

## [2.18.0] — 2026-04-27

### Changed

- `@appstrate/core/env::createEnvGetter` now coalesces empty-string env
  values to `undefined` before Zod validation runs. Aligns the helper
  with Docker Compose's `${VAR:-}` pattern (an unset host variable is
  forwarded to the container as a literal `VAR=`, not as a missing
  key) so Zod's `.default(...)` fires uniformly across every refined
  field. Previously, `MY_VAR=` would fail boot for any field with a
  refine guard or enum, with a cryptic `must be …` error.

  Subtle observable change for `.optional()` fields: `MY_VAR=` now
  parses to `undefined` instead of `""`. Safe for env vars in
  practice (the host shell never assigns a meaningful empty string),
  but downstream code that distinguished `""` from `undefined` would
  need to be updated.

## [2.12.0] — 2026-04-19

### Added

- `@appstrate/core/api-errors` — HTTP error layer (`ApiError`, factory
  helpers `invalidRequest` / `unauthorized` / `forbidden` / `notFound` /
  `conflict` / `gone` / `internalError` / `systemEntityForbidden`,
  `parseBody`, `asRecord`). Lets external modules loaded via `MODULES=`
  build RFC 9457 `problem+json` responses without reaching into
  `apps/api/src/*`.
- `@appstrate/core/platform-types` — structural contracts for platform
  capabilities (`ContainerOrchestrator`, `PubSub`, workload types).
- `ModuleInitContext.services` — typed `PlatformServices` surface
  (orchestrator, pubsub, models, packages, runs, realtime, cross-module
  events, logger) wired by the platform at module init. External modules
  now depend only on `@appstrate/core` at compile time and receive every
  runtime capability through the init context.

### Changed

- Internal: `safe-json` helper exported for module use.

## [2.11.1] — 2026-04-18

### Changed

- `validateManifest(raw)` — when the input has no `type` field, validation
  now falls through to the base `manifestSchema` and returns every
  missing/invalid field Zod reports, instead of short-circuiting on a
  single `"type: Required field is missing"` string. Consumers that
  aggregate `result.errors` (e.g. joining with `"; "`) are unaffected.
  Consumers that asserted on the exact single-string output must update
  their expectations.

## [2.10.8] — 2026-04-15

### Added

- `form` export — AFPS `SchemaWrapper` to RJSF mapper (`mapAfpsToRjsf`), file-field detection helpers (`isFileField`, `isMultipleFileField`), `asJSONSchemaObject` cast helper. Used by the new `@appstrate/ui/schema-form` package.
- `storage-s3`: support `S3_PUBLIC_ENDPOINT` for presigned URLs served behind a public domain distinct from the internal S3 endpoint.

### Changed

- Internal cleanup of `validation.ts` / `storage.ts` test surface.

## [2.10.7] — 2026-04-11

### Changed

- Bump `@afps-spec/schema` to `^1.3.1` — adds `tokenAuthMethod` and `tokenContentType` fields to the provider OAuth2 config schema.
- Refresh `schema/provider.schema.json` with the new OAuth2 token handling fields.

## [2.10.6] — 2026-04-11

### Added

- `module` export — `AppstrateModule` contract, `ModuleManifest`, `ModuleInitContext`, hook & event type maps. Enables external modules to implement the Appstrate module system without depending on the API package.

### Changed

- Updated `Run` schema with enrichment fields (`dashboardUserName`, `endUserName`, `apiKeyName`, `scheduleName`).

## [2.10.3] — 2026-04-02

### Changed

- **BREAKING**: Rename `flow` to `agent` across all exports:
  - `packageTypeEnum`: `"flow"` value replaced by `"agent"`
  - `PACKAGE_TYPES`: `["flow", ...]` becomes `["agent", ...]`
  - `AFPS_SCHEMA_URLS`: `flow` key replaced by `agent`
  - `flowManifestSchema` renamed to `agentManifestSchema`
  - `FlowManifest` type renamed to `AgentManifest`
- Updated `system-packages`, `zip`, `form`, `schemas` modules for flow-to-agent rename

## [2.9.8] — 2026-03-21

### Added

- `form` export — JSON Schema form utilities (field extraction, UI hints, file field detection)
- `schemas` export — Generated JSON Schema files from Zod definitions

### Changed

- Updated all dependencies to latest compatible versions
- OSS readiness — Apache-2.0 license, SPDX headers, GitHub templates, CI hardening

## [2.9.7] — 2026-03-18

### Changed

- Remove legacy fallbacks, naive checks, and extract helpers into focused modules

## [2.9.6] — 2026-03-15

### Added

- `ssrf` export — SSRF protection utilities (isBlockedHost, isBlockedUrl)
- Strip wrapper folder in `parsePackageZip` for ZIPs created by macOS Finder

### Changed

- Remove unused exports and defensive fallbacks
- Remove `connectionMode` from agent schema
- Remove `x-outputRetries` from agent manifest schema

## [2.8.4] — 2026-02-20

### Changed

- Remove dead exports from semver and version-policy modules
- Remove unused `resolveLatestVersion`, rate-limit module, and AFPS re-exports
- Remove unused `SLUG_REGEX` re-export from validation module

## [2.7.1] — 2026-02-05

### Added

- Migrate package format from `.zip` to `.afps` with `$schema` in manifests
- Flatten execution config to top-level `timeout` + `outputRetries`

### Changed

- Extend `@afps-spec/schema` instead of duplicating Zod definitions
- Generate schemas from AFPS spec URLs instead of Zod

### Fixed

- Rename `outputRetries` to `x-outputRetries` per AFPS §10.1
- Remove arbitrary max(5) cap on `outputRetries`

## [2.7.0] — 2026-02-01

### Changed

- **Breaking**: Merge `requires` → `dependencies`, consolidate modules
- **Breaking**: Rename `extension` package type to `tool` (AFPS v1.0 alignment)

## [2.0.0] — Initial consolidated release

### Added

- Merged `@appstrate/validation` and `@appstrate/packages` into `@appstrate/core`
- 15 exports: logger, env, storage, storage-s3, errors, validation, zip, naming, dependencies, integrity, semver, dist-tags, version-policy, ssrf, system-packages

### Migration

Imports move from the two predecessor packages onto `@appstrate/core` subpaths:
`@appstrate/validation` → `@appstrate/core/validation`, and `@appstrate/packages`
→ the matching subpath (`naming`, `dependencies`, `integrity`, `semver`,
`dist-tags`, `version-policy`, `system-packages`). There is no barrel export.
