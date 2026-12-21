#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * Build and sign the live model catalog for this checkout's Pi version
 * (`docs/architecture/MODEL_CATALOG.md`): the models the catalog Pi serves to
 * that version records that the pinned Pi code can serve.
 *
 *   bun run build:model-catalog --catalog <file> --out <dir>
 *
 * `--catalog` is the body of `https://pi.dev/api/models?pi-version=<version>&types=chat,image,classifier`,
 * read as JSON. Writes `pi-<PI_SDK_VERSION>.json` and its `.sig` under `--out`
 * unless the file there already lists the same records under a signature this
 * checkout accepts. `MODEL_CATALOG_SIGNING_KEY` is the base64 raw Ed25519
 * seed; a key pair comes from `bun scripts/sign-firecracker-manifest.ts --generate`.
 */

import { sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

/** A record of Pi's catalog, as Pi wrote it. */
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
 * The chat records of Pi's catalog, in its typed representation: provider →
 * records, the last record of an id winning. Any other layout throws. The
 * catalog is named by the SHA-256 of its bytes, the revision pi.dev serves it under.
 */
export function readChatRecords(bytes: Uint8Array): { revision: string; records: SourceRecord[] } {
  const providers: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isObject(providers)) throw new Error("catalog: not a map of providers");
  const records: SourceRecord[] = [];
  for (const [provider, list] of Object.entries(providers)) {
    if (!Array.isArray(list)) throw new Error(`catalog: "${provider}" is not a list of records`);
    const byId = new Map<string, SourceRecord>();
    for (const record of list) {
      if (!isSourceRecord(record)) throw new Error(`catalog: "${provider}" holds a non-record`);
      if (record.provider !== provider) {
        throw new Error(`catalog: record ${record.id} is not filed under its provider`);
      }
      if (record.type === "chat") byId.set(record.id, record);
    }
    records.push(...byId.values());
  }
  const revision = `sha256-${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  return { revision, records };
}

const catalogFile = (records: CatalogRecord[], revision: string, serial: number) => ({
  schema: 1,
  sdk_version: PI_SDK_VERSION,
  source_version: revision,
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
  /** The catalog pi.dev serves to the pinned version, as it served it. */
  catalog: Uint8Array;
  previous?: { payload: string; signature: string };
  seed: string;
  publicKey?: string;
  now?: () => number;
}

export interface BuiltCatalog {
  /** Null when the published file already lists these records. */
  file: { payload: string; signature: string } | null;
  /** The catalog's revision: the file's `source_version`. */
  revision: string;
  records: CatalogRecord[];
  dropped: DroppedRecord[];
}

export async function buildModelCatalog(options: BuildOptions): Promise<BuiltCatalog> {
  const { revision, records: source } = readChatRecords(options.catalog);
  const { records, dropped } = await selectCatalogRecords(source);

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
      return { file: null, revision, records, dropped };
    }
    previousSerial = accepted?.serial ?? statedSerial(payload);
  }

  // A serial only grows, whatever the clock says.
  const now = Math.floor((options.now ?? Date.now)() / 1000);
  const serial = Math.max(now, previousSerial + 1);
  const payload = `${JSON.stringify(catalogFile(records, revision, serial), null, 2)}\n`;
  const signature = sign(null, Buffer.from(payload), privateKeyFromSeed(options.seed)).toString(
    "base64",
  );
  // Read back as an instance reads it: a seed that is not the pinned key's fails here.
  const accepted = await readModelCatalog(payload, signature, options.publicKey);
  if (accepted.skipped.length > 0 || accepted.models.length !== records.length) {
    throw new Error(`an instance would skip ${JSON.stringify(accepted.skipped)}`);
  }
  return { file: { payload, signature }, revision, records, dropped };
}

export function summarize(built: BuiltCatalog): string {
  const lines = [
    `### Model catalog for Pi ${PI_SDK_VERSION} (catalog ${built.revision})`,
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
      catalog: { type: "string" },
      out: { type: "string" },
    },
  });
  const { catalog: catalogPath, out } = values;
  if (!catalogPath || !out) throw new Error("usage: --catalog <file> --out <dir>");
  const seed = process.env[SECRET_ENV];
  if (!seed) throw new Error(`${SECRET_ENV} is not set`);

  const path = join(out, `pi-${PI_SDK_VERSION}.json`);
  const previous = existsSync(path)
    ? {
        payload: readFileSync(path, "utf8"),
        signature: readFileSync(`${path}.sig`, "utf8").trim(),
      }
    : undefined;
  const built = await buildModelCatalog({ catalog: readFileSync(catalogPath), previous, seed });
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
