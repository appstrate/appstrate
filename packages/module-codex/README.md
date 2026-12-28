# @appstrate/module-codex

This module lets users connect a **ChatGPT Plus, Pro or Business** subscription and run agents and
chat with it. It adds one OAuth model provider, `codex`, which uses the Codex client id. It is
opt-in.

## Enable it

Append the specifier to `MODULES`:

```
MODULES=oidc,webhooks,mcp,core-providers,@appstrate/module-chat,@appstrate/module-codex
```

The module is a workspace package, so there is nothing else to install. Nothing else is configured on
the platform side.

Without it, the platform has no `codex` provider: no screen and no traffic. The provider id, the
OAuth client, the wire format and the token claims all live in this package.

## Why it is a separate module

Codex is in a grey zone of OpenAI's terms. Their consumer Terms of Use do not ban third-party OAuth
tools outright, but the allowlisted public client id and the reverse-engineered
`chatgpt.com/backend-api` format can change or be restricted at any time. An operator therefore
enables it deliberately. See
[`docs/architecture/SUBSCRIPTION_COMPLIANCE.md`](../../docs/architecture/SUBSCRIPTION_COMPLIANCE.md).

## What it contributes

One `ModelProviderDefinition`: `providerId: "codex"`, `apiShape: "openai-codex-responses"`, the
token refresh URL on `auth.openai.com` and the Codex backend on `chatgpt.com`. It has no database
tables, routes or workers. The credential is stored in the core `model_provider_credentials` table.

**The platform never calls Codex to test a credential or to list models.**

- `validateCredential` decodes the access token offline. It must carry `chatgpt_account_id` and be
  unexpired.
- `extractTokenIdentity` reads `chatgpt_account_id` and `email` from the same token. A token without
  an account id is not saved.
- The models offered are Pi's `openai-codex` records, resolved on every read. A Pi upgrade therefore
  updates existing connections.

Whether your plan serves a model is only known at the first run. Some models need a Pro plan
(`PRO_PLAN_MODEL_IDS` in `src/index.ts`). They are offered, but never selected automatically.

## Runs and chat

Codex runs on the same Pi engine as any other subscription provider. Pi's SDK
(`@earendil-works/pi-ai`) builds the Codex request itself, so the platform forges nothing.

The run's loop, in the platform process, sends the real subscription token to the provider. The token
is never handed to a tool or to a run's sandbox.

The chat also offers it: `openai-codex-responses` is in `CHAT_USABLE_FAMILIES`, and the same Pi chat
engine drives it (`@appstrate/module-chat`, `src/pi-chat/`).

## Connecting a subscription

The sign-in must run on the user's machine, because OpenAI only redirects to a loopback address. The
dashboard gives a command to paste:

```
npx @appstrate/connect-helper@<range> <token>
```

The helper listens on `127.0.0.1:1455`, completes the PKCE flow and sends the credential to the
platform. The range is the one this platform speaks (`CONNECT_HELPER_PACKAGE` in
`apps/api/src/lib/connect-helper.ts`).

[`@appstrate/connect-helper`](https://www.npmjs.com/package/@appstrate/connect-helper) is a public
npm package. Its source is in a separate private repository, `appstrate/connect-helper`.

## Writing another OAuth provider

Use this module as the example. Declare a `ModelProviderDefinition` with `authMode: "oauth2"`. Add
`hooks` when you need to read an identity claim from the token or check the credential.

The helper lists each provider by `providerId` in its `MODEL_PROVIDERS` table. A new provider needs
an entry there and a helper release.
