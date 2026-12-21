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

- [**ENV.md**](./ENV.md) — every environment variable, with defaults and notes. Kept in sync with the `@appstrate/env` Zod schema, which is the source of truth.
- [**CASING_CONVENTIONS.md**](./CASING_CONVENTIONS.md) — the snake_case-on-the-wire / camelCase-internal policy and its documented carve-outs.
- [**QUALITY_GATE.md**](./QUALITY_GATE.md) — the `verify:dead-code` (knip) forensics: what knip derives on its own, what an `entry` declaration replaces, and the two shapes of `ignore*` that qualify; and why a red `codecov/patch` whose misses are comment lines cannot be fixed by a test.

## Architecture

Design notes for the internal subsystems — see [`architecture/`](./architecture/README.md)
for the full index: run execution (Firecracker, sidecar, integrations runtime,
run cost), tenancy and data (spaces, files), model providers, and platform
posture (observability, supply chain).

## Guides

- [**guides/configuring-run-sizes.md**](./guides/configuring-run-sizes.md) — choose a run size (memory and CPU) per agent and space, and bound it for the instance.
- [**guides/writing-an-integration-with-connect.md**](./guides/writing-an-integration-with-connect.md) — build an AFPS integration that authenticates through Connect.
- [**guides/connecting-mcp-clients.md**](./guides/connecting-mcp-clients.md) — point an external MCP client (Claude Code, Cursor, …) at an Appstrate instance.

## CLI

- [**cli/upgrades.md**](./cli/upgrades.md) — upgrade paths for the `appstrate` binary across install channels, and how to recover from a dual install.

See [`../apps/cli/README.md`](../apps/cli/README.md) for the command reference and
[`../apps/cli/AGENTS.md`](../apps/cli/AGENTS.md) for driving the CLI as an AI agent.

## Deployment

- [**deployment/PREVIEW_DEPLOY.md**](./deployment/PREVIEW_DEPLOY.md) — preview-environment deploys.
- [**deployment/STAGING.md**](./deployment/STAGING.md) — staging: `main`, deployed on every merge.
- [**deployment/RELEASING_CORE.md**](./deployment/RELEASING_CORE.md) — publishing `@appstrate/core` to npm, and the consumer lockstep gate that guards it.

For production self-hosting, see [`../examples/self-hosting/README.md`](../examples/self-hosting/README.md)
and [`../examples/self-hosting/AUTH_MODES.md`](../examples/self-hosting/AUTH_MODES.md).

## Plans

Open follow-ups kept only while they still carry knowledge nothing else does. A
plan whose every item has landed is deleted, not archived.

- [**plans/post-pi-unification-cleanup.md**](./plans/post-pi-unification-cleanup.md) — follow-ups to #1173. Four of five landed; kept for item 3, which holds the measurements behind the `public-origin` coverage flag's phantom misses and the refutation of the obvious remedy.

## Elsewhere in the repo

| Topic                            | Where                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------- |
| Security policy and architecture | [`../SECURITY.md`](../SECURITY.md)                                              |
| Module authoring                 | [`../apps/api/src/modules/README.md`](../apps/api/src/modules/README.md)        |
| Sidecar implementation           | [`../sandbox/sidecar/README.md`](../sandbox/sidecar/README.md)                  |
| AFPS wire specification          | [appstrate/afps-spec](https://github.com/afps-spec/afps-spec/blob/main/spec.md) |
| Contributing                     | [`../CONTRIBUTING.md`](../CONTRIBUTING.md)                                      |
