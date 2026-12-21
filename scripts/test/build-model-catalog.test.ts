// SPDX-License-Identifier: Apache-2.0

/**
 * The live model catalog's producer: what it reads of a later Pi registry,
 * which records it publishes, and that an instance accepts the file it signs.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readModelCatalog } from "../../apps/api/src/services/model-catalog-overlay.ts";
import { getPiModel, listPiModels } from "../../packages/runner-pi/src/pi-model.ts";
import { PI_SDK_VERSION } from "../../packages/runner-pi/src/provider-map.ts";
import {
  buildModelCatalog,
  readChatRecords,
  readLiveChatRecords,
  selectCatalogRecords,
  summarize,
} from "../build-model-catalog.ts";

/** The pinned Pi's own data directory. */
const BUNDLED_DATA = join(
  dirname(
    Bun.resolveSync(
      "@earendil-works/pi-ai/providers/all",
      join(import.meta.dir, "../../packages/runner-pi"),
    ),
  ),
  "data",
);
const LATER = "99.0.0";
const BUNDLED_ID = "claude-sonnet-5-5";
const bundled = getPiModel("anthropic", BUNDLED_ID, "anthropic-messages")!;

/** A catalog as pi.dev serves it (typed: provider → records), named by its revision. */
function liveCatalog(providers: Record<string, unknown[]>) {
  const bytes = new TextEncoder().encode(JSON.stringify(providers));
  const revision = `sha256-${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  return { bytes, revision };
}

/** A throwaway signing key: its seed as the producer reads it, its public key as instances pin it. */
async function keyPair() {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return {
    seed: pkcs8.subarray(pkcs8.length - 32).toString("base64"),
    publicKey: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64"),
  };
}

describe("build-model-catalog", () => {
  let dataDir: string;
  let key: Awaited<ReturnType<typeof keyPair>>;
  /** A data directory holding only `anthropic.json`: the bundled records plus `extra`. */
  const withRecords = (extra: Record<string, unknown>[]) => {
    const file = JSON.parse(readFileSync(join(BUNDLED_DATA, "anthropic.json"), "utf8"));
    for (const record of extra) {
      const merged = { ...bundled, type: "chat", ...record } as Record<string, unknown>;
      const api = merged["api"] as string;
      (file[api] ??= {})[`${merged["type"]}:${merged["id"]}`] = merged;
    }
    writeFileSync(join(dataDir, "anthropic.json"), JSON.stringify(file));
  };
  const build = (over: Partial<Parameters<typeof buildModelCatalog>[0]> = {}) =>
    buildModelCatalog({ dataDir, sourceVersion: LATER, ...key, ...over });

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "model-catalog-"));
    key = await keyPair();
  });
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  // The layout is Pi's, read here without Pi's code: it must yield what the
  // pinned loader yields from the same files.
  it("reads the pinned data directory exactly as the pinned Pi does", () => {
    const records = readChatRecords(BUNDLED_DATA);
    const files = readdirSync(BUNDLED_DATA).filter((n) => !n.startsWith("."));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const provider = file.slice(0, -".json".length);
      const mine = records.filter((r) => r.provider === provider);
      const apis = [...new Set(mine.map((r) => r.api))];
      const pinned = apis.flatMap((api) => listPiModels(provider, api));
      expect(mine.map((r) => r.id).sort()).toEqual(pinned.map((r) => r.id).sort());
    }
  });

  it("refuses a directory that is not Pi's layout", () => {
    writeFileSync(join(dataDir, "anthropic.json"), JSON.stringify({ models: [] }));
    expect(() => readChatRecords(dataDir)).toThrow();
    withRecords([{ id: "misfiled", provider: "openai" }]);
    expect(() => readChatRecords(dataDir)).toThrow(/not filed under its provider and API/);
  });

  it("publishes the new records the pinned code serves, and says why it drops the others", async () => {
    withRecords([
      { id: "claude-next" },
      { id: "claude-new-word", compat: { ...bundled.compat, supportsTelepathy: true } },
      { id: "claude-new-field", routing: { region: "eu" } },
      { id: "claude-elsewhere", baseUrl: "https://other.example" },
      { id: "claude-no-limit", contextWindow: undefined },
      { id: "claude-image", type: "image" },
    ]);
    const { records, dropped } = await selectCatalogRecords(readChatRecords(dataDir));

    expect(records.map((r) => r.id)).toEqual(["claude-next"]);
    // Only what a model is built from: never an endpoint.
    expect(bundled.baseUrl).toBeTruthy();
    for (const field of ["baseUrl", "type", "headers"]) {
      expect(records[0]).not.toHaveProperty(field);
    }
    expect(Object.fromEntries(dropped.map((d) => [d.id, d.reason]))).toEqual({
      "claude-elsewhere": "served from an endpoint no bundled record of its provider uses",
      "claude-new-field": 'unknown field "routing"',
      "claude-new-word": 'unknown compat key "supportsTelepathy"',
      "claude-no-limit": expect.stringContaining("unexpected shape at records.0.contextWindow"),
    });
  });

  // An instance serves the `off` it derives; a record whose payloads say
  // otherwise is dropped (Baseten case below). Pi 1.1.0 sent adaptive thinking
  // under mid-conversation effort whatever the level, so an off-allowed Claude
  // was observed "unsent" and dropped. Pi 1.5.2 sends the disable: observed and
  // derived now agree on "disables" and the record is published.
  it("publishes an off-allowed Claude under mid-conversation effort", async () => {
    const { off: _off, ...offAllowed } = bundled.thinkingLevelMap!;
    expect(bundled.compat).toMatchObject({ supportsMidConvoEffort: true });
    withRecords([{ id: "claude-next" }, { id: "claude-off", thinkingLevelMap: offAllowed }]);
    const { records, dropped } = await selectCatalogRecords(readChatRecords(dataDir));

    expect(records.map((r) => r.id)).toEqual(["claude-next", "claude-off"]);
    expect(dropped).toEqual([]);
  });

  // The rule reads Baseten's format as a disable without looking at what the
  // record sends. Pi 1.5.2 sends `off` either through the chat-template
  // arguments or, under `supportsReasoningEffort`, as the mapped
  // `reasoning_effort`: a record with neither sends nothing and is dropped.
  it("drops a Baseten record whose `off` sends nothing the rule expects", async () => {
    const glm = getPiModel("baseten", "zai-org/GLM-5.2", "openai-completions")!;
    const { chatTemplateArgs: _args, ...compat } = glm.compat as Record<string, unknown>;
    expect(glm.compat).toMatchObject({ thinkingFormat: "baseten", supportsReasoningEffort: true });
    expect(glm.thinkingLevelMap?.off).toBe("none");
    const source = (id: string, over: Record<string, unknown> = {}) =>
      ({ ...glm, type: "chat", id, ...over }) as Parameters<typeof selectCatalogRecords>[0][0];
    const { records, dropped } = await selectCatalogRecords([
      source("zai-org/GLM-Next"),
      source("zai-org/GLM-No-Args", { compat: { ...compat, supportsReasoningEffort: false } }),
    ]);

    expect(records.map((r) => r.id)).toEqual(["zai-org/GLM-Next"]);
    expect(dropped).toEqual([
      {
        provider: "baseten",
        id: "zai-org/GLM-No-Args",
        reason: 'reasoning off: derived "disables", observed "unsent"',
      },
    ]);
  });

  it("signs a file an instance accepts whole", async () => {
    withRecords([{ id: "claude-next" }]);
    const built = await build({ now: () => 1_800_000_000_000 });
    const { payload, signature } = built.file!;

    const accepted = await readModelCatalog(payload, signature, key.publicKey);
    expect(accepted).toMatchObject({ serial: 1_800_000_000, sourceVersion: LATER, skipped: [] });
    expect(accepted.models.map((m) => `${m.provider}/${m.id}`)).toEqual(["anthropic/claude-next"]);
    expect(JSON.parse(payload)).toMatchObject({ schema: 1, sdk_version: PI_SDK_VERSION });
    expect(summarize(built)).toContain("- `anthropic/claude-next`");
  });

  // The seed is checked against the key instances pin before anything is written.
  it("publishes nothing under a seed that is not the pinned key's", async () => {
    withRecords([{ id: "claude-next" }]);
    const other = await keyPair();
    await expect(build({ seed: other.seed })).rejects.toThrow(/signature does not verify/);
  });

  it("publishes again only when the records change, and never lowers the serial", async () => {
    withRecords([{ id: "claude-next" }]);
    const first = (await build({ now: () => 2_000_000_000_000 })).file!;
    expect((await build({ previous: first })).file).toBeNull();

    withRecords([{ id: "claude-next" }, { id: "claude-next-2" }]);
    // A clock behind the published serial does not roll it back.
    const second = (await build({ previous: first, now: () => 1_000_000_000_000 })).file!;
    expect(JSON.parse(second.payload).serial).toBe(2_000_000_001);

    // A published file this checkout refuses is published again, above its serial.
    const rotated = await keyPair();
    const resigned = (await build({ previous: second, ...rotated, now: () => 0 })).file!;
    expect(JSON.parse(resigned.payload).serial).toBe(2_000_000_002);
    const damaged = { payload: "{", signature: second.signature };
    expect((await build({ previous: damaged })).file).not.toBeNull();
  });

  // What a registry no later than the pinned one lists and the pinned one
  // lacks was removed, not released.
  it("lists nothing from a registry that is not later than the pinned one", async () => {
    withRecords([{ id: "claude-next" }]);
    const built = await build({ sourceVersion: PI_SDK_VERSION });
    expect(built.records).toEqual([]);
    expect(JSON.parse(built.file!.payload).records).toEqual([]);
  });
  it("reads the catalog pi.dev serves, chat records only, and only under its revision", () => {
    const record = (over: Record<string, unknown>) => ({ ...bundled, type: "chat", ...over });
    const live = liveCatalog({
      anthropic: [
        record({ id: "claude-next", name: "first" }),
        record({ id: "claude-next", name: "last" }),
        record({ id: "claude-draw", type: "image" }),
      ],
    });
    const records = readLiveChatRecords(live.bytes, live.revision);
    expect(records.map((r) => [r.id, r["name"]])).toEqual([["claude-next", "last"]]);

    expect(() => readLiveChatRecords(live.bytes, `sha256-${"0".repeat(64)}`)).toThrow(
      /not sha256-0/,
    );
    const flat = liveCatalog({ anthropic: { "claude-next": record({}) } as unknown as unknown[] });
    expect(() => readLiveChatRecords(flat.bytes, flat.revision)).toThrow(/not a list of records/);
    const misfiled = liveCatalog({ openai: [record({ id: "claude-next" })] });
    expect(() => readLiveChatRecords(misfiled.bytes, misfiled.revision)).toThrow(
      /not filed under its provider/,
    );
  });

  // pi.dev serves the catalog to the pinned version between Pi releases: its
  // records are read whatever the latest package's version, and win on an id
  // the package also lists.
  it("publishes the live catalog's new records, ahead of the package's", async () => {
    withRecords([
      { id: "claude-next", name: "from the package" },
      { id: "claude-package", name: "from the package" },
    ]);
    const live = liveCatalog({
      anthropic: [
        { ...bundled, type: "chat" },
        { ...bundled, type: "chat", id: "claude-next", name: "from pi.dev" },
        { ...bundled, type: "chat", id: "claude-live" },
      ],
    });
    const later = await build({ live });
    expect(later.records.map((r) => [r.id, r.name])).toEqual([
      ["claude-live", bundled.name],
      ["claude-next", "from pi.dev"],
      ["claude-package", "from the package"],
    ]);

    const built = await build({ sourceVersion: PI_SDK_VERSION, live });
    expect(built.records.map((r) => r.id)).toEqual(["claude-live", "claude-next"]);
    const source = `${PI_SDK_VERSION}+pi.dev.${live.revision}`;
    expect(built.source).toBe(source);
    const accepted = await readModelCatalog(
      built.file!.payload,
      built.file!.signature,
      key.publicKey,
    );
    expect(accepted.sourceVersion).toBe(source);
  });
});
