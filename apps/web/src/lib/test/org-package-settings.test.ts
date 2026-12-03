// SPDX-License-Identifier: Apache-2.0

/**
 * The bodies the SPA sends for a package's organization-level settings, pinned by value (the typed
 * client checks shapes, not values), and what a space's launch resolves to.
 */

import { describe, expect, it } from "bun:test";
import {
  effectiveModelPick,
  effectiveProxyPick,
  orgBlockBody,
  orgInputsBody,
  orgModelBody,
  orgProxyBody,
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

  it("sends the input values whole, and nothing else", () => {
    expect(orgInputsBody({ city: "Paris" })).toEqual({ values: { city: "Paris" } });
    expect(orgInputsBody({})).toEqual({ values: {} });
  });

  it("sends the block flag", () => {
    expect(orgBlockBody(true)).toEqual({ block_user_connections: true });
    expect(orgBlockBody(false)).toEqual({ block_user_connections: false });
  });
});

describe("what a space resolves to", () => {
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
