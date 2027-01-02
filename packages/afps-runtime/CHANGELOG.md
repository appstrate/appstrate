# Changelog

All notable changes to `@appstrate/afps-runtime` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- `renderPlatformPrompt` takes `message`, the text of the run's message, and `reportedHistory`, what the application that launched the run says was said before: each has its section of the task (`## Message`, `## Reported History`), quoted word for word between tags its texts cannot hold. An upload takes `origin`, which its line in `## Files` says. A run that answers a question by a message no longer lists the declared fields (#2964).
- The bundle subpath exports `renderAppstrateManual`, the section `renderPlatformPrompt` writes for `appstrateManual`, and its type `AppstrateManual` (#2884).
- **BREAKING** — a `delivery.http` credential is a header or a query parameter (#2867), so the resolvers subpath names a placement and a name. `HttpDeliveryPlan` is `{ in, name, prefix, value, allowServerOverride }` (was `headerName`, `headerPrefix`). `HttpDeliveryInjectionDecision` is `none`, `{ kind: "caller_override", in, name }` or `{ kind: "inject", in, name, value }` (was `headerName`, and `header: { name, value }`). `HttpDeliveryConfig` follows `@appstrate/afps-shared` (`name` and `prefix`, were `headerName` and `headerPrefix`). `planHttpDeliveryInjection(plan, { url, headerNames })` takes the request instead of the caller's header names, and a `null` plan. For `runApiCall`, `ApiCallCredentialSet.delivery` is required (the plan the proxy injects, or `null`), and `runApiCall` decides and writes the credential itself, in a header or in the query: the `injectsCredential` option and `ApiCallAttempt` are gone, `attempt(request)` returns the `RequestInit` without the credential, and `ApiCallExchange.injection` (was `attempt.injection`, a kind) is the decision.
- `fetchApiCall` takes `queryCredential`, a credential to send as a query parameter: never part of `url`, scrubbed from a transport error, its `name=value` pair masked in every response header. The resolvers subpath exports `scrubbedResponse`, which does that to a response (#2867).
- `fetchApiCall` scrubs the error of a response body that fails while it is read, as it does a transport error, on any call that substitutes a credential: Bun puts the request URL on it. An answer to such a call, or to one with a `queryCredential`, whose status is outside 200-599 has status 502 (`relayableStatus`), its headers and body kept (#2867).
- `fetchApiCall` resolves with `receivedStatus`, the status the upstream sent, beside a `response` whose status may be the 502 above; `ApiCallExchange` carries it, and `LocalIntegrationResolver` gives it as the call's status.
- `LocalIntegrationResolver` sends a credential declared `in: "query"` as a query parameter (#2867). `authorized_uris` are matched before it is written, and a response header that repeats the `name=value` pair reads `name=REDACTED`; one that holds the bare value is not masked. A bundle whose manifest declares a `delivery.http.in` that `@appstrate/core/integration` refuses for its auth type (`query` on `oauth2` or `basic`, `cookie`) fails to resolve, naming the integration, unless the credentials file gives an `injection`. The local credentials file is unchanged: its `injection` is a header.
- The `api_call` argument descriptions say that a `{{field}}` goes anywhere in the target, in a header, or in the body with `substituteBody` (#2867).
- `TerminalRunResult.status` takes `input_required`: the run ended on a question to the person, and owes no `output`. The platform refuses it in a remote runner's finalize body (#2865).
- An entry of `renderPlatformPrompt`'s `integrations` takes `withoutServerTools`: the run has the integration's `api_call` tools and none of its server's, and the entry says so (`<missing_tools>`).
- `renderPlatformPrompt` lists the values given under `## User Input` when the input schema declares no property, as it does without a schema. It listed none (#2850).
- `renderPlatformPrompt` takes `clientTools`, the names of the tools the calling application executes itself: the task says that calling one ends the run. `continues.answered` says that the application answered the calls of the run before; launched on those results alone, the task has no `## User Input` (#2839).
- `TerminalRunResult` takes `handedOver: true`: the run succeeded by handing a call over to the application that launched it, and owes no `output`. The platform does not read it off a remote runner's finalize body (#2839).
- An `api_call` body `{ fromFile }` naming a `.json` file is sent with `Content-Type: application/json` unless the call sets one, as a JSON object body is. `normalizeJsonBody` (resolvers subpath) replaces `withJsonBodyAsText` and applies both rules before the arguments are parsed.
- `renderPlatformPrompt` gives every run its skills, a run on the user's machine included: the ones the agent declares are whole in the system prompt; the ones marked `on_demand` in `skills_configuration`, and the dependencies of other skills, are announced by name, description and location. `skillsFromBundle` (bundle subpath) sorts them. Of a skill the bundle holds at several versions, `bundleSkillMembers` picks the one a run uses: the highest the root's range takes, or the highest when the root declares none. A runner lists no skill itself.
- `fetchApiCall` and `runApiCall` take `followsRedirect`: a redirect it rejects, given its URL and the method it would be sent with, is returned unfollowed, or refused when the call substitutes a credential. `RemoteAppstrateIntegrationResolver` announces the limit the bundle's agent sets on `api_call` (description and `method` enum) (#2744).
- **BREAKING** (#2715): a run reports its transcript. `RUNNER_PROTOCOL_VERSION` is `3` (`2` in the platform's beta.77, whose transcript entries lack `time_to_first_token_ms`, the `signature` of a text and of a tool call, and `effort`). The events subpath exports `TRANSCRIPT_ENTRY_EVENT` (`appstrate.transcript.entry`, one settled `@appstrate/core/transcript` entry under `entry`), `transcriptEntryEvent`, `transcriptStep` and `readTranscriptEntryEvent`; `readRunMetric` replaces `readRunDiagnostic` (the `appstrate.progress` and `appstrate.error` events are gone). The runner subpath drops `buildProgress`, `ASSISTANT_MESSAGE_PROGRESS_EVENT`, `buildToolStartProgress`, `buildToolResultProgress`, `TURN_PROGRESS_EVENT`, `buildTurnProgress` and `buildError`; `finalizeThrownFailure` records an `error` step.
- **BREAKING** (#2717): `renderPlatformPrompt` returns `PlatformPrompt`, `{ systemPrompt, task }`, instead of one string. The system prompt holds the platform's instructions and the run's environment (`## System`, `## Unavailable Integrations`, `## Deliverables`, `## Output Format`) and no longer depends on the run's uploads; the task holds the run's data (`## User Input`, `## Files`, `## Checkpoint`, `## Pinned Slots`, `## Memory`), then the agent's prompt, last (the prompt alone when the run has no data). A runner sends the task as the first user message and the system prompt as the session's system instructions, never both as the same text.
- `RUNNER_PROTOCOL_VERSION` and `RUNNER_PROTOCOL_HEADER` (`Appstrate-Runner-Protocol`) are exported from the events subpath. `HttpSink` sends the header on every event and on finalize; the platform refuses a remote run whose runner sends another version (#2711).
- `buildCloudEventEnvelope` keeps a run event's top-level `toolCallId` in `data`: only `type`, `runId` and `timestamp`, which the envelope carries as attributes, are taken out. Its inverse, `runEventFromEnvelope`, is exported from the events subpath, and the platform ingestion uses it (#2713).
- **BREAKING** — `HttpSink` requires `finalizeUrl` and posts the run's result to it as `application/json`; events stay `application/cloudevents+json`. The sinks subpath exports `sameOriginRunUrl`, which checks a delegated run link against the run's origin; `sinkSiblingUrl` is removed: a runner uses the links the instance announces and derives none.
- **BREAKING** — `renderPlatformPrompt` without `sandbox` or `noSandbox` describes a run on the user's own machine: a local workspace directory, the user's rights, nothing isolated.
- **BREAKING** — `makeApiCallTool(call, { name, description })` takes no provider metadata and emits no event: its caller names the tool and reports the call. `ApiCallMeta`, `MakeApiCallToolOptions`, `apiCallRequestJsonSchema` and `apiCallTargetJsonSchema` leave the resolvers subpath, and a response carries no `truncatedSize`.
- **BREAKING** — an integration's manifest is read from its package's `manifest.json` only; an `integration.json` file in the package has no meaning.
- Removed the private workspace reducer-sink wrapper. `foldEvent` and `reduceEvents` retain the incremental and replay contracts; `PiRunner` no longer folds the events it emits (its output is recorded by its `output` tool).
- **BREAKING** — `truncateToolResult` and `DEFAULT_TOOL_RESULT_BYTE_LIMIT` are removed from the runner subpath. The rule moved to `@appstrate/core/bounded-content` (`boundContent`, `DEFAULT_TOOL_RESULT_BYTE_LIMIT`), unchanged, so a run's tool events and a chat or run transcript are bounded by one implementation.

### Added — resolvers of an integration's api_call surfaces (#2233)

- `readApiCallSurfaces(bundle, refs)` and `apiCallToolName(meta)` are exported from
  `@appstrate/afps-runtime/resolvers`: the api_call surfaces of a run under their run-unique
  namespaces, and the name each resolved tool carries. Both resolvers build their tools from
  them, and the Pi runner pairs a resolved tool with its integration by that name.

### Removed — the stdout bridge (#2199)

- **BREAKING:** `attachStdoutBridge`, `mergeTerminalResult` and the `sinks/stdout-bridge`
  module are removed. Nothing writes a canonical event to stdout: the runner emits its events
  into the run's sink itself.

### Removed — memories, pinned slots and logs leave `RunResult` (#2199)

- **BREAKING:** `RunResult.memories`, `RunResult.pinned` and the `Memory` / `PinnedSlot` types
  are removed. `foldEvent` / `reduceEvents` leave `memory.added` and `pinned.set` out of the
  aggregate: the server that serves the `note` and `pin` tools persists them when the tool is
  called.
- **BREAKING:** `RunResult.logs`, `LogEntry` and `LogLevel` are removed: the server that serves
  the `log` tool writes the log line when the tool is called.
- **BREAKING:** the canonical-events module is removed, with `CanonicalRunEvent`,
  `CANONICAL_EVENT_TYPES`, `CANONICAL_CONSTRAINTS`, `isCanonicalRunEvent` and the per-event types
  (`MemoryAddedEvent`, `PinnedSetEvent`, `LogWrittenEvent`, `AppstrateProgressEvent`,
  `AppstrateErrorEvent`, `AppstrateMetricEvent`, …). It validated events read from a process's
  stdout; every event the reducer folds is emitted by the runner itself, and `foldEvent` reads
  `output.emitted` only. Conformance case L4.1 scripts a third-party event and two `output.emitted`;
  L4.3 checks `output` only.

### Changed — the output schema is read by `readDeclaredOutputSchema` (#2197)

- `buildPlatformPromptInputs` derives `outputSchema` with `readDeclaredOutputSchema`
  (`@appstrate/afps-shared/output-schema`): an empty `output.schema` (`{}`) yields none, the
  same reading the runner uses to inject the `output` tool. `renderPlatformPrompt` renders
  `## Output Format` for every `outputSchema` it receives.

### Removed — the `mcp-server` package type (BREAKING, #2220, `@afps-spec/schema` `^0.13.0`)

- A bundle has no `mcp-server` members: a `local` integration member carries its own server
  payload (`source.server`, entry point present in its archive — `checkCompanionFiles` now judges
  a local integration and no longer an `mcp-server`). `DependencySection` is `"skills" |
"integrations"` (the default `depTypes` of `buildBundleFromCatalog` follows), `validateBundle`
  dispatches `agent | skill | integration`, and `LOCAL_SERVER_MISSING_ENTRY_POINT` replaces
  `MCP_SERVER_MISSING_ENTRY_POINT`.
- `UNAVAILABLE_INTEGRATION_REASONS`: `local_server_ref_missing`, `mcp_server_unresolved` and
  `mcp_server_not_runnable` are replaced by `local_server_not_runnable`.
- The `afps bundle` command is deleted with `@appstrate/core/mcp-server-bundle` it drove.
- The conformance cases L1.12 / L1.13 use the inline local-integration shape.

### Changed — `fetchApiCall` refuses a target carrying userinfo (#2222)

- A URL whose authority carries userinfo (`https://user:pass@host/…`, even an empty
  `https://@host/`) throws `ApiCallRefusedError("not_authorized", …)` before anything is resolved
  or sent, where its userinfo used to be dropped without a word. The message never echoes the URL.

### Added — `templateTarget` (#2222)

- `templateTarget(template)` names a URL template as a message or log echoes it: origin and
  normalised path, each `{{key}}` kept literal, userinfo, query and fragment dropped. Shares
  `templateHost`'s parsing.

### Changed — `fetchApiCall` returns a redirect off the allowlist (#2154)

- When gated (no `allowAllUris`), a 3xx whose `Location` matches no `authorizedUris` entry is
  returned unfollowed (status, `Location`, body, `hops` of the hop that answered it) instead of
  throwing `ApiCallRefusedError("not_authorized", "Redirect blocked (unauthorized): …", true)`.
  Nothing is resolved or sent for that hop. A call with non-empty `credentialFields` (it
  substitutes a credential) still throws that refusal.

### Changed — `truncateToolResult` summarises image blocks

- Every image block (`{ type: "image", data }`, at any depth) is logged as
  `{ type: "image", mimeType, bytes }` instead of its base64, which used to fill
  the 2 KB preview and hide the text after it (the spill pointer). (#2123)

### Changed — `@afps-spec/schema` `^0.12.0`

- An integration manifest may omit `auths` (AFPS §7.2, unauthenticated integrations). (#2075)

### Added — `API_CALL_BODY_FROM_FILE_RULE`

- The request-body rule both `api_call` surfaces state: write the complete body
  to a workspace file and pass `{ fromFile }`, never re-type it into the
  arguments. `apiCallRequestSchema`'s `body` description carries it.

### Changed — catalogs resolve per dependency section (#2005, BREAKING)

- `PackageCatalog.resolve(name, versionSpec, section)` takes a required third
  parameter, the `dependencies.*` section the request comes from, typed by the
  new exported `DependencySection` (`"skills" | "mcp_servers" |
"integrations"`), so a catalog can resolve each package type from its own
  source of truth. Every `PackageCatalog` implementation must accept it.

### Added — dependency sections a bundle may skip (#2005)

- `BuildBundleOptions.optionalDepTypes`: an entry of one of these sections that
  `resolve` returns `null` for, or whose `fetch` throws, is reported through
  `onWarn` and left out of the bundle instead of failing the build. An
  `INTEGRITY_MISMATCH` from `fetch` is the exception: it fails the build as it
  does for any other section, aggregated with the others into one error.
  A member of such a section is a leaf: it is bundled alone, and its own
  `dependencies.*` are neither resolved nor fetched.

### Changed — integrations disclosed as a catalog, not inlined (#2005, BREAKING)

- `renderPlatformPrompt` renders the integrations as a `### Integrations`
  catalog (`<available_integrations>`, one `<integration>` with `<name>`,
  optional `<description>` and `<location>`), instead of one
  `## Integration: <id>` section with the `INTEGRATION.md` text inlined under
  `### API Documentation`. The agent reads the file on demand (AFPS §3.5).
- The `### Skills` section is gone: Pi announces the bundled skills itself
  (`<available_skills>`, from each `SKILL.md` frontmatter), and the second list,
  built from the manifests, could describe them differently.
  `PlatformPromptOptions.availableSkills` and the `PlatformPromptTool` type are
  removed.
- `PlatformPromptIntegration.doc` is removed; pass `location` (the
  workspace-relative path of `INTEGRATION.md`) instead.
- `buildPlatformPromptInputs` derives `integrations` from the bundle: one
  entry per integration the root manifest declares in
  `dependencies.integrations`, in declaration order, with the member's
  `description` and `location` (`.pi/integrations/<packageId>/INTEGRATION.md`)
  when the bundle carries it. The new override `availableIntegrationIds`
  keeps only the integrations the run starts (none when absent); the
  `integrations` override is removed.

### Changed — `api_call` values encoded for their place (#1915, BREAKING)

- `prepareApiCallRequest` (`./resolvers`) renders the target, the headers and
  the text body through `substituteRequest`. It takes `body` (the text body to
  substitute, or `null`) and optional `bodyParts` (strings of a structured body
  the caller serializes itself) in place of `bodyTemplates`, returns the
  substituted `body` and `renderPart`, which renders one such string as is, and
  refuses with two new kinds: `credential_unusable` for a value its place
  cannot carry (a `bodyParts` value that is not well-formed Unicode included),
  `invalid_body` for a body it cannot encode. Headers holding one name twice
  in different case are an `invalid_header`.
- `substituteRequest`, for every caller (`api_call`, `connect.login`, the MITM
  listener):
  - refuses, with `UnencodableInputError`, a path segment its placeholders
    render empty, `.` or `..` (percent-encoded dots included). The rendered
    segment is judged, not the value: `x{{v}}y` takes `..`. Host and port
    placeholders are no path segment;
  - substitutes a body only under a media type with an encoder: JSON (now with
    `application/x-ndjson`), form, XML, multipart with a `boundary`, and
    `text/plain` (as is). Any other, or none, throws the new
    `RequestTemplateError` when the body holds a placeholder of the inputs, as
    does a `Content-Type` that holds a placeholder itself. The rule is
    afps-shared's `placeholderBodyEncoding`;
  - multipart: refuses a value holding `--<boundary>`; in a part header,
    throws `RequestTemplateError` on a placeholder outside a quoted string
    and refuses `"` or `\` in a value inside one;
  - XML: a `<![CDATA[` inside a comment opens no CDATA section.
- `UnencodableInputError` messages name the placeholder (`{{field}} …`), where
  they read `input 'field' …`.
- `LocalIntegrationResolver` substitutes a string body only under
  `substituteBody: true`, escaped for the call's `Content-Type`, and answers
  `credential_unusable` for a CR/LF a credential puts in a header
  (`RESOLVER_HEADER_INVALID` stays the agent's own header value).
- `credentialUnusableMessage` (`./resolvers`): the one `credential_unusable`
  message of the three doors.
- `headerNamed` and the `{{name}}` grammar moved to
  `@appstrate/afps-shared/request-template`; `headerNamed` is no longer
  exported from `./resolvers`.
- `redactCredentialHost` no longer throws on a credential value that is not
  well-formed Unicode.

### Removed (BREAKING)

- `ResolveBodyStreamOptions.transformString` (`./resolvers`): a caller
  substitutes a string body before `resolveBodyForFetch`.

### Added — login inputs encoded for their place (#1818)

- `substituteRequest` (`./resolvers`): substitutes `{{name}}` into a request's
  URL, headers and body, each value encoded for its place — a leading URL
  placeholder as is, every other URL value percent-encoded; a form, JSON, XML
  or multipart body by its `Content-Type`; a header value refused unless it is
  an HTTP field value (and a `cookie-octet` string in a `Cookie` header).
  Inputs may be typed: a non-string value is its JSON text, or that JSON value
  in a bare JSON position, where a string is always a JSON string.
- `UnencodableInputError` (`./resolvers`): what `substituteRequest` throws for
  a value it cannot carry where it is placed; carries the `field`, never the
  value.
- `headerNamed` (`./resolvers`): a header's value whatever the case of its
  name.
- `substituteVars` takes an `encode` option, `(value, key, offset) => string`,
  rendering each resolved value for its place in the template.

### Changed

- `unresolvedPlaceholders` accepts a `Readonly<Record<string, unknown>>` (it
  reads only the keys); a `Record<string, string>` still passes.
- `substituteRequest` (`./resolvers`) throws `UnencodableInputError` naming a
  `null` or `undefined` input a template references, where `null` rendered as
  the text `null`. (#1913)

### Added — the integrations a run starts without (#1830)

- `PlatformPromptOptions.unavailableIntegrations` (`./bundle`):
  `{ id, reason }[]`, the declared integrations this run starts without, one
  entry per integration id, `reason` a short human-readable cause.
  `renderPlatformPrompt` renders them as an `## Unavailable Integrations`
  section that tells the agent never to present data as coming from them and
  to report them as unavailable when the task needs them. Absent or empty: no
  section, the prompt is unchanged.

### Changed — `integrations_configuration.<id>.required` (#1830, afps-spec#28)

- Requires `@afps-spec/schema` `^0.9.0` (was `^0.8.0`), which declares
  `integrations_configuration.<id>.required` (AFPS §4.4) as a boolean: a
  manifest whose `required` is not a boolean now fails validation. The L1.8
  conformance case asserts the agent schema preserves `required: true`.

### Changed — `appstrate.metric` usage carries price-tier bands (#1552, #1846)

- `isCanonicalRunEvent` accepts an optional `usage.tiers` (`TokenUsage.tiers`),
  validated by `isTokenUsageTiers` from `@appstrate/afps-shared/token-usage`,
  the rule `tokenUsageSchema` in core also applies. The guard stays strict: a
  malformed band rejects the event like any other `usage` constraint.
- The stdout bridge reads an `appstrate.metric` line's `usage` with
  afps-shared's `parseTokenUsage` before that guard: malformed `tiers` bands
  and unknown keys are dropped, and the event and its counters are kept.
- A negative or fractional `usage` counter now rejects the event: the four
  counters take afps-shared's `isTokenCount` (a non-negative safe integer,
  #1846), the rule core's
  `tokenUsageSchema` applies to them.
- `TOKEN_USAGE_COUNTERS` moved to `@appstrate/afps-shared/token-usage`, where
  `TokenUsage`'s counters are typed from it; no longer exported here.

### Added — one vocabulary of api_call failure codes (#1761)

- `ApiCallFailureCode` (`./resolvers`): the snake_case codes every `api_call`
  path reports (`unauthorized_target`, `blocked_target`,
  `credential_exfiltration_refused`, `upstream_unresolvable`,
  `credential_unusable`, `upstream_unreachable`, `upstream_timeout`), in a
  leaf module with `URL_POLICY_REFUSAL_CODE` (each `UrlPolicyRefusal` to its
  code).
- `classifyApiCallFailure` returns the kind's shared `code`; a transport
  error's own code moves from `code` to `systemCode` (Bun's
  `ConnectionRefused`, Node's `ECONNREFUSED`), and a templated call keeps it.
- **BREAKING:** `ApiCallFailureError` (`code: ApiCallFailureCode`) replaces
  `AuthorizedUrisError`. The local resolver raises it for every outbound
  failure and URL-policy refusal, under the code the platform proxy answers;
  `details` holds `integration`, the target as written, the declared
  allowlist, and for an engine failure `redirect` and `systemCode`. An
  unresolvable host is `upstream_unresolvable`, a timeout or transport fault
  is typed instead of rethrown raw, and a substituted or injected header
  value that is no HTTP field value is `credential_unusable`;
  `RESOLVER_HEADER_INVALID` names the agent's own header only. Retired:
  `RESOLVER_URL_BLOCKED`, `RESOLVER_REDIRECT_BLOCKED`,
  `RESOLVER_CREDENTIAL_EXFIL_BLOCKED`, `AUTHORIZED_URIS_MISMATCH`,
  `AUTHORIZED_URIS_EMPTY`.

### Removed — `authorized_uris` rules moved to afps-shared (#1763, BREAKING)

- `matchesAuthorizedUriSpec`, `hostLiterallyAllowlisted`, `compileEgressPolicy`
  and the type `EgressPolicy` are no longer exported from `./resolvers`:
  import them from `@appstrate/afps-shared/authorized-uris`.

### Changed — a credential stays inside a wildcard's registrable domain (#1656, BREAKING)

- `credentialUrlPolicy` takes the call's rendered `target` (required) and
  refuses with the new `UrlPolicyRefusal` `beyond_bound` a call carrying a
  credential whose target the `authorized_uris` entries match only through a
  host wildcard reaching past the registrable domain written under it
  (`https://*.amazonaws.com/**` → `sqs.us-east-1.amazonaws.com`).
  `URL_POLICY_REFUSAL_CODE` maps it to `credential_exfiltration_refused`, as
  `exfiltration`: no new code on any path. A
  wildcard entry under a public suffix is refused whatever the target
  (`isHostUnboundedUriPattern`).
- `urlPolicyRefusalMessage` takes a third argument, the target host as its
  template names it (`templateHost`), which the `beyond_bound` message names
  as the host to list (`beyondBoundReason`, shared with the MITM listener).
- `credentialStaysWithinBound(url, authorizedUris)` (`./resolvers`): that
  per-target test, shared with the sidecar MITM listener. `fetchApiCall`
  applies it on each redirect hop of a call carrying a credential: such a
  hop is still followed when the allowlist matches it, without the
  credential headers, Cookie or body.

### Fixed — a sticky cookie expires (#1778)

- `CookieScope.capture` keeps each cookie's expiry: `Max-Age` (capped at
  400 days, RFC 6265bis §5.6.2, so it stays finite through JSON), else
  `Expires` (RFC 6265 §5.2.1–5.2.2), as an absolute time from the receipt
  time. `header` never sends an expired cookie, so an expired same-name
  cookie no longer masks the injected credential; expired entries are purged
  from a bucket at its next capture. A cookie with neither attribute lives as
  long as the jar. Before, only `Max-Age <= 0` or a past `Expires` was
  honoured, at capture, and any other cookie was replayed indefinitely.

### Changed — `CookieJar` stores each cookie's expiry (#1778, BREAKING)

- `CookieJar` is `Map<string, { pair: string; expiresAt?: number }[]>`
  (`expiresAt` in epoch ms), no longer `Map<string, string[]>`.
- `CookieScope.capture` takes an optional `now` (the receipt time, default
  the current time).

### Changed — no longer published to npm

- The package is `"private": true`: it is not published to npm. It is
  consumed in-tree, by the platform through `workspace:*` and by `apps/cli`,
  which bundles it into the `appstrate` binary.

### Added — one preparation of the caller half of an api_call (#1660)

- `prepareApiCallRequest({ target, headers, bodyTemplates, fields })` and
  `PreparedApiCallRequest` (`./resolvers`): the target and the caller's
  headers substituted, the headers a credential went into, and every
  template of the call for `credentialUrlPolicy`; or the first defect,
  worded (an unresolved placeholder in the target, a header or the body; a
  header value that is no HTTP field value). It repairs `Bearer{{field}}` on
  the template of `Authorization`.

### Changed — local resolver (#1660)

- It goes through `prepareApiCallRequest`: it repairs `Bearer{{field}}`,
  names the first unresolved location
  (`Unresolved placeholders in target: {{a}}`) where it listed every key,
  and judges a caller header value as written, first
  (`RESOLVER_HEADER_INVALID`): ahead of the URL policy, of an unresolved
  placeholder elsewhere and of a body error, and for a header the resolver
  then replaces.

### Changed — one outbound engine for every api_call path (#1641)

- **BREAKING:** `guardedFetch`, `fetchFollowingRedirectsCapturingCookies`,
  `MAX_REDIRECTS`, `matchesAuthorizedUri`, `stripUserInfoAndFragment`,
  `scrubTransportError`, `redactHost` and `RedirectBlockedError` are no longer
  exported; `fetchApiCall` replaces the first two. By default it pins every
  hop to its DNS-validated address. It bounds the call with
  `API_CALL_TIMEOUT_MS` combined with the caller's signal, keeps the
  credential across a redirect only to an origin the allowlist names (never
  https→http), and refuses every target when there is no allowlist and no
  `allow_all_uris`. `internalHost` is required: a host skips the SSRF gate
  only when it accepts the host AND the declared allowlist names that host
  literally, never under `allow_all_uris` (#1657). There is no default: each
  caller says who owns the network the call leaves from.
  It forwards only end-to-end caller headers: a caller's `Host`, the
  hop-by-hop headers (and any header `Connection` names, except a credential
  header) and `Content-Length` are dropped.
- New exports: `fetchApiCall`, whose messages name the initial target by
  `targetHost` (required: its host as the template names it, `templateHost`,
  also new) and which scrubs `credentialFields` (required: `{}` scrubs
  nothing) from redirect hosts and transport errors only; its optional
  `bodyLength` is a `ReadableStream` body's trusted size, sent as its
  `Content-Length` (omitted: chunked). It throws `InvalidHeaderValueError`
  (`@appstrate/afps-shared`) on a header value that is no HTTP field value,
  a `Headers` instance's included, before anything is sent. Also
  `API_CALL_TIMEOUT_MS`, `HOP_BY_HOP_HEADERS` (its one home: the
  `@appstrate/connect/proxy-primitives` and sidecar re-exports are gone),
  `unresolvedPlaceholders` (the `{{key}}` placeholders of a template that its
  fields do not own, read on the template, never on the substituted string)
  and `classifyApiCallFailure`: what `fetchApiCall` threw, as
  `not_authorized`, `ssrf`, `unresolvable`, `invalid_header`, `timeout` or
  `transport`, flagged when a redirect hop was refused. A target or a
  redirect hop with no DNS answer is `unresolvable` (a 502 on both proxies).
  Both resolvers raise `RESOLVER_HEADER_INVALID` on an agent header that is
  no HTTP field value; `RemoteAppstrateIntegrationResolver` applies the same
  caller-header rule to the agent's headers, its transport headers and
  `Content-Length` always its own.
  `LocalIntegrationResolver` refuses a call whose target, header or string
  body names a `{{field}}` its credentials do not hold
  (`RESOLVER_BODY_INVALID`); it was rendered empty. `ApiCallMeta` is
  `{ name }`: `makeApiCallTool` gates nothing, the allowlist is
  `fetchApiCall`'s. `ApiCallFailureClass` and `HostResolver` (import it from
  `@appstrate/afps-shared/ssrf-dns`) are not exported.
- **BREAKING:** `matchesAuthorizedUriSpec`, `compileEgressPolicy` and
  `hostLiterallyAllowlisted` read each entry through
  `parseAuthorizedUriPattern` (`@appstrate/afps-shared/credential-template`),
  the parser the host-bound rule judges. A malformed entry (an authority that
  is empty, not spelled as WHATWG serialises it, or holding `%`, `\`, `@`,
  `?`, `#`, whitespace, a control or non-ASCII character) matches no URL,
  grants no authority and pins no host.
- **BREAKING:** a call that carries a credential — substituted or injected by
  the proxy — drops `allow_all_uris`, and `credentialUrlPolicy` refuses it
  when `authorized_uris` is empty or an entry leaves the host to the caller
  (below).
- **BREAKING:** `resolveHttpDelivery` renders `valueFrom.template` with
  `renderCredentialTemplate`: `{$credential.<field>}` only, and any other
  `{$…}` in a delivery value throws.

### Changed — `authorized_uris` rendered per connection; only declared hosts pin (#1627)

- `fetchApiCall` takes a required `declaredUris`: the manifest's declared,
  unrendered `authorized_uris`. `authorizedUris` (the list rendered for the
  connection) decides what matches; only a host written literally in
  `declaredUris` exempts a target from the SSRF net, and only those hosts
  share cookies across origins. `hostLiterallyAllowlisted` never pins a
  templated host (`{…}`).
- `LocalIntegrationResolver` renders each auth's `authorized_uris` with the
  creds file's fields (`renderAuthorizedUris`,
  `@appstrate/afps-shared/credential-template`) and enforces it on the
  substituted target, so `{{site_url}}/wp-json/…` matches a
  `{$credential.site_url}/**` entry. The `api_call` schema accepts a target
  that starts with a `{{field}}` followed by nothing or a `/` path;
  `apiCallRequestJsonSchema` publishes it (`anyOf` a `uri` or that pattern),
  and the new `apiCallTargetJsonSchema` export is its `target` property for
  tool schemas composed by hand.
- A declared allowlist that renders to nothing for the connection (its URL
  field unset or not an absolute http(s) URL) refuses every target:
  `credentialUrlPolicy`'s `"unrendered"` refusal, on the local resolver, the
  sidecar and the platform proxy.
- Off-allowlist refusals (`fetchApiCall` and the `api_call` tool's allowlist
  check) name the DECLARED entries, never a rendered one — an exact-URL entry
  such as `{$credential.webhook_url}` renders to a secret.

### Changed — `X-Run-Id` is a reserved transport header

- An `api_call`'s own `x-run-id` header (any casing) is now dropped, like the
  other Appstrate transport headers: the remote resolver sets `X-Run-Id` itself
  (`extraHeaders`), and a second casing would reach the platform merged as
  `"a, b"`. `X-Connection-Id` stays open, only so that a caller already holding
  a connection id can name it: the `api_call` tool has no argument addressing
  one member of a bound set, which is why the platform refuses a remote run
  that binds several connections to one integration.

### Added — `readIntegrationManifest`

- `readIntegrationManifest(bundle, ref)`, exported from
  `@appstrate/afps-runtime/resolvers`: the integration manifest a ref resolves
  to in the bundle, unvalidated — its `integration.json` (else `manifest.json`)
  file, else the package's parsed manifest; `undefined` when the bundle does
  not carry the package. `readApiCallIntegrationMetas` now reads through it.
  `@appstrate/runner-pi` uses it to expose `api_call` only for the tools the
  agent selected.

### Added — the pre-send URL policy of the three `api_call` paths

Exported from `@appstrate/afps-runtime/resolvers` and shared by the sidecar,
the local resolver and the platform credential proxy:

- `credentialUrlPolicy(input)` — `templates`, `fields`, `allowAllUris`,
  `declaredUris`, `authorizedUris`, `injectsCredential` — returns a
  `CredentialUrlPolicy` (`substitutesCredential`, `allowAllUris`, `refuse`).
  A call whose
  `templates` reference a credential field, or whose credential the proxy
  injects, loses `allow_all_uris`. `refuse` (`UrlPolicyRefusal`) is
  `"unrendered"` when the declared allowlist renders to nothing for the
  connection, `"exfiltration"` when a credential-carrying call has no
  allowlist or an entry that leaves the host to the caller, `"unauthorized"`
  when there is no allowlist and no `allow_all_uris` (an empty authorized set
  authorizes nothing), otherwise `null`. `templates` must be exactly the
  strings substituted — the sidecar passes a JSON body's string leaves, not
  `JSON.stringify(body)`, whose escaping hid `{{\tapi_key}}`.
- `urlPolicyRefusalMessage(refusal, integrationId)`: the one message per
  refusal; it names no credential value.
- `redactionFields(policy, fields)`: the credential values to scrub from an
  echoed host — `fields` when the call templates a credential, `{}` otherwise.
- `redactCredentialHost(url, fields)`: the URL's host with credential values
  (compared lowercased) replaced by their `{{field}}` placeholder.
- `fetchApiCall` scrubs its `credentialFields` from every host its refusals
  and logs name; a transport error on a templated call keeps only its
  message, every URL cut to its redacted host (Bun keeps the full URL on
  `.path`). The "Too many redirects" error names the start URL's host
  instead of the full URL.

### Changed — local resolver

- Runs the shared policy: an `"exfiltration"` refusal is
  `RESOLVER_CREDENTIAL_EXFIL_BLOCKED`, an `"unrendered"` or `"unauthorized"`
  one `AUTHORIZED_URIS_EMPTY`, both with `urlPolicyRefusalMessage`'s message.
- A refused target's error `details.target` carries the template
  (`https://{{api_key}}.x.com/`), never the substituted URL, and the host in
  the message has credential values scrubbed.

### Fixed — own-property placeholders

- `substituteVars` and the guard's placeholder lookup match own properties
  only: `{{constructor}}` no longer resolves to `Object.prototype`'s.

### Changed — the redirect follower takes a `CookieScope` (BREAKING)

- `fetchApiCall` takes `cookies: CookieScope` (omitted: a jar living for the
  call's redirect chain only) where the follower it replaces took a
  `cookieJar` map. Each hop's `Set-Cookie` lands in the bucket of
  THAT hop's origin (host-only), no longer in the initial target's, and every
  hop's `Cookie` (the first included) is composed from `init`'s uncomposed
  `Cookie`. Once a cross-origin credential strip fires, that `Cookie` is
  dropped for the rest of the chain.
- Cookies are host-only: `Domain` is ignored, so a cookie
  `id.vendor.example` sets with `Domain=vendor.example` is not replayed to
  `www.vendor.example` unless both hosts are literal `authorized_uris`
  entries — list both to share it (honouring `Domain` safely would need the
  Public Suffix List).
- `Path` is ignored too: a same-name cookie scoped to another path shadows
  the injected one on every path of that origin. Each origin bucket keeps at
  most 50 cookies, evicting the least recently set names first.
- `mergeSetCookieIntoJar` is no longer exported: `CookieScope.capture`
  replaces it.
- New `cookieScope(jar, integrationId, literalAllowlist)`, `CookieScope` and
  `CookieJar`, exported from `@appstrate/afps-runtime/resolvers`, shared by
  both credential proxies. `header(url, base)` composes one `Cookie` header:
  sibling literal-allowlist origins < `base` (injected credential / caller
  cookies) < the URL's own origin. `capture(url, setCookies)` strips
  attributes and removes a cookie expired by `Max-Age <= 0` or a past
  `Expires`.
- `hostLiterallyAllowlisted` now lives in `http-call-core.ts`; still exported
  from `@appstrate/afps-runtime/resolvers`.

### Removed — `computeTokenCost` (BREAKING)

- `computeTokenCost` is no longer exported from `@appstrate/afps-runtime/runner`.
  The platform prices token usage with Pi's `calculateCost`, which honours the
  model's price tiers. `classifyTokenPricing` and `TokenCost` stay.

### Added — runner egress policy

- `compileEgressPolicy({ authorizedUris, allowAllUris })` and the
  `EgressPolicy` type, exported from `@appstrate/afps-runtime/resolvers`.
  `allowsUrl(url)` applies the `matchesAuthorizedUriSpec` grammar to every
  pattern; `allowsAuthority(host, port)` projects `scheme://` patterns onto
  host + port (explicit port, else the scheme default: https/wss 443,
  http/ws 80, ssh/sftp 22). Scheme-less patterns, unknown schemes without a
  port, IPv6 hosts and invalid ports grant nothing. A host wildcard never
  spans the port: `https://*/**` grants port 443 only; any other port must be
  written (`:8443`, or `:*` for any).

### Changed — tool-result cap is a parameter, not an env read (BREAKING)

- `truncateToolResult(result, limitBytes)` no longer reads
  `TOOL_RESULT_BYTE_LIMIT`; its default is the exported
  `DEFAULT_TOOL_RESULT_BYTE_LIMIT` (2048). `toolResultByteLimit()` is removed:
  the embedding process parses its own env and passes the cap in.

### Changed — `EventSink.finalize` takes a `TerminalRunResult` (BREAKING)

- New `TerminalRunResult` (a `RunResult` whose `status` is required) and
  `RunTerminalStatus` types, exported from `@appstrate/afps-runtime/runner` and
  `/types`. `EventSink.finalize`, `HttpSink`, `CompositeSink`, the reducer sink
  and `mergeTerminalResult` now take it: a runner must stamp the terminal
  status before finalizing. The platform's finalize endpoint no longer infers
  a missing status from `error`, and it requires `usage` when the status is
  `success`.
- `finalizeThrownFailure` always stamps a status. The `setFailedStatus` option
  is removed; `terminalStatus` (default `"failed"`) is narrowed to the
  non-success statuses.
- `mergeTerminalResult` carries every terminal field of the runner's result,
  `artifacts` included — it used to drop it.

### Removed — five unraised error classes and the `isAfpsError` marker

- `RunTimeoutError`, `RunCancelledError`, `WorkloadExitError`,
  `RunHistoryError` and `CredentialResolutionError` are gone from
  `@appstrate/afps-runtime/errors`, along with their codes (`RUN_TIMEOUT`,
  `RUN_CANCELLED`, `WORKLOAD_EXIT_NONZERO`, `RUN_HISTORY_FETCH_FAILED`,
  `RUN_HISTORY_BAD_RESPONSE`, `CREDENTIAL_RESOLUTION`) in the `AfpsErrorCode`
  union, and the `isAfpsError` marker predicate. Nothing in this package or in
  the platform ever raised one: the taxonomy was written ahead of the call
  sites, and the call sites were built on other error paths. Timeouts,
  cancellation and non-zero workload exits are decided by the runner
  (`PiRunner.readTerminalError`) and surfaced as run status, not thrown as
  typed errors; run-history failures and credential resolution raise
  `ResolverError`. `isAfpsError` existed to branch across the deleted set — the
  two classes that remain, `ResolverError` and `AuthorizedUrisError`, are
  reached by `instanceof` at every live call site.
- `AfpsError` remains exported as the structural shape (`name`, `code`,
  `message`, optional `details`), and `AfpsRuntimeError` remains the base
  class. No live import changes.

### Changed — the two surviving error classes can carry a `cause`

- `AuthorizedUrisError` and `ResolverError` gained an optional trailing
  `options?: ErrorOptions` argument, forwarded to `AfpsRuntimeError`'s base
  constructor. Until now the base accepted `ErrorOptions` and neither concrete
  class passed one, so the parameter was unreachable and the runtime's own
  errors could not participate in a `cause` chain — in the same cycle that
  threaded `cause` through the rest of the platform. Purely additive: every
  existing call site keeps its meaning.

### Removed — four unread re-exports from the resolvers barrel

- `defaultInlineLimit`, `isReproducibleBody`, `resolveBodyForFetch` and
  `serializeFetchResponse` no longer appear in
  `@appstrate/afps-runtime/resolvers`. The three that still have a consumer are
  reached by their own module path from `integration-api-call.ts`;
  `defaultInlineLimit` is now private to `http-call-core.ts`. Barrel-only
  removal — the implementations are unchanged.

### Removed — the `Runner` interface

- `Runner` (`{ name, run(options: RunOptions): Promise<void> }`) is gone from
  `@appstrate/afps-runtime/runner`. It had exactly one implementation and no
  consumer anywhere typed against it — every caller constructs its concrete
  runner directly — so it named a polymorphism nothing exercised, and the
  single-engine decision means no second adapter is coming. `RunOptions`, the
  argument shape a runner is actually handed, stays exported and unchanged: it
  is what a downstream runner conforms to.

### Removed — the `dataschema` attribute

- CloudEvent envelopes no longer carry the OPTIONAL `dataschema` attribute
  (CloudEvents 1.0 §3.1), and `canonicalEventSchemaUri` /
  `CANONICAL_EVENT_SCHEMAS` / `CANONICAL_EVENT_SCHEMA_VERSION` are gone from
  `@appstrate/afps-runtime/events`.

  The URIs it carried were never served — `schemas.afps.dev/v0/events/*` 404s
  and `schemas.appstrate.dev` has no DNS record — but that was the smaller
  problem. AFPS defines `RunEvent` with an OPEN payload: the specification
  reserves event _namespaces_ and deliberately leaves _shapes_ unconstrained,
  "so tools can carry whatever data they need without amending the spec".
  Minting payload schemas under `schemas.afps.dev` asserted a normative shape
  AFPS has not adopted, decided in this repository rather than through the AFPS
  change process. Withdrawing the claim is the honest state.

  Standardizing event payloads remains possible — as a spec change first
  (§events in `spec.md`, documents under `packages/schema/v0/events/`, a Pages
  job that copies them), and only then an attribute here.

  **Receivers reject `dataschema` on the wire.** The platform's ingestion
  envelope is `.strict()` and declares no such member, so an envelope carrying
  it 400s. That is safe because the platform / `PI_IMAGE` / `SIDECAR_IMAGE`
  trio is version-locked at boot (#1201): a pre-removal image cannot reach a
  post-removal receiver.

### Changed

- The canonical payload contract is now data: `CANONICAL_CONSTRAINTS` is a
  table of `{ path, holds }` entries that `isCanonicalRunEvent` iterates,
  replacing a hand-written `switch`. Behaviour is unchanged — the 60-fixture
  corpus pins every verdict — but the set of constrained field paths is
  recoverable again without parsing TypeScript.

  That set is what a coverage guard needs. `test/types/canonical-events.test.ts`
  derives it and asserts that each constraint is, for some fixture, the one
  that rejects it; a constraint added without a fixture violating it now fails
  by name. The previous guard derived the same set from generated JSON Schema
  documents and was lost when those were removed as unpublished (issue #1184).

- New export `firstViolatedConstraint(event)` — the path of the first
  constraint an event violates, or `undefined`. It backs the coverage guard and
  makes rejection reasons legible to callers.

### Removed — unused surface

- `composeCatalogs(...)` (`@appstrate/afps-runtime/bundle`). No production caller
  ever appeared: it was written for inline runs, but the platform's
  `RunPackageCatalog` needs owner tracking and a loud throw on a missed draft
  override, semantics a silent first-non-null fallback chain cannot express.
  `InMemoryPackageCatalog` stays — it is the reference `PackageCatalog`
  implementation, though its doc no longer claims to back inline runs.
- `writeBundleToFile(bundle, path)` (`@appstrate/afps-runtime/bundle`). Two
  lines over `writeBundleToBuffer`, with no caller outside a test; the platform
  writes bundle bytes to object storage, not to disk. Callers that want a file
  own the `writeFile`.
- `src/types/manifest.ts`, a pass-through re-export of `@afps-spec/schema` that
  existed so consumers would not need a direct dependency on the spec package.
  No consumer ever took it — every one, including this package, imports
  `@afps-spec/schema` directly.
- `apiCallToolName` left the `resolvers` barrel and `slugifyIntegrationId` is
  now module-private; neither had a consumer outside this package.

### Changed — the text/binary media-type set is no longer mirrored

- `http-call-core.ts` classified response bodies against a hand-copy of the
  media-type set in `@appstrate/core/mime`, guarded by a parity test. The set
  moved to `@appstrate/afps-shared/mime` (a `workspace:*` dependency here, and
  the dependency core itself re-exports verbatim), so both layers now read one
  definition and the parity test is gone with the copy. `isTextLikeMimeType`
  keeps its one documented deviation — an explicit `charset` parameter counts
  as a declaration of textness — and behaves identically otherwise.

### Added — `dataschema` URIs for canonical CloudEvent payloads

- New `@appstrate/afps-runtime/events` exports (`CANONICAL_EVENT_SCHEMAS`,
  `CANONICAL_EVENT_SCHEMA_VERSION`, `canonicalEventSchemaUri`): the seven
  canonical event `data` payloads (`memory.added`, `pinned.set`,
  `output.emitted`, `log.written`, `appstrate.progress`, `appstrate.error`,
  `appstrate.metric`) each have a stable, versioned schema URI.
- `buildCloudEventEnvelope` stamps the OPTIONAL CloudEvents `dataschema`
  attribute with the matching URI. Additive and non-breaking: no existing
  attribute changes, and the attribute is omitted for third-party
  (`@scope/tool.verb`) events and for canonical types whose payload does not
  actually satisfy the shape (`isCanonicalRunEvent` gates it).
- The URIs are identifiers, not documents — nothing serves them.
  `schemas.afps.dev/v0/events/*` 404s (the afps-spec Pages job publishes
  `packages/schema/v0/*.schema.json` flat, with no `events/` directory) and
  `schemas.appstrate.dev` was never stood up. This is conformant: CloudEvents
  1.0 §3.1 does not require `dataschema` to dereference.
- A Zod payload table, a JSON Schema 2020-12 generator
  (`buildCanonicalEventJsonSchema(s)`, `serializeCanonicalEventJsonSchema`),
  seven committed artifacts under `schemas/v0/events/` and a `schemas:generate`
  script existed here and were removed before release: they produced documents
  for the unserved URIs above, `schemas:generate` ran in no workflow, and the
  drift tests guarded a shape nobody could fetch. `isCanonicalRunEvent`
  (`src/types/canonical-events.ts`) is the payload contract. Rebuild the
  generator only together with the publication step.

### Removed — RFC 9457 problem+json layer

- `toProblem()`, `ProblemDetails`, `afpsErrorTypeUri()`, `AFPS_ERROR_CODES` and
  the `https://docs.appstrate.dev/errors/afps/{code}` URI namespace are gone
  from `@appstrate/afps-runtime/errors`. They were added and removed within the
  same unreleased cycle: no wire ever carried them. The platform serialises
  errors through `@appstrate/core/api-errors` plus
  `run-launcher/bundle-error-mapping.ts`, which translates this taxonomy into
  the platform's own catalogue. `ResolverError` and `AuthorizedUrisError` are
  unaffected; `WorkloadExitError` and `isAfpsError` were removed later in the
  same unreleased cycle (see "Removed — five unraised error classes and the
  `isAfpsError` marker" above). Build an HTTP envelope from `code` + `message`
  on the two surviving classes.

### Added — shared tool-result truncation

- `@appstrate/afps-runtime/runner` now exports `truncateToolResult` and
  `toolResultByteLimit` — byte-aware, UTF-8-safe truncation of tool-result
  payloads before they ride an `EventSink` (env-tunable via
  `TOOL_RESULT_BYTE_LIMIT`). Shared by every Runner that forwards tool results;
  previously duplicated inside the Pi runner.

### Added — Letta-style `note` + `pin` tools

- New `noteTool` (`note`) and `pinTool` (`pin`) replace `memoryTool`
  (`add_memory`) and `checkpointTool` (`set_checkpoint`). `pin` accepts
  a required `key` parameter — `key="checkpoint"` is the legacy
  carry-over slot, other keys (e.g. `"persona"`, `"goals"`) are
  first-class named pinned blocks.
- New canonical event `pinned.set` (carries `key` + `content` + optional
  `scope`). Replaces `checkpoint.set`. The reducer aggregates events
  into `RunResult.pinned: Record<string, PinnedSlot>`; the
  `key="checkpoint"` slot is mirrored into the legacy top-level
  `RunResult.checkpoint` field for backward compatibility.
- `PLATFORM_TOOLS` now keys on `note` / `pin` (and `output` / `report` /
  `log`).
- Platform prompt's memory section references `note({ content })` and
  `pin({ key, content })`. The `## Checkpoint` section instructs agents
  to update via `pin({ key: "checkpoint", content })`.

### Removed — two exports with no consumer (BREAKING)

- `narrowCanonicalEvent` (`@appstrate/afps-runtime/types`) — a one-line
  `isCanonicalRunEvent(e) ? e : null` wrapper whose only remaining caller was
  the reducer's `foldEvent`, which now calls the guard directly. The guard
  already declares `event is CanonicalRunEvent`, so switch exhaustiveness is
  unchanged; callers replace `narrowCanonicalEvent(e) !== null` with
  `isCanonicalRunEvent(e)`.
- `SkillRef` re-export (`@appstrate/afps-runtime/resolvers`, and the internal
  `resolvers/types.ts`) — its three usages lived in the deleted
  `bundled-skill-resolver.ts`. Import it from `@afps-spec/types` directly.

### Removed — `add_memory` / `set_checkpoint` tools (BREAKING)

- `memoryTool` / `add_memory` and `checkpointTool` / `set_checkpoint`
  are removed from `PLATFORM_TOOLS`. Agents that imported the system
  packages `@appstrate/add-memory` / `@appstrate/set-checkpoint` must
  switch to `@appstrate/note` / `@appstrate/pin`.
- `checkpoint.set` event type removed. Runners that emitted it must
  emit `pinned.set` with `key: "checkpoint"`.
- Compat aliases were intentionally not added; an earlier breaking change
  already required redeploys.

### Added — `set_checkpoint` tool + scope-aware `add_memory`

- New canonical event `checkpoint.set` (carries `data` + optional
  `scope: "actor" | "shared"`). Emitted by the renamed `set_checkpoint`
  tool — replaces the legacy `set_state` tool.
- `add_memory` tool now accepts an optional `scope` parameter; the
  emitted `memory.added` event carries the field through.
- `RunResult.checkpointScope` records the scope of the most recent
  checkpoint emit so platform finalize logic can route writes into the
  unified `package_persistence` store.
- Platform prompt section renamed `## Previous State` → `## Checkpoint`
  and now documents the scope default (`"actor"`) for both tools.

### Removed — `set_state` tool + `state.set` event (BREAKING)

- `stateTool` / `set_state` removed from `PLATFORM_TOOLS`. Agents that
  emitted `state.set` must rebuild against `set_checkpoint`.
- `StateSetEvent` removed from the canonical-event union; the reducer +
  narrower no longer fold it. `RunResult.state` renamed to
  `RunResult.checkpoint`.
- Bundles depending on `@appstrate/set-state@1.0.0` no longer resolve;
  depend on `@appstrate/set-checkpoint@2.0.0` instead.

### Removed — `afps run` and `afps test` subcommands (BREAKING)

- **`afps run <bundle>` is gone.** Live LLM execution now lives
  exclusively in the `appstrate` CLI (`apps/cli`), which bundles this
  runtime as a workspace dependency and drives the same `PiRunner`
  code path — plus profile / credential-proxy / HMAC sink wiring the
  runtime CLI never had.
  Migration: the previous `afps run` surface, without an Appstrate instance,
  is
  `appstrate run <bundle> --integrations=none --report=false --model-source=env --model-api=<api> --model=<id> --llm-api-key=<key> --snapshot <path> --input <json>`.
- **`afps test <bundle> --events <path>` is gone.** Scripted-replay of
  user events through `EventSink.handle` + `reduceEvents` is a
  10-line library call; the CLI wrapper added no behaviour. A ready
  snippet ships in the README and in
  `examples/briefing-agent/README.md`.
- The `afps` binary is now strictly bundle tooling: `keygen` / `sign`
  / `verify` / `inspect` / `render` / `conformance`. Removes the only
  command that dynamically imported `@appstrate/runner-pi` and shrinks
  the CLI surface by two commands.

### Changed — earlier in this branch

- **`afps run --events <path>` had already been renamed to
  `afps test --events <path>`.** Both verbs are now removed; the
  rename entry is kept for historical reference.

### Added — Bundle format v1

- Multi-package `Bundle` contract per [`BUNDLE_FORMAT_SPEC.md`](../../docs/architecture/BUNDLE_FORMAT_SPEC.md) §4:
  - Types: `Bundle`, `BundlePackage`, `PackageIdentity`, `BundleMetadata`, `PackageCatalog`, `ResolvedPackage`, `BundleError`, `BUNDLE_FORMAT_VERSION` (`"1.0"`).
  - Integrity chain: per-file hashes in `RECORD` (`sha256=<b64-no-pad>`, PEP 427), per-package SRI digest over the RECORD, bundle-level SRI over the canonical packages map. `metadata` excluded from integrity per spec §4.5.
  - Canonical JSON serializer + deterministic ZIP writer (pinned DOS epoch `mtime`, STORE compression, sorted keys/paths).
  - `readBundleFromFile`/`Buffer`, `writeBundleToFile`/`Buffer` with full §10 conformance (archive sanitization, resource limits, MAJOR-version rejection).
- Catalog utilities:
  - `emptyPackageCatalog` singleton for zero-dep roots.
  - `InMemoryPackageCatalog` (exact + dist-tag + semver range resolution via `semver`).
  - `composeCatalogs(...)` fallback chain (first non-null `resolve` wins; `fetch` routes to the resolving catalog).
- Builders:
  - `buildBundleFromCatalog(root, catalog, opts)` — transitive walk, diamond dedup, cycle tolerance with `onWarn` callback, batched `DEPENDENCY_UNRESOLVED` error.
  - `buildBundleFromAfps(archive, catalog, opts)` — single `.afps → Bundle` conversion primitive used by every ingestion boundary (platform, CLI, GitHub Action).
  - `extractRootFromAfps(archive)` — raw AFPS ZIP → `BundlePackage`.
- `validateBundle(bundle)` — per-package AFPS schema check (agent/skill/tool/provider), cycle detection, divergent-version detection (both SHOULD-level warnings per spec §8).

### Changed — one Bundle path

- **Runtime hot path** speaks `Bundle` end-to-end. `RunOptions.bundle`, resolvers (`ToolResolver` / `SkillResolver` / `ProviderResolver`), `buildProviderExtensionFactories`, `prepareBundleForPi`, `runtime-pi/entrypoint.ts`, and all apps (`apps/api/routes/runs.ts` `buildRunnerBundle`, `apps/cli/commands/run.ts`) migrated from the legacy `LoadedBundle` surface to spec `Bundle`. `providerPrefix` option dropped across Sidecar / Local / Remote resolvers (each provider is its own package now).
- **Three ingestion paths**: `readBundleFromBuffer` (`.afps-bundle`), `buildBundleFromAfps` (`.afps` single-package → Bundle-of-1), `buildBundleFromCatalog` (in-memory). Any other ingestion shape is gone.
- **`canonicalBundleDigest(bundle: Bundle)`** — single signature, takes a `Bundle` directly. **Sig semantics now bind the full Merkle root**: the digest is derived from `Bundle.integrity` (recomputed as if `signature.sig` were absent) and emitted as UTF-8 canonical JSON `{ bundleFormatVersion, root, integrity }`. A tampered byte in ANY file of ANY package invalidates the signature — previously only root-package files were covered. Callers no longer maintain their own root-files flatteners. Breaking: bundles signed by pre-#247 runtimes need to be re-signed. No existing signed bundles in production at `0.0.0`, so no migration action required.
- **CLI commands** (`sign`, `verify`, `inspect`, `render`, `run`) use `readBundleFromBuffer`; `sign` rebuilds the bundle via `writeBundleToBuffer` after injecting `signature.sig`.
- **Signature read** (`readBundleSignature(bundle: Bundle)`) reads `signature.sig` from the root `BundlePackage`.

### Removed — legacy single-package surface

- `LoadedBundle` type, `loadBundleFromBuffer` / `loadBundleFromFile`, `BundleLoadError` (`src/bundle/loader.ts`).
- `bundleToLoadedBundle`, `loadedBundleToBundle`, `loadAnyBundleFromBuffer`, `loadAnyBundleFromFile`, `bundleOfOneFromAfps` migration bridges (`src/bundle/bridge.ts`).
- `validateAfpsManifest` over flat projection (`src/bundle/validator.ts`) — `validateBundle` over spec `Bundle` supersedes it.
- `canonicalBundleDigest(files: Record<string, Uint8Array>, exclude?)` legacy signature — replaced by `canonicalBundleDigest(bundle: Bundle)`.

### Dependencies

- Added `semver ^7.7.1` to support range + dist-tag resolution in catalogs.

## [0.0.0] — 2026-04-20

Initial placeholder release to claim the npm name `@appstrate/afps-runtime`.
No functional code — package skeleton only.

### Added

- Package skeleton (Phase 0 of extraction plan).
- Apache-2.0 license + NOTICE with MIT attributions for the Pi Coding Agent SDK.
- Publish workflow reserved for tag `afps-runtime@X.Y.Z`.
