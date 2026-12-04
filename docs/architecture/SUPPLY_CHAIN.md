# Supply-Chain Posture — Pi SDK (single-vendor dependency)

Status: active. Addresses the single-vendor SDK supply-chain risk.

The agent execution path depends on a single-maintainer SDK published by one
author:

- `@earendil-works/pi-ai`
- `@earendil-works/pi-coding-agent`

(plus their transitive siblings `@earendil-works/pi-agent-core`,
`@earendil-works/pi-tui`).

This document records why that risk is bounded today, the controls in place,
and the concrete plan for substituting a forked/vendored SDK in an emergency.
It is intended to double as the rationale for a future ADR.

## 1. Isolation wall — the coupling is shallow

The Pi SDK is **not** a cross-cutting dependency. It is confined to the agent
runner and its container image. The platform core, the billing module,
and the published `@appstrate/core` library import it **zero** times.

```
apps/api   (Hono backend)      → 0 pi-* imports
packages/module-billing (billing)   → 0 pi-* imports
packages/core (@appstrate/core)→ 0 pi-* imports
```

Agent runs execute the SDK inside a sandboxed container, and credentials are
mediated by the sidecar (see `SIDECAR.md`). The API process reaches pi-ai only
through `@appstrate/runner-pi`: the model registry and pricing (`pi-model.ts`,
below) and the in-process chat engine, whose per-turn credential store
(`InMemoryCredentialStore`) comes from the barrel.

The entire import surface, after this hardening, is **four barrel files**, `pi-model.ts` and `pi-payload.ts`:

| Package                | Barrel                             | Symbols consumed                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@appstrate/runner-pi` | `packages/runner-pi/src/pi-sdk.ts` | `unsafeSchema`, `InMemoryCredentialStore` (values), plus `createAgentSession`, `DefaultResourceLoader`, `SessionManager`, `SettingsManager` through the `loadPiCodingAgentSdk()` dynamic loader; `ExtensionAPI`, `ExtensionFactory`, `ModelRuntime`, `Api`, `KnownApi`, `Model`, `Transport`, `Message`, `AgentSessionEvent`, `AssistantMessageEvent`, `Usage` (types)                         |
| `runtime-pi` (image)   | `runtime-pi/pi-sdk.ts`             | `unsafeSchema` (value); `ExtensionAPI`, `ExtensionFactory`, `Api`, `Model` (types)                                                                                                                                                                                                                                                                                                             |
| `runtime-pi` (sidecar) | `runtime-pi/sidecar/pi-sdk.ts`     | `streamSimple` from the five `pi-ai/api/*` protocol entrypoints, `builtinProviders` from `pi-ai/providers/all` and `normalizeContext` (values, wrapped as `streamBacking`); `Api`, `AssistantMessage`, `AssistantMessageEvent`, `AssistantMessageEventStream`, `Context`, `Model`, `SimpleStreamOptions`, `ThinkingLevel`, `ToolCall`, `TranscriptContext`, `Usage`, `PiMessagesEvent` (types) |
| `@appstrate/cli`       | `apps/cli/src/lib/pi-sdk.ts`       | `Api`, `Model` (types)                                                                                                                                                                                                                                                                                                                                                                         |

Every other module imports these symbols from its package-local barrel, never
from the SDK directly — except `packages/runner-pi/src/pi-model.ts`, which imports
Pi's model registry (`pi-ai/providers/all`) and the root `calculateCost` /
`getSupportedThinkingLevels` to build and price every platform `Model` from Pi's
record. It stays off the barrel so only `@appstrate/runner-pi/pi-model` consumers
load the registry: the agent container, the sidecar, the CLI and the API process
on every boot (model catalog, ledger pricing). Measured cost: ~14 ms to import;
the sidecar bundle grows 1.55 → 2.15 MB. The sidecar barrel is the one exception: it
imports `pi-ai/providers/all` itself to dispatch through the registry's providers,
at no extra load cost since the sidecar already loads `pi-model`.

`packages/runner-pi/src/pi-payload.ts` is the other file off the barrel: it imports
`streamSimple` from `pi-ai/compat` to capture the request body Pi builds for a model,
without a network call. Only the model-catalog build (`scripts/build-model-catalog.ts`)
and the tests import it; nothing on the run path does.

> `examples/custom-skill/skill.ts` intentionally imports
> `@earendil-works/pi-coding-agent` directly — it is user-facing documentation that
> demonstrates the real SDK extension API a skill author writes against, not
> platform code. It is outside the guard scope on purpose.

## 2. Controls

### Exact version pin (no caret)

Both packages are pinned to an **exact** version (no `^`) in every
`package.json` that declares them. **Never copy a version number out of this
document** — read the live pin instead, or you will silently downgrade a
single-vendor dependency:

```sh
grep -rn '"@earendil-works/pi-' --include=package.json . | grep -v node_modules
```

The seven manifests carrying the pin: `package.json` (root), `apps/api`,
`apps/cli`, `runtime-pi`, `runtime-pi/sidecar`, `packages/runner-pi`
(peer + dev), `packages/afps-runtime` (peer, optional). Combined with the
committed `bun.lock`
(integrity hashes), this blocks **silent minor/patch bumps** of a single-author
dependency — every version change is an explicit, reviewable diff.

Peer-dependency ranges on the published `@appstrate/runner-pi` /
`@appstrate/afps-runtime` are pinned exact for the same reason: external embedders
get the same controlled version, and the fork-contingency below remains a
one-line override for them too.

### Single swap point (barrel) + ESLint guard

Because the SDK is imported only through the four `pi-sdk.ts` barrels,
`pi-model.ts` and `pi-payload.ts`, swapping the implementation is a change to those files alone — no
agent logic moves.

A `no-restricted-imports` rule in `eslint.config.mjs` forbids any direct
`@earendil-works/pi-*` import (the whole vendor family — including subpaths) outside
the barrels (the barrels, `pi-model.ts` and `pi-payload.ts` are exempted via `ignores`). The guard covers every
declared SDK consumer tree: `packages/runner-pi/src`, `runtime-pi`, `apps/cli/src`,
`apps/api/src`, and `packages/afps-runtime/src`. `afps-runtime` is SDK-agnostic and
imports zero pi-\* symbols today, so it has no barrel — the guard simply keeps it
that way (a future direct import there fails `bun run check`). This keeps the
property true going forward — a new file that imports the SDK directly fails
`bun run check`.

`packages/core/src` is guarded the same way through core's own
`no-restricted-imports` block (it already bans cross-package workspace imports):
core imports the Pi SDK zero times and has no barrel, so the ban there is absolute.
It lives in core's block rather than the shared guard block because flat-config
last-match-wins would otherwise clobber core's workspace-independence rule.

A barrel-completeness test (`test/supply-chain-barrels.test.ts`) asserts each
barrel's value surface is actually reachable at runtime — a missing re-export is a
runtime crash the lint guard cannot catch. The sidecar barrel does not re-export
its vendor symbols verbatim (it folds them into `streamBacking`), so the test
drives that dispatcher once per alias backing shape instead. The `apps/cli` barrel
is pure type-only and has no case there. Type-only re-exports are covered by `tsc`
on the barrels' real consumers.

### Dependabot

`.github/dependabot.yml` puts all `@earendil-works/*` packages in one group
(`pi-sdk`), excluded from the `production-dependencies` group: a Pi bump is
one PR that carries nothing else. Dependabot never merges, so the PR waits for a
person; updates to this dependency are a deliberate human decision, not an
automated background bump. Three pins sit outside any manifest Dependabot reads
and are set by hand in that PR: `PI_SDK_VERSION`
(`packages/runner-pi/src/provider-map.ts`), the optional peers of
`packages/afps-runtime/package.json`, and the `overrides["@earendil-works/*"]`
of the root `package.json` (several of those packages are declared in no
manifest). `packages/runner-pi/test/pi-sdk-version.test.ts` fails until all
three match.

### Live model catalog — later registry data, never later code

One path reads a Pi release this repository does not pin: the live model
catalog (`docs/architecture/MODEL_CATALOG.md`). Every six hours a workflow
downloads the latest `@earendil-works/pi-ai` tarball and extracts its model
**data** (`dist/providers/data/*.json`). Nothing of that package is installed,
imported or run, on the runner or on an instance; the code that serves a model
stays the pinned one.

What a compromised or mistaken upstream release can reach through it is
bounded by what a record is allowed to say: a new id on a provider and an API
shape the pinned registry already pairs, in the dialect vocabulary the pinned
registry already uses, with a price and limits of its choosing. It cannot name
an endpoint or a header, change an existing id, or touch a system model. The
price is the part no human reads before it is offered.

The published file is signed with a key dedicated to that workflow
(`MODEL_CATALOG_SIGNING_KEY`), whose public half is a constant in the source.
An instance that must not read it sets `MODEL_CATALOG_URL=off`.

## 3. Swap-cost estimate

| Scenario                                   | Cost                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| Pin a new upstream version                 | 1 line per declaring `package.json` + `bun install` (lockfile diff reviewed)            |
| Substitute a drop-in fork (same API)       | 1 `package.json` `overrides` entry (see below) — **0 source edits**                     |
| Substitute a fork with API drift           | edit the 4 barrel files to adapt re-exports; agent logic untouched                      |
| Replace the SDK entirely with a new runner | re-implement behind the 4 barrels + the `Runner` interface in `@appstrate/afps-runtime` |

The realistic emergency case (compromised/yanked package, maintainer
abandonment) is the **drop-in fork**: one `overrides` line, no code change.

## 4. Fork-contingency plan (emergency substitution)

> Out of scope for this change: we do **not** vendor `node_modules` or stand up a
> registry mirror here. This section documents the concrete recipe so it can be
> executed under pressure.

If the upstream package must be replaced (compromise, yank, abandonment), point
the dependency tree at a controlled artifact using a Bun/npm **`overrides`** block
in the **root** `package.json`. Overrides apply to every workspace package
transitively, so this is a single edit:

```jsonc
// package.json (root)
{
  "overrides": {
    // ... existing entries stay as they are ...
    // --- emergency Pi SDK substitution (pick ONE form per package) ---

    // a) npm alias to a published fork under our own scope:
    "@earendil-works/pi-ai": "npm:@appstrate/pi-ai-fork@<pinned-version>",
    "@earendil-works/pi-coding-agent": "npm:@appstrate/pi-coding-agent-fork@<pinned-version>",

    // b) pinned git fork (tag or commit SHA):
    // "@earendil-works/pi-ai": "github:appstrate/pi-ai-fork#v<pinned-version>",

    // c) vendored tarball committed to the repo (fully offline):
    // "@earendil-works/pi-ai": "file:./vendor/earendil-works-pi-ai-<pinned-version>.tgz"
  },
}
```

`bun run verify:overrides` (part of `check`) accepts these three forms: an `npm:`
alias is checked on the version after its last `@`, `github:` and `file:` carry
no semver floor and are skipped.

Then:

```sh
bun install            # re-resolves the tree against the override
bun run check          # tsc + eslint guard + prettier + verify:openapi
bun test               # runner-pi / runtime-pi / cli suites
```

The fork must keep the symbols listed in the barrel table above. If the fork's
API drifts, adapt the four `pi-sdk.ts` barrels (re-map names, wrap shapes) —
that is the only place the rest of the codebase touches the SDK.

For a fully air-gapped posture (vendored tarball or registry mirror), pair option
(c) with a committed `vendor/` artifact and verify its SHA against the original
before committing. That work is deliberately deferred — this document is the
playbook for when it becomes necessary.
