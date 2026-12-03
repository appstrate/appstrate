// SPDX-License-Identifier: Apache-2.0

/**
 * The bodies the SPA sends for a package's organization-level settings and for a space going back
 * to them, pinned by value (the typed client checks shapes, not values), and the reading of the
 * spaces that replace the organization's setting.
 */

import { describe, expect, it } from "bun:test";
import {
  blockOverrides,
  effectiveModelPick,
  effectiveProxyPick,
  inputOverrides,
  modelOverrides,
  orgBlockBody,
  orgInputsBody,
  orgModelBody,
  orgProxyBody,
  ownInputsBody,
  proxyOverrides,
  spaceBlockResetBody,
  spaceInputResetBody,
  spaceModelResetBody,
  spaceProxyResetBody,
  type SpaceOverride,
} from "../org-package-settings.ts";

describe("the organization's writes", () => {
  it("sends the model with its generation, and null when the generation is empty", () => {
    expect(orgModelBody("mdl_1", { temperature: 0.2 })).toEqual({
      modelId: "mdl_1",
      generation_config: { temperature: 0.2 },
    });
    expect(orgModelBody(null, {})).toEqual({ modelId: null, generation_config: null });
  });

  it("sends the proxy as picked: an id, none, or null for the org-wide default", () => {
    expect(orgProxyBody("px_1")).toEqual({ proxyId: "px_1" });
    expect(orgProxyBody("none")).toEqual({ proxyId: "none" });
    expect(orgProxyBody(null)).toEqual({ proxyId: null });
  });

  it("sends both input members whole", () => {
    expect(orgInputsBody({ city: "Paris" }, ["city"])).toEqual({
      values: { city: "Paris" },
      locked_fields: ["city"],
    });
  });

  it("sends the block flag", () => {
    expect(orgBlockBody(true)).toEqual({ block_user_connections: true });
    expect(orgBlockBody(false)).toEqual({ block_user_connections: false });
  });
});

describe("a space going back to the organization", () => {
  it("clears the model together with its generation", () => {
    expect(spaceModelResetBody()).toEqual({ modelId: null, generation: null });
  });

  it("clears the proxy pick and the block flag", () => {
    expect(spaceProxyResetBody()).toEqual({ proxyId: null });
    expect(spaceBlockResetBody()).toEqual({ block_user_connections: false });
  });

  it("removes one field's value from the space's own document and keeps the rest", () => {
    const own = { values: { city: "Lyon", tone: "formal" }, locked_fields: ["tone"] };
    expect(spaceInputResetBody(own, "city")).toEqual({
      values: { tone: "formal" },
      locked_fields: ["tone"],
    });
    // The document read is not mutated.
    expect(own.values).toEqual({ city: "Lyon", tone: "formal" });
  });
});

describe("the space's own input document as saved", () => {
  it("leaves out a field the organization locks, value and lock alike", () => {
    expect(
      ownInputsBody({ values: { city: "Lyon", tone: "formal" }, locked_fields: ["city", "tone"] }, [
        "city",
      ]),
    ).toEqual({ values: { tone: "formal" }, locked_fields: ["tone"] });
  });

  it("is the draft unchanged when the organization locks nothing", () => {
    const draft = { values: { city: "Lyon" }, locked_fields: ["city"] };
    expect(ownInputsBody(draft, [])).toEqual(draft);
  });
});

describe("the spaces that replace the organization's setting", () => {
  const overrides: SpaceOverride[] = [
    { spaceId: "spc_a", modelId: "mdl_1" },
    { spaceId: "spc_b", generation_config: { temperature: 0.1 } },
    { spaceId: "spc_c", proxyId: "none" },
    { spaceId: "spc_d", values: { city: "Lyon" }, block_user_connections: true },
    { spaceId: "spc_e", locked_fields: ["city"] },
  ];

  it("lists the spaces setting a model or generation, a proxy, a block, or a field's value", () => {
    expect(modelOverrides(overrides).map((o) => o.spaceId)).toEqual(["spc_a", "spc_b"]);
    expect(proxyOverrides(overrides).map((o) => o.spaceId)).toEqual(["spc_c"]);
    expect(blockOverrides(overrides).map((o) => o.spaceId)).toEqual(["spc_d"]);
    expect(inputOverrides(overrides, "city").map((o) => [o.override.spaceId, o.value])).toEqual([
      ["spc_d", "Lyon"],
    ]);
    expect(inputOverrides(overrides, "tone")).toEqual([]);
  });
});

describe("what a space reads of the levels above it", () => {
  it("takes the space's model, else the organization's, and the generation of the layer naming it", () => {
    const organization = { modelId: "mdl_org", generation: { temperature: 0.5 } };
    expect(effectiveModelPick({ modelId: null, generation: null, organization })).toEqual({
      modelId: "mdl_org",
      generation: { temperature: 0.5 },
    });
    expect(effectiveModelPick({ modelId: "mdl_own", generation: null, organization })).toEqual({
      modelId: "mdl_own",
      generation: null,
    });
  });

  it("takes the space's proxy, else the organization's", () => {
    expect(effectiveProxyPick({ proxyId: null, organization: { proxyId: "px_org" } })).toBe(
      "px_org",
    );
    expect(effectiveProxyPick({ proxyId: "none", organization: { proxyId: "px_org" } })).toBe(
      "none",
    );
  });
});
