# `@appstrate/runner-pi`

`PiRunner` — an AFPS Runner implementation backed by the
[Pi Coding Agent SDK](https://github.com/badlogic/pi-mono). It executes an AFPS
agent bundle against an LLM and streams the resulting events to a sink.

This is the runner [Appstrate](https://github.com/appstrate/appstrate)'s run
loop drives, extracted so the same execution semantics are available in any Bun
environment with an LLM API key — no platform, no database, no containers
required.

> **Status: not published.** A private workspace package (`"private": true`);
> consume it from the monorepo (`workspace:*`).

**Requires Bun ≥ 1.3.9.** Ships raw TypeScript sources; Node cannot import it
directly.

## Peer dependencies

The Pi SDK is a peer, pinned exactly — the runner tracks its event and session
shapes closely enough that a floating range would break silently:

```json
"@earendil-works/pi-coding-agent": "1.0.4",
"@earendil-works/pi-ai": "1.0.4"
```

## Exports

Subpaths are declared in `package.json`. `src/index.ts` is the
authoritative list — the groups below say what each cluster is FOR; they are not
a narrower "supported subset", and nothing enforces one.

The barrel is not a superset of the rest: a symbol sits in `.` only when
something OUTSIDE this package imports it FROM the barrel, so a subpath is the
sole route to anything read only through that subpath.

| Subpath           | Contents                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `.`               | The clusters listed below.                                                                                 |
| `./provider-map`  | Provider mapping on its own, for callers that want it without the barrel.                                  |
| `./model-compat`  | The pi-ai `model.compat` flag bag and its pricing invariants.                                              |
| `./loop-env`      | `parsePiLoopEnv`: the strict env reader of the Pi loop knobs (retry, compaction, cap).                     |
| `./harness-tools` | The harness tools `PiRunner` registers (`output`, `publish_file`), `FileUploader` and `filePublishedStep`. |

From `.`:

- **Running an agent** — `PiRunner` and its options (`PiRunnerOptions`,
  `PiModelConfig`), `derivePiCompactionSettings`,
  `prepareRequestedThinkingLevel`, `setPiRuntimeCredential`.
- **Provider mapping** — `deriveProviderFromApi`, `PROVIDER_BY_API`.
- **Pi SDK import surface** — `unsafeSchema`, `loadPiCodingAgentSdk`, and the SDK types
  (`Api`, `Model`, `Message`, `ExtensionAPI`, `ExtensionFactory`) re-exported so
  consumers never import the vendor package directly. See `src/pi-sdk.ts`.
- **Bundles and extensions** — `prepareBundleForPi`,
  `buildApiCallExtensionFactory`.
- **Run plumbing** (what Appstrate's run loop uses) — `pickOperatorSidecarEnv`,
  `emitRuntimeReady`, `startSinkHeartbeat`.
- **MCP forwarding** — `mcpContentToPi`, `mcpToolForwardFactory`.
- **Transcript** — `createTranscriptDriver` (the one Pi session subscriber, run or
  chat), `createModelRequestMeter`, `settledWithin`, `createAbortRace`.

## What it handles

- **Run execution** — drives a Pi session over an AFPS bundle and sends its
  transcript (`appstrate.transcript.entry`) and usage (`appstrate.metric`) to
  the configured sink.
  The model input comes in two options: `systemPrompt`, the session's system
  instructions, recorded once as the transcript's first entry (a `system`
  message), and `task`, the run's first and only user message (for an AFPS
  bundle, `renderPlatformPrompt` from `@appstrate/afps-runtime/bundle` returns
  both). The system text is never sent as a user message.
- **Provider mapping** — resolves an API shape to its Pi provider
  (`deriveProviderFromApi`).
- **Compaction** — derives the Pi context-compaction settings for a run.
- **Transcript** — the driver (`src/transcript/`) subscribes to a Pi session
  and settles its messages, tool responses and steps as transcript entries,
  with the last-turn verdict and the usage of the loop.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
