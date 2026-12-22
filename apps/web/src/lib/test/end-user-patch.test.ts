// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { EndUserInfo } from "../../hooks/use-end-users.ts";
import { metadataToEntries } from "../end-user-metadata.ts";
import { endUserPatch } from "../end-user-patch.ts";

const initial: EndUserInfo = {
  id: "eu_1",
  object: "end_user",
  spaceId: "spc_1",
  name: "Ada",
  email: "ada@example.com",
  externalId: null,
  metadata: { plan: "pro", seats: 30, note: null },
  createdAt: "2026-07-01T10:00:00.000Z",
  updatedAt: "2026-07-01T10:00:00.000Z",
};
const values = {
  name: "Ada",
  email: "ada@example.com",
  externalId: "",
  metadata: metadataToEntries(initial.metadata),
};

describe("endUserPatch", () => {
  it("sends nothing when no field changed", () => {
    expect(endUserPatch(initial, values)).toEqual({});
  });

  it("clears an emptied field and sends only what changed", () => {
    expect(endUserPatch(initial, { ...values, name: "  ", externalId: " crm-7 " })).toEqual({
      name: null,
      externalId: "crm-7",
    });
  });

  it("sends the metadata keys added and changed, and removes the deleted ones", () => {
    const [, seats, note] = values.metadata;
    const metadata = [{ ...seats!, value: "31" }, note!, { key: "tier", value: "gold" }];
    expect(endUserPatch(initial, { ...values, metadata })).toEqual({
      metadata: { seats: 31, tier: "gold", plan: null },
    });
  });

  it("never sends metadata nobody touched, whatever its keys", () => {
    for (const metadata of [{ " plan": "pro" }, { " plan": "a", plan: "b" }, { " ": "x" }]) {
      const stored = { ...initial, metadata };
      const edited = { ...values, name: "Bob", metadata: metadataToEntries(metadata) };
      expect(endUserPatch(stored, edited)).toEqual({ name: "Bob" });
    }
  });

  it("removes a key under its stored spelling, and trims a typed one", () => {
    const stored = { ...initial, metadata: { " plan": "a", plan: "b" } };
    const [spaced, plain] = metadataToEntries(stored.metadata);
    expect(endUserPatch(stored, { ...values, metadata: [plain!] })).toEqual({
      metadata: { " plan": null },
    });
    const metadata = [{ ...spaced!, key: " tier " }, plain!];
    expect(endUserPatch(stored, { ...values, metadata })).toEqual({
      metadata: { tier: "a", " plan": null },
    });
  });

  it("keeps a typed « null » as text instead of removing the key", () => {
    const metadata = values.metadata.map((e) => (e.key === "seats" ? { ...e, value: "null" } : e));
    expect(endUserPatch(initial, { ...values, metadata })).toEqual({ metadata: { seats: "null" } });
  });
});
