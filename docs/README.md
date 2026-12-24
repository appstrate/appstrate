# Appstrate documentation

Reference documentation for developing, operating and extending Appstrate.
Start at [`../README.md`](../README.md) for what Appstrate is and how to install
it; start here when you need the detail behind a subsystem.

## Public documentation

[**site/**](./site/) is the public documentation at <https://docs.appstrate.com>: get started, features,
integrations, self-hosting, API guides, resources. It is maintained here, next to the code it describes, so a
change that alters behaviour updates its page in the same pull request. [**web/**](./web/) is the site itself,
a static Next.js export with its own `package.json` and lockfile, outside the workspaces and `bun run check`.
It also publishes [ENV.md](./ENV.md) as the "Environment Variables" page and generates the API reference from
the OpenAPI document of the same commit, so neither is written in `site/`.
`.github/workflows/docs-site.yml` builds it on every pull request that touches the docs or the API spec and
deploys it to Cloudflare Pages. Read `site/README.md` before adding a page.

## Reference

- [**ENV.md**](./ENV.md): every environment variable, with its default and notes. The `@appstrate/env` Zod schema is the source of truth.
- [**CASING_CONVENTIONS.md**](./CASING_CONVENTIONS.md): snake_case on the wire, camelCase inside, and the documented carve-outs.
- [**NO_TRANSITIONAL_CODE.md**](./NO_TRANSITIONAL_CODE.md): why no alias, fallback or dual reader stays in the tree, and how an old form is retired.
- [**QUALITY_GATE.md**](./QUALITY_GATE.md): the false reds of knip (`verify:dead-code`) and of `codecov/patch`, with what was measured.

## Architecture

[**architecture/**](./architecture/README.md) holds one design note per internal subsystem: run execution, tenancy and
data, model providers, platform posture. Its README is the index.

## Guides

- [**guides/configuring-run-sizes.md**](./guides/configuring-run-sizes.md): choose an agent's run size (memory and CPU), per space or for the organization, and bound it for the instance.
- [**guides/writing-an-integration-with-connect.md**](./guides/writing-an-integration-with-connect.md): build an AFPS integration that authenticates through Connect.
- [**guides/connecting-mcp-clients.md**](./guides/connecting-mcp-clients.md): point an external MCP client (Claude Code, Cursor, …) at an Appstrate instance.

## CLI

- [**cli/upgrades.md**](./cli/upgrades.md): upgrade the `appstrate` binary, by install channel, and recover from a dual install.
- [`apps/cli/README.md`](../apps/cli/README.md): the command reference.
- [`apps/cli/AGENTS.md`](../apps/cli/AGENTS.md): driving the CLI as an AI agent.

## Deployment

- [**deployment/PREVIEW_DEPLOY.md**](./deployment/PREVIEW_DEPLOY.md): preview environments.
- [**deployment/STAGING.md**](./deployment/STAGING.md): staging, which follows `main`.
- [**deployment/INSTALLER_SIGNING_KEY.md**](./deployment/INSTALLER_SIGNING_KEY.md): the key that signs the installer and the CLI binaries, and its rotation.
- [**deployment/RELEASING_CORE.md**](./deployment/RELEASING_CORE.md): publishing `@appstrate/core` to npm, and the consumer lockstep gate.
- [`examples/self-hosting/README.md`](../examples/self-hosting/README.md) and [`AUTH_MODES.md`](../examples/self-hosting/AUTH_MODES.md): self-hosting in production.

## Elsewhere in the repository

| Topic                            | Where                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------- |
| Security policy and architecture | [`SECURITY.md`](../SECURITY.md)                                                 |
| Module authoring                 | [`apps/api/src/modules/README.md`](../apps/api/src/modules/README.md)           |
| Sidecar implementation           | [`sandbox/sidecar/README.md`](../sandbox/sidecar/README.md)                     |
| How agents track issues and docs | [`docs/agents/`](./agents/)                                                     |
| AFPS wire specification          | [afps-spec/afps-spec](https://github.com/afps-spec/afps-spec/blob/main/spec.md) |
| Contributing                     | [`CONTRIBUTING.md`](../CONTRIBUTING.md)                                         |
