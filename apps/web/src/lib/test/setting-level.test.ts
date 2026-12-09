// SPDX-License-Identifier: Apache-2.0

/**
 * The two levels of a package's settings: what an unset value inherits at each, how the inherit
 * option names it, the overrides popover's rows and reset bodies, the note under a setting a space
 * sets itself, the model writes the editor sends at each level, and what a run in a space starts
 * from.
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
  orgModelBody,
  organizationValueNote,
  overrideRows,
  overridingModelName,
  resetAll,
  resetBody,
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

const VENTES = { id: "spc_v", name: "Ventes", value: "m_a", can_reset: true };
const MARKETING = { id: "spc_m", name: "Marketing", value: "m_org", can_reset: true };
const RH = { id: "spc_r", name: "RH", value: "m_b", can_reset: false };

describe("resetBody", () => {
  it("sends the setting and the spaces, no field", () => {
    expect(resetBody({ setting: "proxy" }, ["spc_v", "spc_m"])).toEqual({
      setting: "proxy",
      space_ids: ["spc_v", "spc_m"],
    });
    expect(resetBody({ setting: "block_user_connections" }, ["spc_v"])).toEqual({
      setting: "block_user_connections",
      space_ids: ["spc_v"],
    });
  });

  it("names the input field with `value`", () => {
    expect(resetBody({ setting: "value", field: "city" }, ["spc_v"])).toEqual({
      setting: "value",
      field: "city",
      space_ids: ["spc_v"],
    });
  });
});

describe("overrideRows", () => {
  const rows = overrideRows([VENTES, MARKETING, RH], "m_org", (value) => `<${String(value)}>`);

  it("names each space's value as its setting does, and says when it equals the organization's", () => {
    expect(rows).toEqual([
      {
        id: "spc_v",
        name: "Ventes",
        label: "<m_a>",
        sameAsOrganization: false,
        canReset: true,
        locked: false,
      },
      {
        id: "spc_m",
        name: "Marketing",
        label: "<m_org>",
        sameAsOrganization: true,
        canReset: true,
        locked: false,
      },
      {
        id: "spc_r",
        name: "RH",
        label: "<m_b>",
        sameAsOrganization: false,
        canReset: false,
        locked: false,
      },
    ]);
  });

  it("compares structured values with the setting's own equality", () => {
    const city = { id: "spc_v", name: "Ventes", value: { city: "Lyon" }, can_reset: true };
    expect(overrideRows([city], { city: "Lyon" }, String)[0]?.sameAsOrganization).toBe(false);
    expect(
      overrideRows([city], { city: "Lyon" }, String, sameInputValue)[0]?.sameAsOrganization,
    ).toBe(true);
  });
});

describe("resetAll", () => {
  const rows = overrideRows([VENTES, MARKETING, RH], "m_org", String);

  it("resets the spaces the caller may configure, naming them, then counts the ones only read", () => {
    expect(resetAll(t, "fr", rows, "Mistral")).toEqual({
      ids: ["spc_v", "spc_m"],
      description:
        "Ventes et Marketing reprendront la valeur de l’organisation (Mistral) et perdront la leur. 1 espace que vous ne pouvez que consulter garde la sienne.",
    });
  });

  it("leaves out a space locking the field, counted apart from the ones only read", () => {
    const LOCKING = {
      id: "spc_l",
      name: "Juridique",
      value: "m_c",
      can_reset: false,
      locked: true,
    };
    const all = resetAll(t, "fr", overrideRows([VENTES, LOCKING, RH], "m_org", String), "Mistral");
    expect(all).toEqual({
      ids: ["spc_v"],
      description:
        "Ventes reprendra la valeur de l’organisation (Mistral) et perdra la sienne. 1 espace qui verrouille le champ garde la sienne. 1 espace que vous ne pouvez que consulter garde la sienne.",
    });
  });

  it("speaks in the singular, with nothing kept", () => {
    expect(resetAll(t, "fr", rows.slice(0, 1), "Mistral").description).toBe(
      "Ventes reprendra la valeur de l’organisation (Mistral) et perdra la sienne.",
    );
  });

  it("speaks English with English list rules", async () => {
    await i18n.changeLanguage("en");
    try {
      expect(resetAll(i18n.t.bind(i18n), "en", rows, "Mistral").description).toBe(
        "Ventes and Marketing will take the organization’s value (Mistral) and lose their own. 1 space you can only view keeps its own.",
      );
    } finally {
      await i18n.changeLanguage("fr");
    }
  });
});

describe("overridingModelName", () => {
  it("names a space's model, or its own generation settings when it names none", () => {
    const name = (id: string) => (id === "m_x" ? "Mistral Large" : id);
    expect(overridingModelName(t, "m_x", name)).toBe("Mistral Large");
    expect(overridingModelName(t, null, name)).toBe("Réglages de génération propres");
  });
});

describe("organizationValueNote", () => {
  const note = (setting: { own: unknown; inherited: unknown; inheritedLabel?: string | null }) =>
    organizationValueNote(t, {
      own: setting.own,
      inherited: setting.inherited,
      inheritedLabel: setting.inheritedLabel ?? null,
      same: sameInputValue,
    });

  it("names what the space would inherit when its own value differs", () => {
    expect(note({ own: "m_a", inherited: "m_b", inheritedLabel: "Mistral" })).toBe(
      "Organisation : Mistral",
    );
    // Inheriting nothing is named too, as the inherit option names it.
    expect(note({ own: "m_a", inherited: null })).toBe("Organisation : aucun défaut");
  });

  it("says « même valeur » when its own equals it: the space still does not follow it", () => {
    expect(
      note({ own: { city: "Lyon" }, inherited: { city: "Lyon" }, inheritedLabel: "Lyon" }),
    ).toBe("Organisation : Lyon (même valeur)");
  });

  it("says nothing while the space inherits, or when the organization holds nothing", () => {
    expect(note({ own: null, inherited: "m_b" })).toBeNull();
    expect(note({ own: undefined, inherited: "m_b" })).toBeNull();
    expect(note({ own: "Paris", inherited: undefined })).toBeNull();
  });
});
