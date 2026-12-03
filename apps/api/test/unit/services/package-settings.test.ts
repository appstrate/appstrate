// SPDX-License-Identifier: Apache-2.0

/**
 * The effective package settings, in memory: each row of the rule table in
 * `services/package-settings.ts`.
 */

import { describe, expect, it } from "bun:test";
import { effectivePackageSettings } from "../../../src/services/package-settings.ts";

type StoredPackageSettings = NonNullable<Parameters<typeof effectivePackageSettings>[0]>;

function row(partial: {
  modelId?: string | null;
  generationConfig?: StoredPackageSettings["generationConfig"];
  proxyId?: string | null;
  values?: Record<string, unknown>;
  locked?: string[];
}): StoredPackageSettings {
  return {
    modelId: partial.modelId ?? null,
    generationConfig: partial.generationConfig ?? null,
    proxyId: partial.proxyId ?? null,
    inputSettings: { values: partial.values ?? {}, locked: partial.locked ?? [] },
    blockUserConnections: false,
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
  });

  describe("model", () => {
    it("is the organization's when the space sets none", () => {
      const effective = effectivePackageSettings(row({ modelId: "m-org" }), row({}));
      expect(effective.modelId).toBe("m-org");
    });

    it("is the space's when it sets one, and the organization's stays visible", () => {
      const effective = effectivePackageSettings(
        row({ modelId: "m-org" }),
        row({ modelId: "m-space" }),
      );
      expect(effective.modelId).toBe("m-space");
      expect(effective.org.modelId).toBe("m-org");
      expect(effective.own.modelId).toBe("m-space");
    });

    it("is not inherited from an organization that names none", () => {
      const effective = effectivePackageSettings(row({}), row({}));
      expect(effective.modelId).toBeNull();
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
    });

    it("follows the space's model: a space that sets only modelId drops the organization's generation", () => {
      const effective = effectivePackageSettings(
        row({ modelId: "m-org", generationConfig: orgGeneration }),
        row({ modelId: "m-space" }),
      );
      expect(effective.generationConfig).toBeNull();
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
    });

    it("\"none\" is a real value: the space's wins over the organization's proxy", () => {
      const effective = effectivePackageSettings(
        row({ proxyId: "px-org" }),
        row({ proxyId: "none" }),
      );
      expect(effective.proxyId).toBe("none");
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
    });

    it("takes the space's value for a field the organization locks, the field staying locked", () => {
      const effective = effectivePackageSettings(
        row({ values: { a: 1 }, locked: ["a"] }),
        row({ values: { a: 99, b: 2 } }),
      );
      expect(effective.values).toEqual({ a: 99, b: 2 });
      expect(effective.locked).toEqual(["a"]);
    });

    it("takes the union of both levels' locks, organization's first, deduped", () => {
      const effective = effectivePackageSettings(
        row({ locked: ["b", "a"] }),
        row({ locked: ["c", "a"] }),
      );
      expect(effective.locked).toEqual(["b", "a", "c"]);
    });
  });
});
