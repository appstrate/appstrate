# @appstrate/connect

OAuth2/PKCE, token refresh, credential-proxy primitives, and encrypted credential storage for AFPS integration connections.

## Exports

From `@appstrate/connect`:

| Symbol                                                                 | Description                                               |
| ---------------------------------------------------------------------- | --------------------------------------------------------- |
| `encrypt` / `decrypt`                                                  | AES-256-GCM versioned-envelope string crypto              |
| `encryptCredentials` / `decryptCredentials`                            | Object ⇄ encrypted-string helpers                         |
| `encryptCredentialEnvelope`                                            | Writes the structured `{ outputs, inputs }` envelope      |
| `decryptCredentialsToStringMap` / `decryptCredentialInputsToStringMap` | Read that envelope's `outputs` or `inputs`                |
| `initiateIntegrationOAuth` / `handleIntegrationOAuthCallback`          | OAuth2 + PKCE connect flow for integration auths          |
| `performRefreshTokenExchange` / `performTokenRequest`                  | OAuth2 token requests (`RefreshError` on failure)         |
| `resolveOAuthEndpoints`                                                | Endpoint discovery (RFC 8414 / OIDC)                      |
| `discoverProtectedResourceMetadata` / `registerDynamicClient`          | RFC 9728 discovery and RFC 7591 client registration       |
| `resolveAfpsHttpDelivery` / `buildProxyCredentialsPayload`             | `delivery.http` planning and the credential-proxy payload |
| `applyHttpDelivery`                                                    | Credential injection of the platform's credential proxy   |
| `mintConnectSession` / `verifyConnectSession`                          | Signed tokens of the hosted connect page                  |

Subpaths, for what the barrel does not carry:

| Subpath                                               | Content                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------- |
| `./connect`                                           | The `connect.login` engine (`runLogin`, `renderTokenGrant`)             |
| `./integration-mitm-planner`                          | `planMitmAction`, the pure per-integration MITM strip/inject planner    |
| `./proxy-ca-planner`                                  | `planCaBundle`, the run's CA for the MITM listener                      |
| `./proxy-primitives`                                  | The credential proxy's injection and header primitives                  |
| `./llm-request-headers`, `./platform-request-headers` | Which request headers a proxy forwards upstream                         |
| `./integration-credentials`, `./afps-delivery`        | Credential resolution and delivery planning without the encryption code |

See `package.json` `exports` and `src/index.ts` for the authoritative surface.

## Auth modes

The auth types of AFPS §7.2. How a value reaches the upstream is declared
separately, in the manifest's `delivery` block.

- **oauth2** — OAuth 2.0 with PKCE, automatic token refresh
- **api_key** — A single key
- **basic** — Username and password
- **mtls** — Client-certificate authentication
- **custom** — Multi-field credential schema rendered as a form

Both the initial token exchange (`handleIntegrationOAuthCallback`) and the refresh flow
(`performRefreshTokenExchange`) read the token endpoint response through the single reader
`readTokenResponse`, which classifies every failure with `classifyTokenErrorBody` (reached via
`parseTokenErrorResponse` for non-2xx responses) so revocation handling stays symmetric per
RFC 6749 §5.2.

| Error class          | Triggered by                           |
| -------------------- | -------------------------------------- |
| `OAuthCallbackError` | initial token exchange (callback path) |
| `RefreshError`       | token refresh (already-connected path) |

Both carry a `kind`, which callers must treat differently:

| `kind`            | Token endpoint answer                                            | What it means                                 |
| ----------------- | ---------------------------------------------------------------- | --------------------------------------------- |
| `revoked`         | `invalid_grant`                                                  | The code or refresh token is dead: reconnect  |
| `client_rejected` | `invalid_client`, `unauthorized_client`                          | Fix the client registration; the grant stands |
| `misconfigured`   | `invalid_scope`, `invalid_target`, `unsupported_grant_type`      | A manifest or client defect                   |
| `transient`       | anything else (network, 5xx, non-JSON body, unknown error codes) | The credential may still be valid             |

The error body is read on HTTP 400, 401, or a 2xx without `access_token`; every
other status is `transient`. `OAuthCallbackError` adds three kinds of its own:
`client_unavailable`, `issuer_mismatch` and `client_server_changed`.

`parseTokenResponse` returns `scopesGranted` as the provider echoed it (or the
requested set when the response omits `scope`), and the integration callback
result carries `scopesRequested` from the signed state. The comparison is left
to the platform: a shortfall is only meaningful after expanding the grant
through the manifest's `scope_catalog[].implies` aliases (Google echoes `email`
as `https://www.googleapis.com/auth/userinfo.email`), which this package does
not see.

## Credential encryption — versioned envelope

Stored credentials use AES-256-GCM wrapped in a versioned envelope:

```
v1:<kid>:<base64(iv|authTag|ciphertext)>
```

`decrypt()` requires the `v1:` prefix and throws otherwise — there is no
unversioned/raw blob path. The `kid` embedded in the envelope drives a
**direct** key lookup against the in-process keyring (active + retired keys);
there is no multi-key probe. A wrong key cannot pass AES-GCM tag verification
(~2^-128), so a mislabelled kid fails closed rather than silently decrypting.

### Structured credential envelope (v2)

The decrypted **plaintext** is itself versioned (independently of the `v1:`
crypto envelope). `encryptCredentialEnvelope` writes a tagged
`{ v: 2, outputs, inputs }` JSON object:

- `outputs` — the ONLY injectables. `delivery.{http,env,files}` may reference
  these and nothing else.
- `inputs` — bootstrap login secrets, persisted solely to re-bootstrap an
  expired session. Read ONLY by the connect-login path; never by the credential
  injection path nor the agent. Omitted when empty.

`decryptCredentialEnvelope` throws on any other plaintext — an untagged flat
blob included; there is no legacy read path.

### Key rotation

The `kid` lets the keyring hold retired keys (`CONNECTION_ENCRYPTION_KEYS`,
decrypt-only) beside the active one, so rotation needs no downtime. Procedure,
including the re-encryption of every encrypted column
(`scripts/rekey-encrypted-columns.ts`) before a retired key is dropped:
[`docs/ENV.md` § "Rotating `CONNECTION_ENCRYPTION_KEY`"](../../docs/ENV.md#rotating-connection_encryption_key).

Decryption fails two ways: `UnknownKeyIdError` (the blob's kid is not in the
keyring — operator configuration, fixed by restoring the key) and
`CredentialDecryptError` (the blob itself is unreadable). Callers must not
treat the first as a dead credential.

## Dependencies

- `@appstrate/env` — `CONNECTION_ENCRYPTION_KEY` (+ optional rotation envs) for credential encryption
- `@appstrate/core`, `@appstrate/afps-runtime`, `@appstrate/afps-shared` — manifest types, delivery rules, SSRF-guarded fetch
