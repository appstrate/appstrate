// SPDX-License-Identifier: Apache-2.0

/**
 * The live model catalog's producer: what it reads of the catalog pi.dev serves
 * to the pinned Pi version, which records it publishes, and that an instance
 * accepts the file it signs.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { readModelCatalog } from "../../apps/api/src/services/model-catalog-overlay.ts";
import { getPiModel } from "../../packages/runner-pi/src/pi-model.ts";
import { PI_SDK_VERSION } from "../../packages/runner-pi/src/provider-map.ts";
import {
  buildModelCatalog,
  readChatRecords,
  selectCatalogRecords,
  summarize,
} from "../build-model-catalog.ts";

const bundled = getPiModel("anthropic", "claude-sonnet-5-5", "anthropic-messages")!;

/** A catalog as pi.dev serves it: provider → records, a bundled record first. */
function catalog(extra: Record<string, unknown>[], providers: Record<string, unknown> = {}) {
  const records = [bundled, ...extra].map((record) => ({ ...bundled, type: "chat", ...record }));
  return new TextEncoder().encode(JSON.stringify({ anthropic: records, ...providers }));
}

const revisionOf = (bytes: Uint8Array) =>
  `sha256-${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;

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
  let key: Awaited<ReturnType<typeof keyPair>>;
  const build = (bytes: Uint8Array, over: Partial<Parameters<typeof buildModelCatalog>[0]> = {}) =>
    buildModelCatalog({ catalog: bytes, ...key, ...over });

  beforeAll(async () => {
    key = await keyPair();
  });

  it("reads the chat records of the catalog, the last of an id winning, named by its hash", () => {
    const bytes = catalog([
      { id: "claude-next", name: "first" },
      { id: "claude-next", name: "last" },
      { id: "claude-draw", type: "image" },
    ]);
    const { revision, records } = readChatRecords(bytes);

    expect(revision).toBe(revisionOf(bytes));
    expect(records.map((r) => [r.id, r["name"]])).toEqual([
      [bundled.id, bundled.name],
      ["claude-next", "last"],
    ]);
  });

  it("refuses a body that is not Pi's catalog layout", () => {
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    expect(() => readChatRecords(encode([]))).toThrow(/not a map of providers/);
    expect(() => readChatRecords(encode({ anthropic: {} }))).toThrow(/not a list of records/);
    expect(() => readChatRecords(encode({ anthropic: [{ id: "x" }] }))).toThrow(/non-record/);
    expect(() => readChatRecords(catalog([], { openai: [{ ...bundled, type: "chat" }] }))).toThrow(
      /not filed under its provider/,
    );
  });

  it("publishes the new records the pinned code serves, and says why it drops the others", async () => {
    const bytes = catalog([
      { id: "claude-next" },
      { id: "claude-new-word", compat: { ...bundled.compat, supportsTelepathy: true } },
      { id: "claude-new-field", routing: { region: "eu" } },
      { id: "claude-elsewhere", baseUrl: "https://other.example" },
      { id: "claude-no-limit", contextWindow: undefined },
      { id: "claude-image", type: "image" },
    ]);
    const { records, dropped } = await selectCatalogRecords(readChatRecords(bytes).records);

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
    const bytes = catalog([
      { id: "claude-next" },
      { id: "claude-off", thinkingLevelMap: offAllowed },
    ]);
    const { records, dropped } = await selectCatalogRecords(readChatRecords(bytes).records);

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

  it("drops a Google model served outside generateContent, bundled by Pi or not", async () => {
    const neon = getPiModel("google", "gemini-4-neon", "google-generative-ai")!;
    const source = (id: string) =>
      ({ ...neon, type: "chat", id }) as Parameters<typeof selectCatalogRecords>[0][0];
    const ids = ["deep-research-next", "deep-research-preview-04-2026"];
    const { records, dropped } = await selectCatalogRecords(["gemini-4-next", ...ids].map(source));

    expect(records.map((r) => r.id)).toEqual(["gemini-4-next"]);
    const reason = "served by an API the pinned code does not call";
    expect(dropped).toEqual(ids.map((id) => ({ provider: "google", id, reason })));
  });

  it("signs a file an instance accepts whole", async () => {
    const bytes = catalog([{ id: "claude-next" }]);
    const built = await build(bytes, { now: () => 1_800_000_000_000 });
    const { payload, signature } = built.file!;

    const accepted = await readModelCatalog(payload, signature, key.publicKey);
    expect(accepted).toMatchObject({
      serial: 1_800_000_000,
      sourceVersion: revisionOf(bytes),
      skipped: [],
    });
    expect(accepted.models.map((m) => `${m.provider}/${m.id}`)).toEqual(["anthropic/claude-next"]);
    expect(JSON.parse(payload)).toMatchObject({ schema: 1, sdk_version: PI_SDK_VERSION });
    expect(summarize(built)).toContain("- `anthropic/claude-next`");
  });

  // The seed is checked against the key instances pin before anything is written.
  it("publishes nothing under a seed that is not the pinned key's", async () => {
    const other = await keyPair();
    await expect(build(catalog([{ id: "claude-next" }]), { seed: other.seed })).rejects.toThrow(
      /signature does not verify/,
    );
  });

  it("publishes again only when the records change, and never lowers the serial", async () => {
    const one = catalog([{ id: "claude-next" }]);
    const first = (await build(one, { now: () => 2_000_000_000_000 })).file!;
    expect((await build(one, { previous: first })).file).toBeNull();

    const two = catalog([{ id: "claude-next" }, { id: "claude-next-2" }]);
    // A clock behind the published serial does not roll it back.
    const second = (await build(two, { previous: first, now: () => 1_000_000_000_000 })).file!;
    expect(JSON.parse(second.payload).serial).toBe(2_000_000_001);

    // A published file this checkout refuses is published again, above its serial.
    const rotated = await keyPair();
    const resigned = (await build(two, { previous: second, ...rotated, now: () => 0 })).file!;
    expect(JSON.parse(resigned.payload).serial).toBe(2_000_000_002);
    const damaged = { payload: "{", signature: second.signature };
    expect((await build(two, { previous: damaged })).file).not.toBeNull();
  });

  // The kill switch (docs/architecture/MODEL_CATALOG.md, "Operating it").
  it("signs an empty file from an empty catalog", async () => {
    const built = await build(new TextEncoder().encode("{}"));
    expect(built.records).toEqual([]);
    expect(JSON.parse(built.file!.payload).records).toEqual([]);
  });
});
