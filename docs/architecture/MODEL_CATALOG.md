# Live model catalog

A model a vendor ships becomes selectable on a running instance without a
platform release or a redeploy, as soon as Pi's catalog records it: Pi
publishes its catalog on pi.dev several times a day, between its releases.

The model catalog is the registry bundled with the pinned
`@earendil-works/pi-ai` (`apps/api/src/services/model-catalog.ts`). The live
catalog adds to it the records of the catalog pi.dev serves to the **pinned**
version that the pinned Pi code can serve. It never replaces a bundled record:
prices, limits and dialects of an existing id, removals and anything that needs
new Pi code still arrive with the SDK bump. Neither source offers a model the
vendor serves only through an API that code does not call (`piCanCall` in
`packages/runner-pi/src/pi-model.ts`: Google's `deep-research-*` agents).

```
pi.dev/api/models?pi-version=<version> (JSON data only)
        │  publish-model-catalog.yml, every 6 h, one build per Pi version in use
        ▼
scripts/build-model-catalog.ts ── gate + proof + Ed25519 signature
        ▼
get.appstrate.dev/model-catalog/pi-<version>.json (+ .sig)
        │  model-catalog-sync.ts, each API process, at start and every hour
        ▼
model-catalog-overlay.ts (in memory) ── merged by model-catalog.ts
```

## The file

`${MODEL_CATALOG_URL}/pi-<PI_SDK_VERSION>.json` and a detached `.sig`. Keyed by
the exact Pi version: a file is built for one version of the code and read by
no other.

```json
{
  "schema": 1,
  "sdk_version": "1.0.4",
  "source_version": "sha256-…",
  "serial": 1791300000,
  "records": [
    {
      "provider": "anthropic",
      "api": "anthropic-messages",
      "id": "…",
      "name": "…",
      "reasoning": true,
      "input": ["text", "image"],
      "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
      "contextWindow": 0,
      "maxTokens": 0,
      "thinkingLevelMap": {},
      "compat": {}
    }
  ]
}
```

The envelope is ours. A record is a fragment of a Pi registry record in Pi's
own spelling: the provider, the API shape, the id and the eight fields a model
is built from. Nothing else is allowed in, never a `baseUrl`, never `headers`:
a record cannot redirect an authenticated request. `serial` is the publication
time in seconds and only ever grows.

## What an instance accepts

`model-catalog-overlay.ts` judges every file read from the channel:

1. Ed25519 signature (base64, raw 64 bytes) over the exact bytes,
   against `MODEL_CATALOG_PUBLIC_KEY`, a constant in the source.
2. Strict parse: an unknown field anywhere refuses the file.
3. `sdk_version` equals `PI_SDK_VERSION`.
4. Per record, the **vocabulary gate**: some bundled record of the same Pi
   provider speaks its API shape; every thinking level is one the platform
   knows, mapped to an effort word a bundled record of that API shape uses;
   every `compat` key is used by a bundled record of that API shape, and so is
   every non-boolean `compat` value. The keys `PLATFORM_MODEL_COMPAT` overrides
   are not weighed: their value is never read. A model `piCanCall` rules out is
   skipped too.
5. **Additive only**: a record whose `(provider, id)` the bundled registry has
   is skipped.

A record that fails 4 or 5 is skipped and logged. A file that fails 1 to 3 is
refused whole and the one held stays. A file replaces the one a process holds
only with a higher `serial`: the same serial is no change, a lower one is
refused (`model-catalog-sync.ts`). Every read that fails or is refused logs one
warning, so a process that cannot read its channel says so once an hour. A
`404` is not a failure: no file is published for this Pi version, and the
process stays silent.

## Who reads it

Catalog lookups take a scope, `all` (bundled plus live) or `bundled`.

- **`all`:** what an organization binds with its own credentials, the pickers,
  model metadata.
- **`bundled`:** the boot rules (featured ids, the inference-probe check,
  `SYSTEM_PROVIDER_KEYS` models), `verify:system-models`, and a system model's
  price, limits and dialect at run time. Remote data decides neither whether an
  instance starts nor what a model the platform pays for costs.

A gateway (`openai-compatible`, `anthropic-compatible`) has no Pi provider, so no
record and no offer. One thing is still read for it: how a Claude thinks. Claude 4.7
and later refuse the token budget Pi sends a model without a dialect, so
`lookupCatalogDialect` finds Anthropic's id inside the gateway's and takes from that
record its thinking levels, adaptive thinking and temperature support, never the
keys that turn on `anthropic-beta` features. The scope is the lookup's: a system
model behind a gateway reads the bundled registry alone.

## Sync

`model-catalog-sync.ts`. Each API process reads the channel when it starts, in
the background, and every hour: two GETs, redirects refused, 10 s, 2 MB. Boot
never waits on the network. The accepted file lives in memory and nowhere
else.

Nothing is stored, on purpose. The bundled registry is always loaded, so a
stored copy would only protect the models the catalog adds, for the second a
restarted process needs to read the channel. That is not worth a table.

It is not a `createCache` either (`apps/api/AGENTS.md`, "Caching"): that
primitive is an asynchronous read-through of single rows, and the catalog is
read synchronously by every lookup of a model. It is process state loaded at
start, like the model-provider registry, refreshed on a timer.

`MODEL_CATALOG_URL=off` starts nothing: the instance runs on the bundled
registry alone. An empty value does not: like every variable here it then
takes its default, the public channel.

## The producer

`scripts/build-model-catalog.ts`, run by
`.github/workflows/publish-model-catalog.yml` in the checkout that pins the
Pi version the file is for, so the code that weighs a record is the code that
will serve it. The script itself comes from the workflow's own commit, on
`main`: the workflow and the script it calls change together.

1. The workflow fetches the catalog pi.dev serves to the pinned version,
   `https://pi.dev/api/models?pi-version=<version>&types=chat,image,classifier`:
   the one Pi's own client of that version reads. Pi publishes it from its
   `main`, after checking it against its latest release, and keeps serving an
   older version the last catalog published for it. A failed fetch fails the
   job: the published file stays.
2. The script reads its chat records (provider → records, the last of an id
   winning), and stops on a layout it does not know. The file's
   `source_version` is the SHA-256 of the body, `sha256-…`: the revision pi.dev
   serves it under, at `https://pi.dev/api/models/revisions/<revision>`.
3. A record absent from the bundled registry is published only if an instance
   would keep it (the same function), every field Pi wrote on it is one a
   bundled record of its API shape has, its endpoint is one a bundled record of
   its provider uses, and the pinned code builds its request at every thinking
   level, with no network (`capturePayload`, the harness the parity tests use).
   A reasoning record of a served API shape that takes `off` must also have
   what `off` sends, as an instance derives it (`piReasoningOff`), agree with
   the payload the pinned code builds (`observedReasoningOff`).
4. The file is signed with `MODEL_CATALOG_SIGNING_KEY`, then read back exactly
   as an instance will: a seed that is not the pinned key's publishes nothing.
5. Nothing is published when the published file already lists the same records
   under a signature this checkout accepts.

Every six hours and on dispatch, for the two newest release tags and `main`,
one build per Pi version (a tag before `main`). The job summary lists what was
published and what was dropped, with the reason. A rule added to the producer
on `main` reaches every release's file at the next run; what an instance
accepts, and how it builds a request, stay the release's own. A producer that
imports what a release does not export fails that release's build: its
published file stays. Without the secret the workflow warns and publishes
nothing.

## Operating it

- **Key.** `bun scripts/sign-firecracker-manifest.ts --generate` prints a seed
  and its public key. The seed is the repository secret
  `MODEL_CATALOG_SIGNING_KEY`; the public key is `MODEL_CATALOG_PUBLIC_KEY` in
  `model-catalog-overlay.ts`. Dedicated to this workflow, which runs
  unattended: never the release key.
- **Rotating it** is a release: new constant, new secret. A build of the old
  constant refuses the files of the new key and keeps the file it holds.
- **Kill switch.** Disable the workflow, then publish an empty file under a
  higher serial: run the script with `--catalog` naming a file that holds
  `{}` (an empty catalog lists nothing) and push its output to
  `model-catalog/` on the `installer-pages` branch. Every instance the channel
  reaches drops its live models within the hour. Editing the published JSON
  by hand does nothing: the signature covers the bytes. One model that Pi
  still lists cannot be withdrawn alone.
- **A model whose record is absent** (withdrawn, channel switched off, a Pi
  bump whose file is not published yet, a process that restarted and has not
  read the channel) keeps its `org_models` row and runs without catalog
  defaults or dialect, unpriced: the same state as an id a Pi bump drops.

## What it does not do

- **Pi must still publish the model.** The live catalog removes our release
  and deploy from the wait, not Pi's.
- **A model that needs new Pi code** waits for the bump: the gate or the proof
  drops it.
- **Same vocabulary, new semantics.** A model that reuses known words but needs
  behaviour the pinned code lacks is published; the vendor answers 400 at first
  use.
- **The price of a new model is Pi's**, read by no human before it is offered.
- **No subscription check.** The producer proves that a request builds, not
  that a subscription accepts the model. A subscription provider's live records
  are listed with `subscription_unverified: true`, and the picker warns.
- **The channel can withhold.** Whoever serves the file can keep serving an old
  one, or none. A signed expiry would close that, at the price of every
  instance dropping its models whenever the producer stops for a few days.
- **A process that just started has no floor.** It holds no file, so it
  accepts any file ever published for its Pi version.
- **Replicas agree within the hour**, not at once: each reads on its own.
- **A compromised signing key** can add models with a wrong price or dialect.
  It cannot redirect traffic, alter an existing id, or touch a system model.
