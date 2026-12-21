#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * Build and sign the live model catalog for this checkout's Pi version
 * (`docs/architecture/MODEL_CATALOG.md`): the models a later Pi registry, or
 * the catalog Pi publishes between its releases, records that the pinned Pi
 * code can serve.
 *
 *   bun run build:model-catalog --data <dir> --source-version <version>
 *     [--live <file> --live-revision <revision>] --out <dir>
 *
 * `--data` is `dist/providers/data` of the latest `@earendil-works/pi-ai`, read
 * as JSON: nothing of that package is imported or run. `--live` is the catalog
 * pi.dev serves to the pinned Pi version between releases, and `--live-revision`
 * the revision pi.dev names it by. Writes
 * `pi-<PI_SDK_VERSION>.json` and its `.sig` under `--out` unless the file there
 * already lists the same records under a signature this checkout accepts.
 * `MODEL_CATALOG_SIGNING_KEY` is the base64 raw Ed25519 seed; a key pair comes
 * from `bun scripts/sign-firecracker-manifest.ts --generate`.
 */

import { sign } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getErrorMessage } from "@appstrate/core/errors";
import { ALIAS_BACKING_API_SHAPES } from "@appstrate/core/model-swap";
import {
  type CatalogRecord,
  parseModelCatalog,
  readModelCatalog,
} from "../apps/api/src/services/model-catalog-overlay.ts";
import {
  buildPiModel,
  findPiModelsById,
  listPiModels,
  listPiModelsOfApi,
  piReasoningLevels,
} from "../packages/runner-pi/src/pi-model.ts";
import { PI_SDK_VERSION } from "../packages/runner-pi/src/provider-map.ts";
import {
  capturePayload,
  observedReasoningOff,
  recordSpec,
} from "../packages/runner-pi/src/pi-payload.ts";
import { piReasoningOff, piTakesReasoningOff } from "../packages/runner-pi/src/pi-reasoning-off.ts";
import { privateKeyFromSeed } from "./lib/ed25519-seed.ts";

const SECRET_ENV = "MODEL_CATALOG_SIGNING_KEY";
const SERVED_SHAPES: ReadonlySet<string> = new Set(ALIAS_BACKING_API_SHAPES);

/** A record of a Pi data file, as Pi wrote it. */
interface SourceRecord extends Record<string, unknown> {
  type: string;
  provider: string;
  api: string;
  id: string;
  baseUrl: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isSourceRecord(value: unknown): value is SourceRecord {
  return (
    isObject(value) &&
    ["type", "provider", "api", "id", "baseUrl"].every((key) => typeof value[key] === "string")
  );
}

export interface DroppedRecord {
  provider: string;
  id: string;
  reason: string;
}

/**
 * The chat records of a Pi data directory, as Pi's own loader flattens them:
 * one file per provider, the last record of an id winning. Any other layout throws.
 */
export function readChatRecords(dataDir: string): SourceRecord[] {
  const records: SourceRecord[] = [];
  for (const name of readdirSync(dataDir).sort()) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    const provider = name.slice(0, -".json".length);
    // One data file: API shape → record key → record.
    const groups: unknown = JSON.parse(readFileSync(join(dataDir, name), "utf8"));
    if (!isObject(groups)) throw new Error(`${name}: not a map of API shapes`);
    const byId = new Map<string, SourceRecord>();
    for (const [api, group] of Object.entries(groups)) {
      if (!isObject(group)) throw new Error(`${name}: "${api}" is not a group of records`);
      for (const record of Object.values(group)) {
        if (!isSourceRecord(record)) throw new Error(`${name}: "${api}" holds a non-record`);
        if (record.provider !== provider || record.api !== api) {
          throw new Error(`${name}: record ${record.id} is not filed under its provider and API`);
        }
        if (record.type === "chat") byId.set(record.id, record);
      }
    }
    records.push(...byId.values());
  }
  if (records.length === 0) throw new Error(`${dataDir}: no chat record — not a Pi data directory`);
  return records;
}

/**
 * The chat records of the catalog pi.dev serves, typed representation
 * (`?types=…`): provider → records, the last record of an id winning. Its
 * revision is the SHA-256 of these exact bytes; a body that does not hash to
 * it, or any other layout, throws.
 */
export function readLiveChatRecords(bytes: Uint8Array, revision: string): SourceRecord[] {
  const digest = `sha256-${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  if (digest !== revision) throw new Error(`live catalog: body is ${digest}, not ${revision}`);
  const providers: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isObject(providers)) throw new Error("live catalog: not a map of providers");
  const records: SourceRecord[] = [];
  for (const [provider, list] of Object.entries(providers)) {
    if (!Array.isArray(list))
      throw new Error(`live catalog: "${provider}" is not a list of records`);
    const byId = new Map<string, SourceRecord>();
    for (const record of list) {
      if (!isSourceRecord(record))
        throw new Error(`live catalog: "${provider}" holds a non-record`);
      if (record.provider !== provider) {
        throw new Error(`live catalog: record ${record.id} is not filed under its provider`);
      }
      if (record.type === "chat") byId.set(record.id, record);
    }
    records.push(...byId.values());
  }
  if (records.length === 0) throw new Error("live catalog: no chat record");
  return records;
}

/**
 * One record per provider and id. The live catalog's wins: pi.dev serves it to
 * the pinned version, after checking it against Pi's latest release.
 */
function mergeSources(live: SourceRecord[], registry: SourceRecord[]): SourceRecord[] {
  const merged = new Map<string, SourceRecord>();
  for (const record of [...registry, ...live]) {
    merged.set(`${record.provider}\u0000${record.id}`, record);
  }
  return [...merged.values()];
}

const catalogFile = (records: CatalogRecord[], sourceVersion: string, serial: number) => ({
  schema: 1,
  sdk_version: PI_SDK_VERSION,
  source_version: sourceVersion,
  serial,
  records,
});

/** The fields an instance builds a model from; the rest is weighed, never copied. */
function toCatalogRecord(source: SourceRecord): CatalogRecord {
  const { provider, api, id, name, reasoning, input, cost, contextWindow, maxTokens } = source;
  const { thinkingLevelMap, compat } = source;
  return {
    ...{ provider, api, id, name, reasoning, input, cost, contextWindow, maxTokens },
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    ...(compat === undefined ? {} : { compat }),
  } as CatalogRecord;
}

/**
 * Why this checkout must not publish `source`, or null. On top of the
 * instance's own rules: a field or an endpoint no bundled sibling has may be
 * one the model needs, the pinned code must build its request at every level,
 * and the `off` an instance derives must be what Pi sends.
 */
async function recordRefusal(source: SourceRecord): Promise<string | null> {
  const known = new Set(listPiModelsOfApi(source.api).flatMap((record) => Object.keys(record)));
  const unknown = Object.keys(source).find((key) => !known.has(key));
  if (unknown && known.size > 0) return `unknown field "${unknown}"`;
  const siblings = listPiModels(source.provider, source.api);
  if (siblings.length > 0 && !siblings.some((record) => record.baseUrl === source.baseUrl)) {
    return "served from an endpoint no bundled record of its provider uses";
  }
  let accepted;
  try {
    accepted = parseModelCatalog(JSON.stringify(catalogFile([toCatalogRecord(source)], "0", 0)));
  } catch (err) {
    return getErrorMessage(err);
  }
  const [model] = accepted.models;
  if (!model) return accepted.skipped[0]?.reason ?? "refused";
  const built = buildPiModel({
    id: model.id,
    apiShape: model.api,
    piProvider: model.provider,
    baseUrl: source.baseUrl,
    ...recordSpec(model),
  });
  // Unset first: what a run sends when no level is configured.
  const levels = piReasoningLevels(built).flatMap((level) => (level === "off" ? [] : [level]));
  for (const level of [undefined, ...levels]) {
    try {
      await capturePayload(built, level);
    } catch (err) {
      return `request not built at level ${level ?? "unset"}: ${getErrorMessage(err)}`;
    }
  }
  // An instance serves the derived `off`: a record it would misreport is
  // dropped. A shape no provider declares is never served, so neither is its `off`.
  if (SERVED_SHAPES.has(built.api) && piTakesReasoningOff(built)) {
    const derived = piReasoningOff(built);
    const observed = await observedReasoningOff(built);
    if (derived !== observed) {
      return `reasoning off: derived "${derived ?? "none"}", observed "${observed}"`;
    }
  }
  return null;
}

/** The records of `source` this checkout publishes, sorted, and the ones it drops. */
export async function selectCatalogRecords(
  source: SourceRecord[],
): Promise<{ records: CatalogRecord[]; dropped: DroppedRecord[] }> {
  const records: CatalogRecord[] = [];
  const dropped: DroppedRecord[] = [];
  for (const candidate of source) {
    const { provider, id } = candidate;
    // Additive only: a bundled id is the pinned registry's, and is not news.
    if (findPiModelsById(id).some((bundled) => bundled.provider === provider)) continue;
    const reason = await recordRefusal(candidate);
    if (reason) dropped.push({ provider, id, reason });
    else records.push(toCatalogRecord(candidate));
  }
  // Code-unit order: the same on every runner, so an unchanged set compares equal.
  const key = (r: { provider: string; id: string }) => `${r.provider}\u0000${r.id}`;
  const order = (a: Parameters<typeof key>[0], b: Parameters<typeof key>[0]) =>
    key(a) < key(b) ? -1 : 1;
  return { records: records.sort(order), dropped: dropped.sort(order) };
}

function statedSerial(payload: string): number {
  try {
    const serial: unknown = (JSON.parse(payload) as { serial?: unknown }).serial;
    return typeof serial === "number" && Number.isSafeInteger(serial) ? serial : -1;
  } catch {
    return -1;
  }
}

interface BuildOptions {
  dataDir: string;
  sourceVersion: string;
  /** The catalog pi.dev serves to the pinned version, and its revision. */
  live?: { bytes: Uint8Array; revision: string };
  previous?: { payload: string; signature: string };
  seed: string;
  publicKey?: string;
  now?: () => number;
}

export interface BuiltCatalog {
  /** Null when the published file already lists these records. */
  file: { payload: string; signature: string } | null;
  /** What the records were read from: the file's `source_version`. */
  source: string;
  records: CatalogRecord[];
  dropped: DroppedRecord[];
}

export async function buildModelCatalog(options: BuildOptions): Promise<BuiltCatalog> {
  // What a registry no later than the pinned one lists beyond it was removed.
  // The live catalog is not weighed by version: pi.dev serves it to this one.
  const later = Bun.semver.order(options.sourceVersion, PI_SDK_VERSION) > 0;
  const registry = later ? readChatRecords(options.dataDir) : [];
  const live = options.live ? readLiveChatRecords(options.live.bytes, options.live.revision) : [];
  const source = options.live
    ? `${options.sourceVersion}+pi.dev.${options.live.revision}`
    : options.sourceVersion;
  const { records, dropped } = await selectCatalogRecords(mergeSources(live, registry));

  // A published file this checkout refuses (another key, damaged bytes) is
  // published again, above its serial when it still states one.
  let previousSerial = -1;
  if (options.previous) {
    const { payload, signature } = options.previous;
    const accepted = await readModelCatalog(payload, signature, options.publicKey).catch(
      () => null,
    );
    const published = accepted ? (JSON.parse(payload) as { records: unknown }) : null;
    if (published && JSON.stringify(published.records) === JSON.stringify(records)) {
      return { file: null, source, records, dropped };
    }
    previousSerial = accepted?.serial ?? statedSerial(payload);
  }

  // A serial only grows, whatever the clock says.
  const now = Math.floor((options.now ?? Date.now)() / 1000);
  const serial = Math.max(now, previousSerial + 1);
  const payload = `${JSON.stringify(catalogFile(records, source, serial), null, 2)}\n`;
  const signature = sign(null, Buffer.from(payload), privateKeyFromSeed(options.seed)).toString(
    "base64",
  );
  // Read back as an instance reads it: a seed that is not the pinned key's fails here.
  const accepted = await readModelCatalog(payload, signature, options.publicKey);
  if (accepted.skipped.length > 0 || accepted.models.length !== records.length) {
    throw new Error(`an instance would skip ${JSON.stringify(accepted.skipped)}`);
  }
  return { file: { payload, signature }, source, records, dropped };
}

export function summarize(built: BuiltCatalog): string {
  const lines = [
    `### Model catalog for Pi ${PI_SDK_VERSION} (from ${built.source})`,
    "",
    built.file ? "Published a new file." : "Unchanged: nothing published.",
    "",
    `**${built.records.length} model(s) listed**`,
    ...built.records.map((r) => `- \`${r.provider}/${r.id}\``),
    "",
    `**${built.dropped.length} record(s) dropped**`,
    ...built.dropped.map((r) => `- \`${r.provider}/${r.id}\`: ${r.reason}`),
  ];
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      data: { type: "string" },
      "source-version": { type: "string" },
      live: { type: "string" },
      "live-revision": { type: "string" },
      out: { type: "string" },
    },
  });
  const { data: dataDir, "source-version": sourceVersion, out } = values;
  const { live: livePath, "live-revision": liveRevision } = values;
  // The workflow always passes the live catalog; leaving it out is the kill switch's
  // empty file (docs/architecture/MODEL_CATALOG.md, "Operating it").
  if (!dataDir || !sourceVersion || !out || !livePath !== !liveRevision) {
    throw new Error(
      "usage: --data <dir> --source-version <version> [--live <file> --live-revision <revision>] --out <dir>",
    );
  }
  const live = livePath ? { bytes: readFileSync(livePath), revision: liveRevision! } : undefined;
  const seed = process.env[SECRET_ENV];
  if (!seed) throw new Error(`${SECRET_ENV} is not set`);

  const path = join(out, `pi-${PI_SDK_VERSION}.json`);
  const previous = existsSync(path)
    ? {
        payload: readFileSync(path, "utf8"),
        signature: readFileSync(`${path}.sig`, "utf8").trim(),
      }
    : undefined;
  const built = await buildModelCatalog({ dataDir, sourceVersion, live, previous, seed });
  if (built.file) {
    mkdirSync(out, { recursive: true });
    writeFileSync(path, built.file.payload);
    writeFileSync(`${path}.sig`, `${built.file.signature}\n`);
  }
  const summary = summarize(built);
  process.stdout.write(summary);
  const stepSummary = process.env["GITHUB_STEP_SUMMARY"];
  if (stepSummary) writeFileSync(stepSummary, summary, { flag: "a" });
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`build-model-catalog: FAILED — ${getErrorMessage(error)}\n`);
    process.exit(1);
  }
}
