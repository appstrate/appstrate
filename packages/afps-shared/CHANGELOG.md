# Changelog

All notable changes to `@appstrate/afps-shared` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This package is `0.x`, so the MINOR position carries breaking changes: a
consumer's `^0.6.0` does not accept `0.7.0`. Every consumer range must be
raised by hand, and this package must reach npm BEFORE any release of a
consumer that raises its range — `scripts/verify-package-resolves.ts` installs
the real tarball outside the monorepo, so an unpublished leaf fails the
consumer's publish rather than the first user's `npm install`.

## [Unreleased]

### Added

- `guardedFetch`'s `returnRedirect` also receives the method the hop would be sent with (after
  the 301/302/303 rewrite to `GET`), so a caller can leave such a redirect unfollowed (#2744).
- **`mcpNamespaceSlot(requested, held)`** (`mcp-naming`): the namespace a run's host gives an
  upstream registered under `requested` (its integration id), given the namespaces earlier
  registrations hold: the one the id already holds, so its other connections and its `api_call`
  share it, else its normalised form with the first free `_2`…`_999` suffix. The sidecar's
  `McpHost` and a run hosted in the API process allocate through it, so both expose the same
  tool names for the same plan.
- **`parseUpstreamProxyUrl(raw)`** (`upstream-proxy`): parses the instance's upstream egress
  proxy (`PROXY_URL`, `http://[user:pass@]host[:port]` only) into its host, port, origin and
  `Basic` `Proxy-Authorization` (the `UpstreamProxy` type), or a refusal reason that never
  quotes the value. The platform's env schema and the sidecar apply this one rule.
  `upstreamProxyAddress(proxy)` gives its `host:port`, IPv6 bracketed.
- `TEXT_SHAPED_MEDIA_TYPES` (`mime`) gains `application/x-sql`, the type a `.sql` name maps to: such
  a file or response body is read as text (#2748).
- **A credential in the query** (`./delivery-http`): `HttpDeliveryPlacement` (`"header" | "query"`) and
  `httpDeliveryTarget` say where `delivery.http` puts a credential. `QueryCredential` is one to send as
  a parameter, `{ name, value }`: `withQueryParameter` writes the pair on a URL,
  `withoutQueryCredential` removes it, `maskQueryCredential` replaces its value by
  `QUERY_CREDENTIAL_PLACEHOLDER` (`REDACTED`) in a text that repeats it (`queryCredentialMask`
  compiles that once for several texts), and `overridesQueryParameter` says whether a URL gives a
  parameter a value of its own, the placeholder not being one. `assertEncodableParameter`
  throws `UnencodableParameterError` on a pair percent-encoding cannot write; that error and
  `InvalidHeaderValueError` extend `UnsendableValueError`. (#2867)
- **`queryCredential`**, an option of `guardedFetchChain` and `guardedFetch` (`./guarded-fetch`): a
  `QueryCredential` written on each hop's request for as long as the credential headers are kept. The
  URLs the callbacks receive, and `finalUrl`, do not hold it. (#2867)

### Changed

- **BREAKING: `HttpDeliveryConfig`** (`./delivery-http`) names a placement and a name:
  `{ in?, name?, prefix?, valueFrom?, allowServerOverride? }`. `headerName` is `name` and
  `headerPrefix` is `prefix`, in what `projectHttpDeliveryConfig` returns and in
  `AUTH_TYPE_HTTP_DEFAULTS` too; `in`, here and in `AfpsHttpDelivery`, is `"header"` or `"query"`.
  (#2867)

## [0.14.1] — 2026-11-24

- `integrationNamespaces` in `./mcp-naming` allocates deterministic namespaces for a space catalogue, including repeated connection bindings.

## [0.14.0] — 2026-11-18

### Added

- **`readDeclaredOutputSchema(manifest)`** (`output-schema`): a manifest's `output.schema`
  when it is a non-empty object, `undefined` otherwise. It is the single reading of "this
  agent declares an output schema", shared by the runner (`output` tool), the platform
  prompt (`## Output Format`) and the platform's output validation at finalize (#2197).
- **`hasUserinfo(url)`** (`connection-variables`): whether a URL's authority carries userinfo, even
  empty (`https://@host`), judged as WHATWG parses it. The credential proxy refuses such a target
  (#2222).
- **`normalizeSkillMd(content, name)`** (`companion-files`): points a `SKILL.md` frontmatter
  `name` at `name` by rewriting only that line (or prepending it), every other byte as
  authored. The MCP Skills extension and `appstrate code sync` share it (#2175).
- **`setSkillMdVersion(content, version)`** (`companion-files`): points a `SKILL.md`
  frontmatter `metadata.version` at `version`, or removes it for `null`, and leaves the
  content untouched when it already holds that value. The MCP Skills extension writes a
  skill's published version there (#2175).
- **`SkillFrontmatter.fields`**: `parseSkillFrontmatter` returns the parsed frontmatter
  mapping with every key as authored (`{}` when the block is absent or invalid), so the MCP
  Skills extension serves a skill's `frontmatter` from the same parser as its `name` (#2175).
- **`GuardedFetchOptions.returnRedirect`**: `(url, hop) => boolean`. It is called for each
  redirect hop before `validateHop`, DNS resolution or any request. Returning `true` ends the
  chain and returns the 3xx unfollowed. (#2154)

### Fixed

- **`urlTemplateAuthority`** ends the authority at a backslash: WHATWG reads `\` as a
  path delimiter for http(s), so a target such as `https://a.com\@evil.com/` yields
  `https://a.com` instead of `https://a.com\@evil.com` (#2063).

## [0.13.0] — 2026-10-12

Shipped before `@appstrate/core` 16.0.0, which requires `^0.13.0`.

### Added

- **`CompanionFileViolation.position`** and **`SkillFrontmatter.position`**: on a
  `SKILL_INVALID_FRONTMATTER` caused by a YAML syntax error, where the parser stopped —
  `{ line, column }`, 1-based, in SKILL.md's own lines (the opening `---` is line 1).
  Consumers no longer read the position out of the English message.
- **`jsonText`** (`./json-text`): a string passes through, any other JSON
  value is `JSON.stringify`-ed — the one rule for rendering a JSON value as
  text. Its parameter is `NonNullable<unknown> | null`: `undefined` does not
  typecheck. **`jsonTextMap`** applies it to each value of a bag, a `null` or
  `undefined` one left out.
  (#1896, #1913)
- **`parseTokenUsage`** (`./token-usage`): the one `TokenUsage` rule, returning
  `{ usage, tiersDropped }`. `usage` is null when the value is not an object or
  a counter fails `isTokenCount`; keys other than the four counters and `tiers`
  are dropped; bands failing `isTokenUsageTiers` are dropped and flagged with
  `tiersDropped`. (#1846)
- **`isLoopbackHost`** (`./ssrf`): whether a host, in any form `isBlockedHost`
  parses, is treated as this machine (loopback, `0.0.0.0/8`, `::`,
  `localhost`, `*.localhost`, or an IPv6 address embedding one of those
  IPv4s); an unparseable host counts as loopback. Both predicates share one
  classifier, so `isBlockedHost` is unchanged. (#1819)
- **`GuardedFetchOptions.blockedHost`** (`./guarded-fetch`): a predicate that
  replaces the host blocklist on both the literal and the resolved-address
  layer of every hop, keeping resolution and the address pin (`allowHost`
  skips both). (#1819)
- **`parseEgressAllowInternalHosts`** (`./ssrf`): the one parser of
  `EGRESS_ALLOW_INTERNAL_HOSTS`, returning `{ hosts, invalid }`. Entries are
  comma-separated, trimmed and lowercased; empty items are skipped. A bare
  hostname or dotted IPv4 already in normalized form is kept; any other entry
  (a URL, path, port, wildcard, userinfo, whitespace, trailing dot,
  non-canonical form, or an IPv6 literal, refused because the per-run bridge
  is IPv4-only) is reported in `invalid`. The result type is
  `EgressAllowlistParse`. Hosts match `URL.hostname`
  exactly. (#1912)

- **`./request-template`**: what the `{{name}}` request substitution
  (`@appstrate/afps-runtime`) and `loginBlockIssues` share. `PLACEHOLDER` and
  `placeholderKeys` (the grammar), `headerNamed`, `urlTemplateAuthority`
  (what precedes a URL template's path), and `placeholderBodyEncoding`: how a
  text body's values are encoded under a `Content-Type` (`BodyEncoding`:
  `json`, `form`, `xml`, `multipart` with its boundary, `text` for
  `text/plain`), or the issue when it has no encoder or holds a placeholder
  itself. (#1915)

### Changed

- **BREAKING: `loginBlockIssues`** (`./runtime-expression`) reports a
  `request.body` holding a `{{name}}` whose `Content-Type` header, else
  `content_type`, `placeholderBodyEncoding` refuses (absent, no encoder, or
  holding a `{{name}}`), and a header name written twice in different case.
  `LoginBlockView.request` reads `content_type`. (#1915)
- **BREAKING: `isTokenCount`** (`./token-usage`) accepts only a non-negative
  safe integer (was any finite non-negative number), the `integer` the AFPS
  spec and the `llm_usage` columns declare. `isTokenUsageTiers` follows: a band
  with a fractional counter is malformed. (#1846)

## [0.12.1] — 2026-10-09

### Added

- **`TokenUsage.tiers`** (`./token-usage`) and **`TokenUsageTier`**: usage
  summed over several requests carries, per price-tier threshold, the tokens of
  the requests priced at that tier (a subset of the totals), so the sum can be
  priced exactly. Optional; absent when no request reached a tier. (#1552)
- **`isTokenUsageTiers`**: the one validation rule for `tiers` — at most
  `MAX_TOKEN_USAGE_TIERS` bands, strict keys (`input_tokens_above` and the four
  counters), a positive integer `input_tokens_above` unique across bands, and
  counters finite and non-negative (`isTokenCount`). Shared by core's
  `tokenUsageSchema` and the AFPS event guard.
- **`MAX_TOKEN_USAGE_TIERS`** (16): the band cap.
- **`isTokenCount`**: a finite, non-negative counter — the rule for every
  `usage` counter, top-level and in a band.
- **`TOKEN_USAGE_COUNTERS`**: the four counters, declared once; `TokenUsage`
  and `TokenUsageTier` are typed from it.

## [0.12.0] — 2026-10-08

Breaking (0.x minor): `parseUrlFormPattern` and `unrenderableAuthorizedUriFields`
return a `root` with each field.

### Added

- **`./connection-variables`** (AFPS §7.12): `VARIABLE_REF`, `variableRefs`,
  `isVariableTemplate`, `parseUrlTemplate`, `HOST_LABEL`, `renderUrlVariable` /
  `renderHostVariable` (one variable under its form's value rule), and
  `renderUrlTemplate` / `unrenderableUrlTemplateVariables` (each blamed
  variable with the form it must take, `EXPECTED_URL_VALUE` / `EXPECTED_HOST_VALUE`),
  which render a URL-valued field (`source.remote.url`, an oauth2 `issuer`) for one connection. URL form: the value is an absolute `http`/`https` URL with a host
  and no userinfo, query, fragment or `*`; it renders as its serialization, or
  as its origin and path, every trailing `/` removed, then the template's path.
  Host form: `.`-separated labels of 1 to 63 letters, digits and `-`, none
  starting or ending with `-`, lowercased, the rendered host at most 253
  characters. A value without any `{$…}` renders as itself.
- **`{$variable.<name>}` in value templates** (`./credential-template`):
  `unsupportedTemplateExpressions` accepts it, `renderCredentialTemplate`
  substitutes `opts.variables`, and `substituteCredentialRefs` takes the
  connection's variables as an optional third argument, rendering both roots
  in one pass (a variable missing from it renders empty). `TEMPLATE_REF`
  matches either reference.
- **`{$variable.<name>}` in `authorized_uris`** (`./authorized-uris`):
  `renderAuthorizedUris` / `unrenderableAuthorizedUriFields` take the
  connection's variables. A variable entry renders in the URL form under the
  URL-form rules, or fills the host of the authority form (alone or ahead of
  literal labels, before an optional literal port) under the host-form rules;
  any other entry carrying a variable is dropped. `isHostUnboundedUriPattern`
  bounds a variable placeholder like a credential one.
- **`isSelectorOutput`**, **`isJwtOutput`**, **`isJsonNumber`** and
  **`SimpleOperand`** (`./runtime-expression`): the type guard of a Selector
  Object output (a non-string output with no `from`) and the jwt-extractor test,
  shared by the import rule and the login engine; the JSON number test (RFC 8259
  §6); one parsed side of a `simple` criterion. (#1773)

### Changed

- **BREAKING: `parseUrlFormPattern`** returns `{ root, field, suffix }` and
  **`UnrenderableUriField`** gains `root` (`"credential" | "variable"`, exported
  as `TemplateRoot`), so a caller tells a credential field from a variable of
  the same name.
- **BREAKING: `simpleCriterionOperands`** (`./runtime-expression`) returns two
  `SimpleOperand`s (a `ResponseExpression`, or a literal value) and accepts only
  one `<expr> == <operand>` comparison: exactly one `==`; no other `=`, `!`, `<`,
  `>`, `&&`, `||`, `(`, `)` outside a quoted literal; each side a response
  expression `parseResponseExpression` accepts or a literal, at least one side an
  expression. A literal is a JSON number
  (`-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`; `+5`, `.5`, `5.`, `01`, `0x10`
  are refused), `true`, `false`, `null`, a single-quoted string (`''` is a
  quote, unescaped in the value), or a double-quoted string holding no double
  quote. Any other condition is `null`; it used to return the raw sides of the
  first `==`. (#1773)
- **BREAKING: `loginBlockIssues` refuses more** (`./runtime-expression`): a
  `simple` criterion `simpleCriterionOperands` rejects; a criterion `type` other
  than `simple`, `jsonpath`, `regex`; a selector `type` other than `jsonpath`,
  `jsonpointer`; an extractor (`from`) carrying a Selector field (`context`,
  `selector`, `type`); a `jsonpath` criterion or selector outside the
  `./jsonpath` subset; a `regex` criterion or extractor pattern that does not
  compile, or an extractor whose `group` (default 1) the pattern does not
  capture; a `jsonpointer` selector or jwt `path` that is not an RFC 6901
  pointer; an output named `__proto__`. It reads a block the AFPS schema
  accepted. (#1773)
- **BREAKING: `parseResponseExpression`** (`./runtime-expression`) requires an
  RFC 6901 pointer after `$response.body#`: a `~` not followed by `0` or `1`
  (`$response.body#/a~x`), which it used to accept, is `null`. (#1773)

## [0.11.0] — 2026-10-08

Breaking (0.x minor). Publish before any `@appstrate/core` that imports the new
subpath (core raises its range to `^0.11.0`).

### Added

- **`./authorized-uris`**: the `authorized_uris` rules in one module —
  `AuthorizedUriPattern`, `parseAuthorizedUriPattern`, `canonicalUrl`,
  `parseUrlFormPattern`, `isHostUnboundedUriPattern`, `renderAuthorizedUris`,
  `unrenderableAuthorizedUriFields`, `UnrenderableUriField`, and the matcher
  and egress policy formerly in `@appstrate/afps-runtime`
  (`matchesAuthorizedUriSpec`, `hostLiterallyAllowlisted`,
  `compileEgressPolicy`, `EgressPolicy`). (#1763)
- **`wildcardMatchStaysWithinBound(pattern, targetHost)`**
  (`./authorized-uris`): the run-time half of the host bound. An authority
  `*` spans dots, so an entry matches hosts below a deeper public suffix
  (`https://*.amazonaws.com/**` matches `sqs.us-east-1.amazonaws.com`); this
  is true only when the target's registrable domain (Public Suffix List,
  ICANN and private sections) lies inside the literal labels right of the
  entry's last wildcard. Always true for an entry whose host holds no
  wildcard (a literal, a `{$credential.<field>}` host, the URL form); false
  for an IP target. (#1656)
- **`substituteCredentialRefs`** (`./credential-template`): each
  `{$credential.<field>}` to its value, a missing or inherited field empty,
  any other `{$…}` left as is. (#1763)

### Changed

- **Breaking: `isHostUnboundedUriPattern` judges a wildcard host with the
  Public Suffix List** (ICANN and private sections): a wildcard is bounded
  only when it sits strictly under a registrable domain (eTLD+1) written
  literally in the entry, and a host one label below it keeps its registrable
  domain there. An entry that was accepted because its wildcard stayed out of
  the host's last two labels is now refused when those labels are a public
  suffix (`https://*.co.uk/**`, `https://*.github.io/**`,
  `https://*.vercel.app/**`) or when the list makes the children of the
  suffix public (`https://*.kawasaki.jp/**`). `https://*.example.com/**`,
  `https://*.example.co.uk/**` and `https://*.someone.github.io/**` stay
  bounded. A literal host, a `{$credential.<field>}` host and the URL form are
  judged as before, and so are IP literals and IPv4-shaped hosts. (#1656)
- **New runtime dependency: `tldts`** (MIT), which embeds the Public Suffix
  List. The package is no longer described as zero-dependency; it still has no
  internal one. (#1656)

### Removed

- **`AuthorizedUriPattern`**, **`parseAuthorizedUriPattern`**,
  **`canonicalUrl`**, **`parseUrlFormPattern`**,
  **`isHostUnboundedUriPattern`**, **`renderAuthorizedUris`**,
  **`unrenderableAuthorizedUriFields`** and **`UnrenderableUriField`** from
  `./credential-template`: import them from `./authorized-uris`. (#1763)

## [0.10.1] — 2026-10-07

### Security

- **`isBlockedHost` blocks every `*.localhost` name** (`foo.localhost`,
  case-insensitive, trailing dot included): RFC 6761 §6.3 makes them all
  loopback, so a host that was allowed is now refused. A name that only
  contains `localhost` (`localhost.example.com`) is unaffected.

## [0.10.0] — 2026-09-30

Breaking (0.x minor). Publish before any `@appstrate/core` that imports the new
exports (core raises its range to `^0.10.0`).

### Added

- **`GuardedFetchResult.credentialsForwarded`**: `false` once any hop
  stripped the sensitive headers, and it stays false even when the chain
  returns to the origin, so a caller can tell a response its credential never
  reached. (#1641)
- **`isHttpFieldValue`**, **`assertHttpFieldValue`** and
  **`InvalidHeaderValueError`** (`./delivery-http`): whether a string is an
  RFC 9110 field value (HTAB, SP, VCHAR, obs-text), and the error that names
  the header, never the value, when it is not. (#1641)
- **`parseAuthorizedUriPattern`**, **`AuthorizedUriPattern`** and
  **`canonicalUrl`** (`./credential-template`): the one reading of an
  `authorized_uris` entry, shared by the host-bound rule and the afps-runtime
  matcher, egress policy and literal-host pin. An entry is `path` (no
  `scheme://`), `any` (`scheme://**`), `url` (`scheme`, `authority` up to the
  first `/`, `host`, `rest`) or `malformed`: an authority that is empty, is
  not spelled as WHATWG serialises it (only case and a default port may
  differ), or holds `%`, `\`, `@`, `?`, `#`, whitespace, a control or
  non-ASCII character. The host is a bracketed IPv6 literal, else what
  precedes the first `:`. `canonicalUrl` re-serialises a URL through WHATWG
  without userinfo or fragment (`undefined` when it does not parse). (#1641)
- **`isHostUnboundedUriPattern`** (`./credential-template`): whether an
  `authorized_uris` entry leaves the host to the caller, on its
  `parseAuthorizedUriPattern` reading — malformed, no literal `scheme://`
  (`**://api.example.com/**`), an empty host, or a wildcard in either of the
  host's last two labels (`https://**`, `https://*.com./**`). A public suffix
  (`https://*.co.uk/**`) is not detected. (#1641)
- **`parseCredentialRef`**, **`templateExpressions`** and
  **`unsupportedTemplateExpressions`** (`./credential-template`): the field a
  lone `{$credential.<field>}` names, and a template's (unsupported) `{$…}`
  expressions. (#1641)
- **`injectsHttpCredential`** and **`AUTH_TYPE_HTTP_DEFAULTS`**
  (`./delivery-http`): whether an auth's HTTP delivery names a header the proxy
  fills with a credential, and the per-auth-type default table it reads, in
  the template grammar. It has `oauth2` (`Authorization`, `Bearer ` +
  `{$credential.access_token}`), `api_key` (`X-Api-Key`,
  `{$credential.api_key}`) and `basic` (`Authorization`, `Basic ` + base64 of
  `{$credential.username}:{$credential.password}`) only. (#1641)
- **`./runtime-expression`**: `parseResponseExpression` — the Arazzo response
  expressions a `connect.login` block may use — and `simpleCriterionOperands`
  and `loginBlockIssues` (with `LoginBlockView`, `LoginBlockIssue`): the one rule
  of which `connect.login` expressions are evaluable, shared by the login
  engine and import validation. (#1641)
- **`guardedFetchChain`** and **`GuardedFetchResult`** (`./guarded-fetch`):
  `guardedFetch` that also returns the terminal logical URL and the number of
  redirects followed. `GuardedFetchOptions` gains `forwardCredentials` (a
  cross-origin hop it approves keeps the credential headers, Cookie and body;
  never an https→http hop) and `followRedirects: false`;
  `SsrfBlockedError.hop` names the refused hop. (#1641)

### Changed

- **BREAKING: `renderCredentialTemplate` throws on anything but
  `{$credential.<field>}`**: any other `{$…}` expression in the template is
  an `Error`, never sent as text. It no
  longer reads inherited properties. (#1641)
- **BREAKING: `projectHttpDeliveryConfig` carries `value` verbatim** as
  `valueFrom: { template, encoding? }` in the `{$credential.<field>}`
  grammar; no bare-field lowering, no `{{field}}` rewrite. (#1641)
- **BREAKING: `HttpDeliveryConfig.valueFrom` is `{ template, encoding? }`
  only**. (#1641)
- The guarded-fetch transport receives the URL as a string. (#1641)

### Security

- **`isBlockedHost` judges an IPv4 address embedded in IPv6 as that IPv4 for
  every translation prefix**: IPv4-compatible `::/96`, IPv4-mapped
  `::ffff:0:0/96`, NAT64 `64:ff9b::/96` (RFC 6052) and 6to4 `2002::/16`
  (RFC 3056). The local-use NAT64 prefix `64:ff9b:1::/48` (RFC 8215) is
  blocked whole, and an IPv6 literal that does not expand to eight groups is
  blocked. (#1641)
- **`isBlockedHost` judges the SIIT IPv4-translated form `::ffff:0:0:0/96`
  (RFC 2765) as its IPv4, and blocks deprecated site-local `fec0::/10` and
  multicast `ff00::/8`.** (#1641)

## [0.9.2] — 2026-09-30

Additive only. Publish before any `@appstrate/core` that imports
`parseUrlFormPattern` (core raises its range to `^0.9.2`).

### Added

- **`GuardedFetchOptions.cookies`** — optional per-hop cookie state for
  `guardedFetch`: `capture(url, setCookies)` receives every hop's `Set-Cookie`,
  and each hop's `Cookie` is `header(url, base)`, where `base` is the caller's
  `Cookie` header until a cross-origin hop strips it, then `null`. Both get the
  logical URL, never the pinned one. A session an upstream rotates on a
  redirect response now reaches the next hop. Without the option nothing changes.
- **URL-form `authorized_uris` in `renderAuthorizedUris`** (`./credential-template`,
  issue #1627) — a pattern that is exactly one `{$credential.<field>}` at index 0,
  followed by nothing or a placeholder-free `/` suffix (`{$credential.site_url}/**`),
  renders the field as a whole URL: it must parse as an absolute `http:`/`https:`
  URL with a host, no userinfo, no `#`, no empty `?` and no `*`; it renders as
  origin + path (a bare entry keeps the exact path; before a suffix one
  trailing `/` is dropped), then the suffix. A query string is kept for a bare
  entry only (`{$credential.webhook_url}` — Google Chat, Power Automate), which
  is an exact match the query cannot widen; before a suffix it drops the entry.
  Any other value drops the entry. New export `parseUrlFormPattern(pattern)`
  splits such a pattern into `{ field, suffix }` (`null` otherwise).
  Authority-form patterns are unchanged.
- **`unrenderableAuthorizedUriFields(patterns, fields)`** (`./credential-template`,
  issue #1627) — the fields whose value would make `renderAuthorizedUris` drop an
  entry, once per field, each with the form it must take (`{ field, expected }`,
  never the value), so a connection can be refused when it is written.

## [0.9.1] — 2026-09-24

Additive only. `@appstrate/core` declares `^0.9.1`, so tag `afps-shared@0.9.1`
on the squash commit right after merge (`docs/deployment/RELEASING_CORE.md` §1).

### Added

- **`credentialTemplateRefs`** and **`renderAuthorizedUris`**
  (`./credential-template`) — the field names a `{$credential.<field>}`
  template references (in order, deduplicated), and the per-connection render
  of `authorized_uris`: an untemplated pattern passes unchanged; a templated
  one is dropped when any referenced field is missing, empty, outside
  `[A-Za-z0-9.-]` or made only of dots, so a value cannot add a wildcard, a
  separator or another host (`@appstrate/core` confines placeholders to the
  host and port). An empty result means deny-all.

## [0.9.0]

Not additive: `normaliseMcpToolBody` changes behaviour (see Changed), which the
0.x convention makes a minor bump.

### Added

- **`./jsonpath`** — `parseJsonPath`, `evaluateJsonPath` and
  `JsonPathSyntaxError`: the one JSONPath dialect of integration manifests,
  moved out of `@appstrate/connect`'s login engine so `identity_claims` reads
  paths with the same evaluator. The single-value RFC 9535 subset `$`,
  `.name` (member-name-shorthand: a letter, `_` or non-ASCII character, then
  also digits), `['name']` / `["name"]` (RFC 9535 string literals and escapes),
  `[0]` / `[-1]` (RFC 9535 `int`: no leading zero, no `-0`; negative counts
  from the end). A path outside it throws `JsonPathSyntaxError` with the
  offset — including a union (`['a','b']`), a wildcard, a filter, a slice and a
  `.name` starting with a digit (write `[0]`); a valid path that selects nothing
  returns `undefined`. A member selects only an object's own property, an index
  only an array element.

- **`isValidMcpToolName`**, **`allocateMcpToolName`** and **`fnv1a64Hex`**
  (`./mcp-naming`) — the exposed-name grammar (`{namespace}__{body}`, body in
  `[A-Za-z0-9_-]+`, at most `MCP_TOOL_NAME_MAX_LENGTH`), the allocator that
  truncates and hash-suffixes a name that is too long or taken (one salted
  re-hash when the hashed name is taken too, then it throws), and the digest
  it uses. When two upstream names normalise to the same body, the first one
  registered keeps the plain name.

### Changed

- **BREAKING: `normaliseMcpToolBody`** (`./mcp-naming`) maps only the
  characters LLM providers reject in a tool name to `_`, one per code point.
  It no longer lowercases, collapses runs, trims underscores or drops an
  upstream `ns__` prefix (`drive__api.upload` now yields `drive__api_upload`,
  not `api_upload`).

## [0.8.0] — 2026-09-03

Additive only: no existing export changes behaviour, so a 0.7.0 consumer that
upgrades and calls nothing new sees no difference. The minor bump is the 0.x
convention for new API, not a break.

### Added

- **`checkSkillMarkdown(content)`** (`./companion-files`) — the PRODUCER-side
  AFPS §3.3 gate. Returns the first violation of: frontmatter `name` present →
  `name` conforming to the [Agent Skills
  specification](https://agentskills.io/specification) (1-64 code points of
  lowercase `a-z`, `0-9` and `-`, no leading, trailing or consecutive hyphen) →
  `description` present → `description` at most 1024 code points. Three new
  `CompanionViolationReason` values carry the new outcomes:
  `SKILL_INVALID_FRONTMATTER_NAME`, `SKILL_MISSING_FRONTMATTER_DESCRIPTION`,
  `SKILL_INVALID_FRONTMATTER_DESCRIPTION`.

  **It is deliberately NOT part of `checkCompanionFiles`, whose behaviour is
  byte-for-byte unchanged** — including its private `hasFrontmatterName` probe,
  which is NOT routed through the new parser. That function also runs on the
  LOADER side, over already-published immutable bundles, and published
  artifacts exist whose frontmatter `yaml` cannot parse at all: 17 skills in
  production carry an unquoted `description: … : …`, which `yaml` refuses with
  "Nested mappings are not allowed in compact mappings". Routing the loader
  through the parser would stop every run of every agent depending on one of
  them, for a defect nobody can fix in an immutable artifact. Its acceptance
  set may therefore never shrink. Callers that WRITE skill content call
  `checkSkillMarkdown`; callers that LOAD a bundle keep calling
  `checkCompanionFiles`.

  **Containment: what the gate accepts is a SUBSET of what the loader
  accepts.** Each reading accepts documents the other refuses — `name:\n  triage`
  and `name : triage` are valid YAML the loader's substring probe cannot see,
  and accepting them would mint an IMMUTABLE version the run launcher then
  refuses to load. So `checkSkillMarkdown` ends by requiring `hasFrontmatterName`
  to agree, answering `SKILL_INVALID_FRONTMATTER_NAME` with `name must be
written inline on one line` when it does not. A table test asserts the
  invariant over every accepted form.

- **`parseSkillFrontmatter`** (`./companion-files`) — the one `SKILL.md`
  frontmatter reader. Returns `{ found, unterminated, error, name, description }`.
  `@appstrate/core`'s `extractSkillMeta` now reads through it rather than
  keeping a second copy of the same regexes, so the gate and the metadata the
  platform stores can no longer disagree about what a `SKILL.md` declares.

  **It parses with the `yaml` library (a new dependency, `^2.9.0`), because
  that is what the consumer does.** The runtime that loads a skill —
  `@earendil-works/pi-coding-agent`, `dist/utils/frontmatter.js` — normalises
  newlines, requires a leading `---`, cuts the block at the first `\n---` and
  hands the slice to `yaml`'s `parse`. This function mirrors that against the
  same library at the same major, so the gate cannot accept a document the
  consumer then fails to read. `uniqueKeys` and `strict` are passed explicitly
  so a future default change cannot loosen the gate in silence.

  A leading BOM is NOT stripped, because the runtime does not strip it either:
  Pi tests `startsWith("---")`, reads no frontmatter behind a byte-order mark
  and drops the skill. `checkSkillMarkdown` answers `SKILL_INVALID_FRONTMATTER`
  naming the BOM rather than rewriting the author's bytes. The companion export
  **`decodeSkillMarkdown(bytes)`** exists for the same reason: a default
  `TextDecoder` silently eats a BOM, so every write path that starts from
  stored or archived bytes decodes through it (`ignoreBOM: true`).

  Parity is exact for PARSING, not for the rules: Pi only WARNS on a spec
  violation and measures the description in UTF-16 units, while the bounds here
  follow the spec (characters, hence code points). The asymmetry is
  one-directional by design — stricter than the consumer, never looser.

- **`SKILL_INVALID_FRONTMATTER`** — a fifth `CompanionViolationReason`, for a
  block that cannot be read as `{ name, description }` at all: a YAML syntax
  error, a non-mapping document, a duplicate key, or a non-string field. The
  library's own message is included (`frontmatter is not valid YAML: …`). An
  empty or explicitly-null scalar is NOT this — `description:` and
  `description: null` both mean "not provided" and keep answering
  `SKILL_MISSING_FRONTMATTER_DESCRIPTION`.

- **`isValidSkillName`**, **`SKILL_NAME_MAX_LENGTH`** (`64`),
  **`SKILL_DESCRIPTION_MAX_LENGTH`** (`1024`) and the **`SkillFrontmatter`**
  type (`./companion-files`) — the naming rule and its bounds, exported so a
  caller can pre-validate a name instead of restating the regex. Both bounds
  count Unicode CODE POINTS, not UTF-16 units. This is a different namespace
  from a package id (`@scope/name` under `SLUG_PATTERN`, unbounded and
  `--`-tolerant): neither validator may be substituted for the other.

## [0.7.0]

`@appstrate/core` declared `^0.7.0` at HEAD; published as
`afps-shared@0.7.0`.

### Added

- **`DEFAULT_MAX_REDIRECTS`** (`./guarded-fetch`) — `10`, the default of
  `guardedFetch`'s `maxRedirects` and the single redirect budget in the
  codebase. It replaces two unrelated numbers that did the same job with no
  knowledge of each other: `maxRedirects ?? 5` here, and a hard-coded
  `MAX_REDIRECTS = 10` in `@appstrate/afps-runtime`'s credential-proxy
  follower.

- **`isMultipleFileField`** (`./file-field`) — an array whose `items` are a
  single file node. Derived from the same private single-file-node predicate as
  `isFileField`, so the two cannot disagree about the same array node.
  `@appstrate/core/form` carries a parallel copy of both rules and will be able
  to import them instead once this version is on npm and core's floor has
  moved — the reason the copy exists is that published `0.6.0` exports only
  `isFileField` from this subpath.

### Changed

- **`guardedFetch`'s default `maxRedirects` is 10, not 5** (`./guarded-fetch`).
  10 is the value with a reason: the credential proxy walks multi-step
  OAuth/CAS dances whose session cookie lands on an intermediate 302 (#473),
  and five hops does not always reach the end of one. Nothing is weakened by
  the raise — every hop is independently DNS-checked, allowlist-checked and
  credential-stripped, so the cap is a loop/DoS bound and not a trust
  boundary. Callers that want the old ceiling pass `maxRedirects: 5`.

- **`guardedFetch` follows the WHATWG 301/302 method rule**
  (`./guarded-fetch`) — a behaviour change, which is why this is a minor and
  not a patch. The downgrade clause read
  `(301 | 302) && method !== "HEAD" → GET`, so a 302'd `PUT`/`PATCH`/`DELETE`
  was re-issued as a bodyless `GET`: a request the caller never made, silently.
  WHATWG fetch (HTTP-redirect fetch step 11) and RFC 9110 §15.4.3 downgrade
  **POST only**; 303 still downgrades everything except GET/HEAD, and 307/308
  still preserve method and body. `GET` and `POST` callers — every current one
  in this repo — are unaffected. `@appstrate/afps-runtime`'s credential-proxy
  follower always had the conformant rule; this side did not, and the two
  disagreed about the same response.

- **`isFileField`** (`./file-field`) accepts an `unknown` node structurally,
  as before, and is now expressed as
  `isSingleFileNode(schema) || isMultipleFileField(schema)`. Every verdict is
  unchanged — `packages/core/test/form.test.ts` pins the whole table.

### Not exported, on purpose

- `isSingleFileNode`, `resolveItems` and `resolveType` are shared
  implementation detail of the two `./file-field` predicates and stay private.
  Exporting a name from this package is a semver commitment to out-of-tree
  consumers; these have no importer, and the module's own header argues that
  `@appstrate/core` must not reach for them.

## [0.6.0] and earlier

Not recorded here — this file starts at 0.7.0. `git log packages/afps-shared`
is the history for anything older.
