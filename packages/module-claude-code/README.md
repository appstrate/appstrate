# @appstrate/module-claude-code

This module lets users connect a **Claude Pro, Max or Team** subscription and run agents and chat with
it. It adds one OAuth model provider, `claude-code`, which uses the Claude Code client id. It is
opt-in.

## Why it is a separate module

Anthropic's [Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms) forbid using
subscription OAuth tokens with third-party products, tools or services, agent SDKs included. The
platform therefore ships **no** Anthropic OAuth provider by default. An operator who has reviewed the
terms enables this module deliberately. See
[`docs/architecture/SUBSCRIPTION_COMPLIANCE.md`](../../docs/architecture/SUBSCRIPTION_COMPLIANCE.md).

To use Anthropic with an API key, use the `anthropic` provider of `core-providers` instead.

## Enable it

Append the specifier to `MODULES`:

```
MODULES=oidc,webhooks,mcp,core-providers,@appstrate/module-chat,@appstrate/module-claude-code
```

The module is a workspace package, so there is nothing else to install. Nothing else is configured on
the platform side.

Without it, the platform has no `claude-code` provider: no screen and no traffic. The provider id,
the OAuth client and the wire format all live in this package.

## What it contributes

One `ModelProviderDefinition`: `providerId: "claude-code"`, `apiShape: "anthropic-messages"`, the
OAuth client id and the token refresh URL on `platform.claude.com`. It has no database tables, routes
or workers. The credential is stored in the core `model_provider_credentials` table.

**The platform never calls Anthropic to test a credential or to list models.**

- `validateCredential` checks offline that the token is present and unexpired. Anthropic tokens are
  not JWTs, so there is no identity to read from them.
- The models offered are Pi's `anthropic` records, resolved on every read. A Pi upgrade therefore
  updates existing connections.

Whether your plan serves a model is only known at the first run.

## Runs and chat

Runs and chat use the same Pi engine (`@earendil-works/pi-coding-agent`). Pi's SDK
(`@earendil-works/pi-ai`) builds the Anthropic OAuth request from the token, `oauth-2025-04-20` beta
header included. The platform only supplies the token: it forges nothing and changes no
`anthropic-beta` header.

## Connecting a subscription

The sign-in must run on the user's machine, because Anthropic only redirects to a loopback address.
The dashboard gives a command to paste:

```
npx @appstrate/connect-helper@<range> <token>
```

The helper listens on `127.0.0.1:53692`, completes the PKCE flow and sends the credential to the
platform. The range is the one this platform speaks (`CONNECT_HELPER_PACKAGE` in
`apps/api/src/lib/connect-helper.ts`).

[`@appstrate/connect-helper`](https://www.npmjs.com/package/@appstrate/connect-helper) is a public
npm package. Its source is in a separate private repository, `appstrate/connect-helper`.

## Writing another OAuth provider

This module and [`@appstrate/module-codex`](../module-codex/README.md) are the two examples. Declare a
`ModelProviderDefinition` with `authMode: "oauth2"`. Add `hooks` when you need to read an identity
claim from the token (Codex does, Claude Code does not) or check the credential.

There is no fingerprint-forging mechanism: Pi builds each provider's subscription request from the
token. The helper lists each provider by `providerId` in its `MODEL_PROVIDERS` table, so a new
provider also needs an entry there and a helper release.
