# `@appstrate/runner-pi`

`PiRunner` runs an AFPS agent bundle on a model with the
[Pi Coding Agent SDK](https://github.com/earendil-works/pi) and streams the resulting events to a
sink.

It is what [Appstrate](https://github.com/appstrate/appstrate)'s run loop drives, and what
`appstrate run` uses locally. It needs no platform, database or container: a Bun environment and a
model API key are enough. The chat shares its session, transcript and model-request code.

> **Status: not published.** A private workspace package: depend on it with `workspace:*`.

It requires Bun 1.3.9 or later and ships TypeScript sources.

## Peer dependencies

The Pi SDK is a peer dependency pinned to an exact version, because the runner follows the shapes of
its events and sessions closely:

```json
"@earendil-works/pi-ai": "1.10.0",
"@earendil-works/pi-coding-agent": "1.10.0",
"@earendil-works/pi-schema": "1.10.0"
```

## Exports

`package.json` declares the subpaths. `src/index.ts`, the `.` entry, lists a symbol only when code
outside this package imports it from there. The knip check enforces that. A symbol that is read only
through a subpath is therefore not in `.`.

### Subpaths

| Subpath                | Content                                                                           |
| ---------------------- | --------------------------------------------------------------------------------- |
| `./harness-tools`      | The `output` and `publish_file` tools that `PiRunner` registers                   |
| `./large-result`       | A tool result too large for the context, kept aside and read in parts             |
| `./read-resource-tool` | `read_resource`, the read tool of a loop with no file system                      |
| `./llm-proxy-routes`   | The route table of the LLM proxy                                                  |
| `./loopback-token`     | The bearer a loop uses to call its own server                                     |
| `./model-binding`      | How a loop is bound to its model and credential                                   |
| `./model-compat`       | The `model.compat` flags every priced model record carries                        |
| `./model-input`        | What a model of unknown modalities is sent. Safe to import in a browser           |
| `./pi-model`           | What a Pi `Model` is built from                                                   |
| `./pi-reasoning-off`   | What reasoning level `off` sends, per API shape                                   |
| `./platform-result`    | What the model reads of the platform's own tool results                           |
| `./file-input`         | Which files a model is sent, and in what wire format. Safe to import in a browser |
| `./attachment-inputs`  | The images and PDFs given with a message, within their limits                     |
| `./pdf-input`          | The PDFs of a loop, encoded for its API                                           |
| `./provider-map`       | API shape to Pi provider, without loading the SDK                                 |
| `./loop-env`           | Strict reader of the Pi loop settings from the environment                        |

### From `.`

| Area             | Main symbols                                                                            |
| ---------------- | --------------------------------------------------------------------------------------- |
| Run an agent     | `PiRunner`, `PiRunnerOptions`, `PiModelConfig`, `derivePiCompactionSettings`            |
| Pi session       | `completeText`, `loadPiCodingAgentSdk`, the SDK types                                   |
| Model requests   | `PLATFORM_MODEL_TRANSPORT`, `deriveProviderFromApi`                                     |
| Transcript       | `createTranscriptDriver`, `buildTranscriptHistory`                                      |
| Tools            | `toolSourceFactories`, `mcpToolForwardFactory`, `buildApiCallExtensionFactory`          |
| Workspace, files | `WorkspacePort`, `localWorkspacePort`, `createPortFileUploader`, `prepareBundleForPi`   |
| Child runs       | `ChildRunPort` and related types                                                        |
| Host plumbing    | `startSinkHeartbeat`, `createConcurrencyGate`, `pickOperatorSidecarEnv`, `untilAborted` |

Import Pi SDK types from here rather than from the vendor package, so that one place owns that
surface (`src/pi-sdk.ts`).

## A run

`PiRunner` drives one Pi session over the bundle. It sends the transcript
(`appstrate.transcript.entry`) and usage (`appstrate.metric`) to the sink.

The model input comes in two options:

- `systemPrompt`: the system instructions. It is recorded once, as the first transcript entry, and
  is never sent as a user message.
- `task`: the run's first user message. `attachments` go beside it, and are never recorded.

A host that shows the loop to a person changes how it ends with `maxModelCalls`, `onDeadline` and
`turnEnd` (`docs/architecture/CHAT.md`, "One engine").

For an AFPS bundle, `renderPlatformPrompt` from `@appstrate/afps-runtime/bundle` returns both. A run
that continues another also passes `history`, the earlier transcripts.

## License

Apache-2.0. See [LICENSE](./LICENSE).
