# @appstrate/afps-runtime

A portable runtime for [AFPS](https://github.com/afps-spec/afps-spec) (Agent Format Packaging
Standard) bundles. It loads, validates and signs bundles, renders their prompts, and defines how a run
reports what it did. Appstrate uses it, and so can any other machine that runs AFPS agents.

> **Status:** pre-1.0 and not published. It is a private workspace package of the Appstrate
> monorepo.

It does not call a model: it defines the run surface (`RunOptions`) and ships no LLM-backed runner.
A host such as Appstrate drives that surface with its own session backend.

## Install

Depend on it from another workspace of the monorepo:

```json
"@appstrate/afps-runtime": "workspace:*"
```

The package ships TypeScript sources and targets Bun.

## CLI

The `afps` command works on bundle files. It never talks to a running platform. To run an agent with
a model and credentials, use [`appstrate run`](../../apps/cli).

Run it from the monorepo root, after `bun install`:

```
bun packages/afps-runtime/bin/afps.ts <command> [options]

  keygen              Generate an Ed25519 key pair
  sign <bundle>       Add signature.sig to a bundle (re-packs the ZIP)
  verify <bundle>     Validate manifest + template, verify signature
  inspect <bundle>    Print manifest, files, signature summary
  render <bundle>     Render the prompt template against a context
  conformance         Run the AFPS conformance suite (L1–L4)
```

`<bundle>` is an `.afps-bundle` file. Each command explains its options with `--help`.

### Sign and check a bundle

```sh
# 1. Generate a signing key pair
bun packages/afps-runtime/bin/afps.ts keygen --out key.json

# 2. Make a trust root: keyId → public key
jq '{ keys: [{keyId: .keyId, publicKey: .publicKey}] }' key.json > trust.json

# 3. Sign the bundle
bun packages/afps-runtime/bin/afps.ts sign my-agent.afps-bundle --key key.json

# 4. Verify it
bun packages/afps-runtime/bin/afps.ts verify my-agent.afps-bundle --trust-root trust.json

# 5. Inspect it
bun packages/afps-runtime/bin/afps.ts inspect my-agent.afps-bundle --json | jq

# 6. Run the conformance suite
bun packages/afps-runtime/bin/afps.ts conformance --json | jq '.summary'
```

## Library

```ts
import {
  readBundleFromFile,
  validateBundle,
  canonicalBundleDigest,
  readBundleSignature,
  verifyBundleSignature,
  renderPrompt,
  reduceEvents,
  type RunEvent,
} from "@appstrate/afps-runtime";

const bundle = await readBundleFromFile("./my-agent.afps-bundle");

// Validate
const validation = validateBundle(bundle);
if (!validation.valid) throw new Error(validation.issues[0].message);

// Check the signature
const signature = readBundleSignature(bundle);
if (signature) {
  const trustRoot = { keys: [{ keyId: "…", publicKey: "…" }] };
  const result = verifyBundleSignature(canonicalBundleDigest(bundle), signature, trustRoot);
  if (!result.ok) throw new Error(`signature invalid: ${result.reason}`);
}

// Render the prompt
const root = bundle.packages.get(bundle.root)!;
const prompt = await renderPrompt({
  template: new TextDecoder().decode(root.files.get("prompt.md")),
  context: {
    runId: "run_1",
    input: { topic: "birds" },
    memories: [{ content: "prior finding", createdAt: Date.now() }],
  },
});

// Fold a run's events into its result
const events: RunEvent[] = [
  { type: "output.emitted", timestamp: Date.now(), runId: "run_1", data: { done: true } },
];
console.log(reduceEvents(events).output); // { done: true }
```

For a single-package `.afps` archive, build the bundle first:
`buildBundleFromAfps(bytes, emptyPackageCatalog)`.

To replay a recorded run, save the events your `EventSink` receives and pass them to `reduceEvents`.

### Subpath exports

| Subpath                   | Content                                                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `@appstrate/afps-runtime` | Most of the public API                                                                                            |
| `…/bundle`                | Read, write, build, validate, hash, sign; prompt rendering                                                        |
| `…/runner`                | `RunOptions`, `reduceEvents`, `RunResult`                                                                         |
| `…/interfaces`            | The `EventSink` contract                                                                                          |
| `…/sinks`                 | `HttpSink`, `CompositeSink`                                                                                       |
| `…/resolvers`             | `LocalIntegrationResolver`, `RemoteAppstrateIntegrationResolver`, `IntegrationApiCallResolver`, `makeApiCallTool` |
| `…/resolvers/upload`      | Chunked upload protocols                                                                                          |
| `…/events`                | CloudEvents envelope, Standard Webhooks signing                                                                   |
| `…/transport`             | W3C Trace Context                                                                                                 |
| `…/conformance`           | Adapter interface, built-in cases, report                                                                         |
| `…/types`                 | `RunEvent`, `ExecutionContext`, `RunResult` and related types                                                     |
| `…/errors`                | The error classes                                                                                                 |
| `…/cli`                   | The `afps` commands                                                                                               |

## Conformance

A third-party implementation passes the suite by supplying a `ConformanceAdapter`:

```ts
import { createDefaultAdapter, runConformance, formatReport } from "@appstrate/afps-runtime";

const report = await runConformance(createDefaultAdapter());
console.log(formatReport(report)); // each case, then "Summary: N/N passed, 0 failed"
```

| Level  | Scope           | Example case                                             |
| ------ | --------------- | -------------------------------------------------------- |
| **L1** | Bundle loader   | Rejects a ZIP with no `manifest.json`                    |
| **L2** | Prompt renderer | Strips function-valued context fields                    |
| **L3** | Signing         | Verifies a one-step trust chain, rejects an unknown root |
| **L4** | Execution       | Events arrive in order, `sink.finalize()` runs once      |

The adapter's `runScripted` method is optional. Without it, the L4 cases are reported as skipped.

### Reference fixtures for other languages

[`fixtures/reference/`](./fixtures/reference) holds inputs that a runtime in another language can use
to compare its results:

```
fixtures/reference/
├── bundle.afps             # signed reference package (ZIP)
├── bundle-unsigned.afps    # the same without signature.sig
├── key.json                # { keyId, publicKey, privateKey } (Ed25519, raw 32-byte base64)
├── trust-root.json         # { keys: [{ keyId, publicKey }] }
├── events.json             # RunEvent[] to replay
├── context.json            # ExecutionContext for rendering
└── snapshot.json           # { memories?, checkpoint?, history? } merged into the context
```

`bun run fixtures:build` regenerates them. Keys change each time: compare the structure, not the
bytes.

## Signing

Signatures are **Ed25519** and detached. `signature.sig` holds `{ alg, keyId, signature, chain? }`.
`verifyBundleSignature` trusts a key by its `keyId` and raw public key in a `TrustRoot`.

The signature covers `canonicalBundleDigest`, which stays the same when a bundle is re-zipped. Any
`alg` other than `ed25519` fails with `alg_unsupported`.

Signing of the event transport (Standard Webhooks, HMAC-SHA256) is separate, in `…/events`.

## Dependencies

| Package                                    | Use                                |
| ------------------------------------------ | ---------------------------------- |
| `@afps-spec/schema`, `@afps-spec/types`    | AFPS manifest schemas and types    |
| `@appstrate/afps-shared`                   | Code shared with `@appstrate/core` |
| `fflate`, `file-type`                      | ZIP, file type detection           |
| `mustache`                                 | Logic-less templates               |
| `semver`, `zod`                            | Version ranges, validation         |
| `@earendil-works/pi-ai`, `pi-coding-agent` | Optional peers                     |

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for third-party attributions.
