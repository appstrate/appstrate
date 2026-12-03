// SPDX-License-Identifier: Apache-2.0

/**
 * The effective package settings, in memory: each row of the rule table in
 * `services/package-settings.ts`, and the provenance a UI labels
 * "inherited from the organization".
 */

import { describe, expect, it } from "bun:test";
import {
  effectivePackageSettings,
  type StoredPackageSettings,
} from "../../../src/services/package-settings.ts";

function row(partial: {
  modelId?: string | null;
  generationConfig?: StoredPackageSettings["generationConfig"];
  proxyId?: string | null;
  values?: Record<string, unknown>;
  locked?: string[];
  block?: boolean;
}): StoredPackageSettings {
  return {
    modelId: partial.modelId ?? null,
    generationConfig: partial.generationConfig ?? null,
    proxyId: partial.proxyId ?? null,
    inputSettings: { values: partial.values ?? {}, locked: partial.locked ?? [] },
    blockUserConnections: partial.block ?? false,
  };
}

describe("effectivePackageSettings", () => {
  it("contributes nothing from a missing row at either level", () => {
    const effective = effectivePackageSettings(null, undefined);
    expect(effective).toMatchObject({
      modelId: null,
      generationConfig: null,
      proxyId: null,
      values: {},
      locked: [],
      blockUserConnections: false,
    });
    expect(effective.fromOrg).toEqual({
      model: false,
      generation: false,
      proxy: false,
      values: [],
      locked: [],
      block: false,
    });
  });

  describe("model", () => {
    it("is the organization's when the space sets none", () => {
      const effective = effectivePackageSettings(row({ modelId: "m-org" }), row({}));
      expect(effective.modelId).toBe("m-org");
      expect(effective.fromOrg.model).toBe(true);
    });

    it("is the space's when it sets one, and the organization's stays visible", () => {
      const effective = effectivePackageSettings(
        row({ modelId: "m-org" }),
        row({ modelId: "m-space" }),
      );
      expect(effective.modelId).toBe("m-space");
      expect(effective.org.modelId).toBe("m-org");
      expect(effective.own.modelId).toBe("m-space");
      expect(effective.fromOrg.model).toBe(false);
    });

    it("is not inherited from an organization that names none", () => {
      const effective = effectivePackageSettings(row({}), row({}));
      expect(effective.modelId).toBeNull();
      expect(effective.fromOrg.model).toBe(false);
    });
  });

  describe("generation", () => {
    const orgGeneration = { temperature: 0.1 };
    const spaceGeneration = { temperature: 0.9 };

    it("follows the organization when the space names neither model nor generation", () => {
      const effective = effectivePackageSettings(
        row({ modelId: "m-org", generationConfig: orgGeneration }),
        row({ proxyId: "p" }),
      );
      expect(effective.generationConfig).toEqual(orgGeneration);
      expect(effective.fromOrg.generation).toBe(true);
    });

    it("follows the space's model: a space that sets only modelId drops the organization's generation", () => {
      const effective = effectivePackageSettings(
        row({ modelId: "m-org", generationConfig: orgGeneration }),
        row({ modelId: "m-space" }),
      );
      expect(effective.generationConfig).toBeNull();
      expect(effective.fromOrg.generation).toBe(false);
    });

    it("follows the space when it sets its own generation alone", () => {
      const effective = effectivePackageSettings(
        row({ modelId: "m-org", generationConfig: orgGeneration }),
        row({ generationConfig: spaceGeneration }),
      );
      expect(effective.modelId).toBe("m-org");
      expect(effective.generationConfig).toEqual(spaceGeneration);
    });
  });

  describe("proxy", () => {
    it("is the organization's when the space sets none", () => {
      const effective = effectivePackageSettings(row({ proxyId: "px-org" }), null);
      expect(effective.proxyId).toBe("px-org");
      expect(effective.fromOrg.proxy).toBe(true);
    });

    it("\"none\" is a real value: the space's wins over the organization's proxy", () => {
      const effective = effectivePackageSettings(
        row({ proxyId: "px-org" }),
        row({ proxyId: "none" }),
      );
      expect(effective.proxyId).toBe("none");
      expect(effective.fromOrg.proxy).toBe(false);
    });

    it('an organization-level "none" is inherited as is', () => {
      expect(effectivePackageSettings(row({ proxyId: "none" }), null).proxyId).toBe("none");
    });
  });

  describe("input values and locks", () => {
    it("merges per field, the space's over the organization's", () => {
      const effective = effectivePackageSettings(
        row({ values: { a: 1, b: 2 } }),
        row({ values: { b: 20, c: 30 } }),
      );
      expect(effective.values).toEqual({ a: 1, b: 20, c: 30 });
      expect(effective.fromOrg.values).toEqual(["a"]);
    });

    it("keeps the organization's value for a field the organization locks, ignoring the space's entry", () => {
      const effective = effectivePackageSettings(
        row({ values: { a: 1 }, locked: ["a"] }),
        row({ values: { a: 99, b: 2 } }),
      );
      expect(effective.values).toEqual({ a: 1, b: 2 });
      expect(effective.fromOrg.values).toEqual(["a"]);
    });

    it("leaves a field the organization locks with no value when the organization has none", () => {
      const effective = effectivePackageSettings(
        row({ locked: ["a"] }),
        row({ values: { a: 99, b: 2 } }),
      );
      expect(effective.values).toEqual({ b: 2 });
      expect(effective.locked).toEqual(["a"]);
    });

    it("takes the union of both levels' locks, organization's first, deduped", () => {
      const effective = effectivePackageSettings(
        row({ locked: ["b", "a"] }),
        row({ locked: ["c", "a"] }),
      );
      expect(effective.locked).toEqual(["b", "a", "c"]);
      expect(effective.fromOrg.locked).toEqual(["b", "a"]);
    });

    it("never lets a space entry named like an Object prototype member through", () => {
      const effective = effectivePackageSettings(
        row({ locked: ["__proto__"] }),
        row({ values: JSON.parse('{"__proto__": 1, "ok": 2}') as Record<string, unknown> }),
      );
      expect(Object.keys(effective.values)).toEqual(["ok"]);
    });
  });

  describe("blockUserConnections", () => {
    it.each([
      { org: false, space: false, expected: false },
      { org: true, space: false, expected: true },
      { org: false, space: true, expected: true },
      { org: true, space: true, expected: true },
    ])("org $org / space $space => $expected", ({ org, space, expected }) => {
      const effective = effectivePackageSettings(row({ block: org }), row({ block: space }));
      expect(effective.blockUserConnections).toBe(expected);
      expect(effective.fromOrg.block).toBe(org);
    });

    it("a space with no row cannot lift the organization's block", () => {
      expect(effectivePackageSettings(row({ block: true }), null).blockUserConnections).toBe(true);
    });
  });
});
