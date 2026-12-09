// SPDX-License-Identifier: Apache-2.0

/**
 * The two levels of a package's settings: what an unset value inherits at each, how the inherit
 * option names it, the notes under a setting (the spaces keeping their own value, the
 * organization's value a space hides), the model writes the editor sends at each level, and what
 * a run in a space starts from.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n";
import { sameInputValue } from "../agent-input";
import {
  effectiveModelSetting,
  effectiveProxyId,
  inheritedValue,
  inheritOptionLabel,
  inheritsGeneration,
  initialModelDraft,
  levelNote,
  orgModelBody,
  overridingSpacesNote,
  spacesBlockingOnTheirOwn,
  spaceModelBody,
} from "../setting-level";

await i18nReady;
await i18n.changeLanguage("fr");
const t = i18n.t.bind(i18n);

describe("inheritedValue", () => {
  it("in a space: the organization's choice, else its default", () => {
    expect(inheritedValue("space", "org-model", "default-model")).toBe("org-model");
    expect(inheritedValue("space", null, "default-model")).toBe("default-model");
    expect(inheritedValue("space", null, null)).toBeNull();
  });

  it("at the organization's level: its default alone, never its own choice", () => {
    expect(inheritedValue("organization", "org-model", "default-model")).toBe("default-model");
    expect(inheritedValue("organization", "org-model", null)).toBeNull();
  });
});

describe("inheritOptionLabel", () => {
  it("names the organization in a space", () => {
    expect(inheritOptionLabel(t, "space", "GPT")).toBe("Hériter de l’organisation (GPT)");
  });

  it("names only what is inherited at the organization's level", () => {
    expect(inheritOptionLabel(t, "organization", "GPT")).toBe("Hériter (GPT)");
  });

  it("says there is no default when nothing is inherited", () => {
    expect(inheritOptionLabel(t, "space", null)).toBe("Hériter de l’organisation (aucun défaut)");
    expect(inheritOptionLabel(t, "organization", null)).toBe("Hériter (aucun défaut)");
  });
});

describe("orgModelBody", () => {
  it("sends the generation settings the draft holds", () => {
    expect(orgModelBody({ modelId: "m_1", generation: { temperature: 0.2 } })).toEqual({
      modelId: "m_1",
      generation_config: { temperature: 0.2 },
    });
  });

  it("clears the generation settings when the draft holds none, and the model when inherited", () => {
    expect(orgModelBody({ modelId: null, generation: {} })).toEqual({
      modelId: null,
      generation_config: null,
    });
  });
});

describe("inheritsGeneration", () => {
  it("holds for a space inheriting the organization's own model", () => {
    expect(inheritsGeneration("space", null, "m_org")).toBe(true);
  });

  it("does not where the level names its model, or nothing names one above it", () => {
    expect(inheritsGeneration("space", "m_1", "m_org")).toBe(false);
    expect(inheritsGeneration("space", null, null)).toBe(false);
    expect(inheritsGeneration("organization", null, "m_org")).toBe(false);
  });
});

describe("spaceModelBody", () => {
  it("sends the generation settings with the space's own model", () => {
    expect(spaceModelBody({ modelId: "m_1", generation: { temperature: 0.2 } }, "m_org")).toEqual({
      modelId: "m_1",
      generation: { temperature: 0.2 },
    });
  });

  it("sends none while the space inherits the organization's model", () => {
    expect(spaceModelBody({ modelId: null, generation: { temperature: 0.2 } }, "m_org")).toEqual({
      modelId: null,
      generation: null,
    });
  });

  it("keeps them on the default model when the organization names none", () => {
    expect(spaceModelBody({ modelId: null, generation: { temperature: 0.2 } }, null)).toEqual({
      modelId: null,
      generation: { temperature: 0.2 },
    });
  });
});

describe("effectiveModelSetting", () => {
  const read = (
    modelId: string | null,
    generation: object | null,
    organization: { modelId: string | null; generation: object | null },
  ) => ({ modelId, generation, organization });

  it("takes the space's model with its own generation settings", () => {
    expect(
      effectiveModelSetting(
        read(
          "m_space",
          { temperature: 0.1 },
          { modelId: "m_org", generation: { temperature: 0.9 } },
        ),
      ),
    ).toEqual({ modelId: "m_space", generation: { temperature: 0.1 } });
  });

  it("takes the organization's model and generation settings where the space names no model", () => {
    expect(
      effectiveModelSetting(
        read(null, { temperature: 0.1 }, { modelId: "m_org", generation: { temperature: 0.9 } }),
      ),
    ).toEqual({ modelId: "m_org", generation: { temperature: 0.9 } });
  });

  it("names no model when neither level does, the space's generation settings first", () => {
    expect(
      effectiveModelSetting(
        read(null, { temperature: 0.1 }, { modelId: null, generation: { temperature: 0.9 } }),
      ),
    ).toEqual({ modelId: null, generation: { temperature: 0.1 } });
    expect(
      effectiveModelSetting(read(null, null, { modelId: null, generation: { temperature: 0.9 } })),
    ).toEqual({ modelId: null, generation: { temperature: 0.9 } });
  });

  it("is nothing before the read lands", () => {
    expect(effectiveModelSetting(undefined)).toEqual({ modelId: null, generation: null });
  });
});

describe("effectiveProxyId", () => {
  it("takes the space's proxy, else the organization's", () => {
    expect(effectiveProxyId({ proxyId: "none", organization: { proxyId: "prx_org" } })).toBe(
      "none",
    );
    expect(effectiveProxyId({ proxyId: null, organization: { proxyId: "prx_org" } })).toBe(
      "prx_org",
    );
    expect(effectiveProxyId({ proxyId: null, organization: { proxyId: null } })).toBeNull();
    expect(effectiveProxyId(undefined)).toBeNull();
  });
});

describe("initialModelDraft", () => {
  const stale = { modelId: null, generation: { temperature: 0.2 } };

  it("drops the hidden stored generation of a space inheriting the organization's model", () => {
    expect(initialModelDraft("space", stale, "m_org")).toEqual({ modelId: null, generation: {} });
  });

  it("keeps the stored draft where the generation settings are the level's own", () => {
    expect(initialModelDraft("space", stale, null)).toEqual(stale);
    const own = { modelId: "m_1", generation: { temperature: 0.2 } };
    expect(initialModelDraft("space", own, "m_org")).toEqual(own);
    expect(initialModelDraft("organization", stale, "m_org")).toEqual(stale);
  });
});

const VENTES = { id: "spc_v", name: "Ventes" };
const MARKETING = { id: "spc_m", name: "Marketing" };
const RH = { id: "spc_r", name: "RH" };

describe("overridingSpacesNote", () => {
  it("names one space in the singular, several joined in the UI language in the plural", () => {
    expect(overridingSpacesNote(t, "fr", [VENTES], "value")).toBe("Ventes garde sa propre valeur");
    expect(overridingSpacesNote(t, "fr", [VENTES, MARKETING, RH], "value")).toBe(
      "Ventes, Marketing et RH gardent leur propre valeur",
    );
    expect(overridingSpacesNote(t, "fr", [VENTES], "block")).toBe(
      "Ventes réserve déjà la création à ses administrateurs",
    );
    expect(overridingSpacesNote(t, "fr", [VENTES, MARKETING], "block")).toBe(
      "Ventes et Marketing réservent déjà la création à leurs administrateurs",
    );
  });

  it("is null when no space keeps its own", () => {
    expect(overridingSpacesNote(t, "fr", [], "value")).toBeNull();
  });

  it("speaks English with English list rules", async () => {
    await i18n.changeLanguage("en");
    try {
      const en = i18n.t.bind(i18n);
      expect(overridingSpacesNote(en, "en", [VENTES, MARKETING], "value")).toBe(
        "Ventes and Marketing keep their own value",
      );
      expect(overridingSpacesNote(en, "en", [VENTES], "block")).toBe(
        "Ventes already restricts creation to its administrators",
      );
    } finally {
      await i18n.changeLanguage("fr");
    }
  });
});

describe("spacesBlockingOnTheirOwn", () => {
  it("keeps the spaces while the organization does not block, none once it does", () => {
    expect(spacesBlockingOnTheirOwn(false, [VENTES])).toEqual([VENTES]);
    expect(spacesBlockingOnTheirOwn(true, [VENTES])).toEqual([]);
  });
});

describe("levelNote", () => {
  const note = (setting: {
    own: unknown;
    inherited: unknown;
    inheritedLabel?: string | null;
    level?: "space" | "organization";
  }) =>
    levelNote(t, "fr", setting.level ?? "space", {
      overriding: [VENTES],
      own: setting.own,
      inherited: setting.inherited,
      inheritedLabel: setting.inheritedLabel ?? null,
      same: sameInputValue,
    });

  it("at the organization's level, names the spaces keeping their own", () => {
    expect(note({ level: "organization", own: "x", inherited: "y" })).toBe(
      "Ventes garde sa propre valeur",
    );
  });

  it("in a space, names what it would inherit when its own value differs", () => {
    expect(note({ own: "m_a", inherited: "m_b", inheritedLabel: "Mistral" })).toBe(
      "Organisation : Mistral",
    );
    // Inheriting nothing is named too, as the inherit option names it.
    expect(note({ own: "m_a", inherited: null })).toBe("Organisation : aucun défaut");
  });

  it("in a space, says nothing while it inherits, equals the organization, or the organization has none", () => {
    expect(note({ own: null, inherited: "m_b" })).toBeNull();
    expect(note({ own: undefined, inherited: "m_b" })).toBeNull();
    expect(note({ own: { city: "Lyon" }, inherited: { city: "Lyon" } })).toBeNull();
    expect(note({ own: "Paris", inherited: undefined })).toBeNull();
  });
});
