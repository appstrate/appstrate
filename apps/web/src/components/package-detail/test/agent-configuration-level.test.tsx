// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's settings sections at the level the switcher picks: in a space they edit the space's
 * value and their inherit option names the organization's choice; in « Tous les espaces » they
 * edit the organization's own value, read-only without `org-agents:configure`, and an input has
 * no lock there. A space inheriting the organization's model shows its generation settings, not
 * its own; a required input nothing fills cannot be locked. Under each setting, « Tous les
 * espaces » shows a pill counting the spaces setting their own value, and a space setting its own
 * names the organization's value with « Rétablir ».
 */

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import { reporter } from "../../../test/agent-detail.ts";
import { orgModelFixture } from "../../../test/org-model-fixture.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { $api } = await import("../../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../../../hooks/use-packages.ts");
const { AgentConfigurationTab } = await import("../agent-configuration-tab.tsx");
await i18nReady;
const { default: agentsFr } = await import("../../../locales/fr/agents.json");

const PACKAGE_ID = "@acme/reporter";
const PATH = { scope: "@acme", name: "reporter" };
const ORG = { "X-Org-Id": "org_1" };
const SPACE = { ...ORG, "X-Space-Id": "spc_a" };
const CONFIGURES = ["agents:read", "agents:configure"];

type Section = "model" | "size" | "inputs";

type Generation = { temperature?: number } | null;

type Spaces = { id: string; name: string; value: unknown; can_reset: boolean }[];

const VENTES = { id: "spc_v", name: "Ventes", value: "m_x", can_reset: true };
const MARKETING = { id: "spc_m", name: "Marketing", value: "m_x", can_reset: false };

/** A model offering the temperature setting, so the generation fields draw. */
const model = (id: string, label: string, is_default = false) =>
  orgModelFixture({
    id,
    label,
    is_default,
    generation: {
      temperature: "supported",
      reasoning: { supported: "unsupported", adaptive: null, levels: {} },
    },
  });

function renderSection(
  section: Section,
  {
    spanning,
    permissions = CONFIGURES,
    organization = {},
    space = {},
    input = {},
    overrides = {},
    noModels = false,
  }: {
    spanning: boolean;
    /** The organization has no model. */
    noModels?: boolean;
    permissions?: string[];
    /** The organization's settings of the agent. */
    organization?: {
      modelId?: string | null;
      generation?: Generation;
      run_size?: "s" | "m" | "l" | null;
      values?: object;
    };
    /** The space's reads: what it stores, and the organization's value they carry. */
    space?: {
      modelId?: string | null;
      generation?: Generation;
      run_size?: "s" | "m" | "l" | null;
      /** The organization's size as the space's size read carries it, apart from the organization's own settings. */
      organizationRunSize?: "s" | "m" | "l" | null;
    };
    /** The agent's input in the space: its `city` field, or none. */
    input?: {
      none?: boolean;
      /** What `city` is, a text otherwise. */
      field?: object;
      required?: boolean;
      authorDefault?: string;
      values?: Record<string, unknown>;
      orgValues?: Record<string, unknown>;
      locked?: string[];
    };
    /** The organization read's spaces setting their own value. */
    overrides?: {
      model?: Spaces;
      run_size?: Spaces;
      values?: Record<string, Spaces>;
    };
  },
): string {
  const qc = memberSpaceClient([testSpace("spc_a", permissions), testSpace("spc_b", permissions)]);
  qc.setQueryData($api.queryOptions("get", "/api/models", { params: { header: ORG } }).queryKey, {
    data: noModels
      ? []
      : [model("m_default", "Modèle par défaut", true), model("m_x", "Mistral Large")],
  });
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/model", {
      params: { path: PATH, header: SPACE },
    }).queryKey,
    {
      modelId: space.modelId ?? null,
      generation: space.generation ?? null,
      organization: {
        modelId: organization.modelId ?? null,
        generation: organization.generation ?? null,
      },
      in_force: {
        value: {
          modelId: space.modelId ?? organization.modelId ?? null,
          generation:
            space.modelId != null || (organization.modelId == null && space.generation != null)
              ? (space.generation ?? null)
              : (organization.generation ?? null),
        },
        source: "space",
      },
    },
  );
  if (!input.none)
    qc.setQueryData(
      $api.queryOptions("get", "/api/org-packages/{scope}/{name}/settings", {
        params: { path: PATH, header: ORG },
      }).queryKey,
      {
        packageId: PACKAGE_ID,
        modelId: organization.modelId ?? null,
        generation: organization.generation ?? null,
        run_size: organization.run_size ?? null,
        values: organization.values ?? {},
        block_user_connections: false,
        overrides: {
          model: overrides.model ?? [],
          run_size: overrides.run_size ?? [],
          block_user_connections: [],
          values: overrides.values ?? {},
        },
      },
    );
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/run-size", {
      params: { path: PATH, header: SPACE },
    }).queryKey,
    {
      run_size: space.run_size ?? null,
      in_force: { value: space.run_size ?? organization.run_size ?? "s", source: "space" },
      default_size: "s",
      applied: true,
      sandboxed: true,
      organization: { run_size: space.organizationRunSize ?? organization.run_size ?? null },
      sizes: [
        { size: "s", memory_mb: 1024, cpu: 1, allowed: true, held_size: "s" },
        { size: "m", memory_mb: 2048, cpu: 2, allowed: true, held_size: "m" },
      ],
    },
  );
  qc.setQueryData(
    packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, PACKAGE_ID).queryKey,
    reporter({
      active: true,
      input: {
        schema: {
          type: "object",
          properties: input.none
            ? {}
            : {
                city: {
                  ...(input.field ?? { type: "string" }),
                  ...(input.authorDefault ? { default: input.authorDefault } : {}),
                },
              },
          ...(input.required ? { required: ["city"] } : {}),
        },
        values: input.values ?? {},
        locked_fields: input.locked ?? [],
        organization: { values: input.orgValues ?? {} },
        in_force: {
          values: { ...input.orgValues, ...input.values },
          sources: {
            ...Object.fromEntries(
              Object.keys(input.orgValues ?? {}).map((k) => [k, "organization"]),
            ),
            ...Object.fromEntries(Object.keys(input.values ?? {}).map((k) => [k, "space"])),
          },
        },
      },
    }),
  );
  return renderInSpace(<AgentConfigurationTab packageId={PACKAGE_ID} section={section} />, {
    spanning,
    queryClient: qc,
  });
}

const SELECT = /<button[^>]*role="combobox"[^>]*>/;
/** The model picker (a popover of models), not the generation fields' selects. */
const MODEL_SELECT = /<button[^>]*role="combobox"[^>]*aria-haspopup="dialog"[^>]*>/;
/** The temperature field: its trigger, then the value it shows. */
const TEMPERATURE = /<button[^>]*id="[^"]*-temperature"[^>]*>.*?<\/button>/;
const ORG_CONFIGURES = ["agents:read", "org-agents:configure"];

describe("the inherit option", () => {
  const CASES: [string, Section, Parameters<typeof renderSection>[1], string][] = [
    [
      "in a space, names the organization's choice",
      "size",
      { spanning: false, organization: { run_size: "m" } },
      "Hériter de l’organisation (M · ",
    ],
    [
      "in a space, names the organization's default when it chose nothing for the agent",
      "size",
      { spanning: false },
      "Hériter de l’organisation (S · ",
    ],
    [
      "in a space, names the organization's model",
      "model",
      { spanning: false, organization: { modelId: "m_x" } },
      "Hériter de l’organisation (Mistral Large)",
    ],
    [
      "in « Tous les espaces », names the default alone",
      "size",
      {
        spanning: true,
        permissions: ORG_CONFIGURES,
        space: { run_size: "m", organizationRunSize: "m" },
      },
      "Hériter (S · ",
    ],
    [
      "in « Tous les espaces », names the default model alone",
      "model",
      { spanning: true, permissions: ORG_CONFIGURES },
      "Hériter (Modèle par défaut)",
    ],
  ];
  for (const [name, section, options, label] of CASES) {
    it(name, () => {
      const html = renderSection(section, options);
      expect(html).toContain(label);
      if (options.spanning) expect(html).not.toContain("Hériter de l’organisation");
    });
  }
});

describe("in « Tous les espaces »", () => {
  it("edits the organization's value", () => {
    expect(renderSection("size", { spanning: true, permissions: ORG_CONFIGURES })).toMatch(SELECT);
    expect(renderSection("model", { spanning: true, permissions: ORG_CONFIGURES })).toMatch(
      MODEL_SELECT,
    );
  });

  it("shows the organization's stored choice, not the space's", () => {
    const html = renderSection("size", {
      spanning: true,
      permissions: ORG_CONFIGURES,
      organization: { run_size: "m" },
    });
    expect(html).toContain('<span class="line-clamp-1">M · ');
    expect(html).not.toContain("Hériter");
  });

  it("reads as text named by its label, without `org-agents:configure`", () => {
    for (const [section, label, select] of [
      ["size", "M · [^<]+", SELECT],
      ["model", "Mistral Large", MODEL_SELECT],
    ] as const) {
      const html = renderSection(section, {
        spanning: true,
        organization: { modelId: "m_x", run_size: "m" },
      });
      expect(html).not.toMatch(select);
      expect(html).toMatch(
        new RegExp(`<p role="group" aria-labelledby="[^"]+" class="text-sm">${label}</p>`),
      );
      expect(html).not.toContain("Enregistrer");
    }
  });

  it("draws nothing for an agent declaring no input, without reading the organization's settings", () => {
    const html = renderSection("inputs", {
      spanning: true,
      permissions: ORG_CONFIGURES,
      input: { none: true },
    });
    // The rail hides the section; the pane waits for nothing and draws no empty note.
    expect(html).toBe("");
  });

  it("an input has no lock: locks are each space's", () => {
    const html = renderSection("inputs", { spanning: true, permissions: ORG_CONFIGURES });
    expect(html).toContain('data-testid="input-setting-city"');
    expect(html).not.toContain('id="lock-city"');
  });
});

describe("the model's generation settings in a space", () => {
  it("inheriting the organization's model, are the organization's, disabled", () => {
    const html = renderSection("model", {
      spanning: false,
      organization: { modelId: "m_x", generation: { temperature: 0.3 } },
      space: { generation: { temperature: 0.9 } },
    });
    const temperature = html.match(TEMPERATURE)?.[0];
    expect(temperature).toContain(' disabled=""');
    expect(temperature).toContain(">0.3<");
    expect(temperature).not.toContain(">0.9<");
  });

  it("naming its own model, are its own", () => {
    const html = renderSection("model", {
      spanning: false,
      organization: { modelId: "m_x", generation: { temperature: 0.3 } },
      space: { modelId: "m_default", generation: { temperature: 0.9 } },
    });
    const temperature = html.match(TEMPERATURE)?.[0];
    expect(temperature).not.toContain(' disabled=""');
    expect(temperature).toContain(">0.9<");
  });
});

describe("locking a space's input", () => {
  /** The lock checkbox of `city`. */
  const LOCK = /<button[^>]*id="lock-city"[^>]*>/;

  it("is refused while nothing fills the required field", () => {
    const html = renderSection("inputs", { spanning: false, input: { required: true } });
    expect(html.match(LOCK)?.[0]).toContain(' disabled=""');
    expect(html).toContain(
      "Un paramètre obligatoire se verrouille avec une valeur : renseignez-la d’abord.",
    );
  });

  it("is offered once the organization or the space fills it", () => {
    for (const input of [
      { required: true, orgValues: { city: "Lyon" } },
      { required: true, values: { city: "Paris" } },
    ]) {
      const html = renderSection("inputs", { spanning: false, input });
      expect(html.match(LOCK)?.[0]).not.toContain(' disabled=""');
    }
  });

  it("needs a value in a required field, a file in a file field", () => {
    const file = { type: "string", format: "uri", contentMediaType: "text/csv" };
    const files = { type: "array", items: file };
    const offered = (field: object, city: unknown) =>
      !renderSection("inputs", {
        spanning: false,
        input: { field, required: true, values: { city } },
      })
        .match(LOCK)![0]
        .includes(' disabled=""');
    for (const [field, nothing] of [
      [{ type: "string" }, ["", null]],
      [file, ["", null]],
      [files, ["", null, [], [""]]],
    ] as const) {
      for (const city of nothing)
        expect([field, city, offered(field, city)]).toEqual([field, city, false]);
    }
    expect(offered(files, ["", "upload://mars.csv"])).toBe(true);
    expect(offered(file, "upload://mars.csv")).toBe(true);
  });

  it("stays offered on a field already locked, to unlock it", () => {
    const html = renderSection("inputs", {
      spanning: false,
      input: { required: true, locked: ["city"] },
    });
    expect(html.match(LOCK)?.[0]).not.toContain(' disabled=""');
  });
});

describe("the spaces setting their own value, in « Tous les espaces »", () => {
  const PILL = /<button[^>]*data-testid="overrides-pill"[^>]*>.*?<\/button>/;

  it("counts one space under the model and the run size, its tile in the pill", () => {
    for (const [section, key] of [
      ["model", "model"],
      ["size", "run_size"],
    ] as const) {
      const pill = renderSection(section, {
        spanning: true,
        permissions: ORG_CONFIGURES,
        overrides: { [key]: [VENTES] },
      }).match(PILL)?.[0];
      expect(pill).toContain("Réécrit dans 1 espace<");
      expect(pill).toContain('data-testid="space-tile-stack"');
    }
  });

  it("counts several in the plural, even read-only", () => {
    const html = renderSection("size", {
      spanning: true,
      overrides: { run_size: [VENTES, MARKETING] },
    });
    expect(html.match(PILL)?.[0]).toContain("Réécrit dans 2 espaces");
  });

  it("draws nothing when no space sets its own", () => {
    const html = renderSection("model", { spanning: true, permissions: ORG_CONFIGURES });
    expect(html).not.toContain('data-testid="overrides-pill"');
  });

  it("sits under an input field, then the author's default, on one line", () => {
    const html = renderSection("inputs", {
      spanning: true,
      permissions: ORG_CONFIGURES,
      input: { authorDefault: "Nice" },
      overrides: { values: { city: [{ ...VENTES, value: "Paris" }] } },
    });
    expect(html).toMatch(/Réécrit dans 1 espace<\/button> · Défaut de l'auteur : Nice/);
  });
});

describe("the organization's value, in a space setting its own", () => {
  const NOTE = /<span data-testid="organization-value-note">.*?<\/span>(?=<\/div>)/;
  const RESET = 'data-testid="organization-value-reset"';

  it("is named under the model and the run size, with « Rétablir »", () => {
    for (const [html, value] of [
      [
        renderSection("model", {
          spanning: false,
          organization: { modelId: "m_x" },
          space: { modelId: "m_default" },
        }),
        "Organisation : Mistral Large",
      ],
      [
        renderSection("size", {
          spanning: false,
          organization: { run_size: "m" },
          space: { run_size: "s" },
        }),
        "Organisation : M · ",
      ],
    ] as const) {
      const note = html.match(NOTE)?.[0];
      expect(note).toContain(value);
      expect(note).toContain(RESET);
    }
  });

  it("says « même valeur » when the space's own equals it: the space still does not follow it", () => {
    const html = renderSection("size", {
      spanning: false,
      organization: { run_size: "m" },
      space: { run_size: "m" },
    });
    expect(html).toContain("(même valeur)");
    expect(html).toContain(RESET);
  });

  it("is not there while the space inherits", () => {
    const html = renderSection("size", { spanning: false, organization: { run_size: "m" } });
    expect(html).not.toContain("Organisation :");
    expect(html).not.toContain(RESET);
  });

  it("names an input's organization value, with « Rétablir », before the author's default", () => {
    const html = renderSection("inputs", {
      spanning: false,
      input: { values: { city: "Paris" }, orgValues: { city: "Lyon" }, authorDefault: "Nice" },
    });
    expect(html).toMatch(
      /Organisation : Lyon · <button[^>]*data-testid="organization-value-reset"[^>]*>Rétablir<\/button><\/span> · Défaut de l'auteur : Nice/,
    );
  });

  it("on an input, is not there when the organization has none or the space inherits", () => {
    for (const input of [{ values: { city: "Paris" } }, { orgValues: { city: "Lyon" } }]) {
      expect(renderSection("inputs", { spanning: false, input })).not.toContain("Organisation :");
    }
  });

  it("on a locked input, has no « Rétablir »: emptying the field would break the lock", () => {
    const html = renderSection("inputs", {
      spanning: false,
      input: { values: { city: "Paris" }, orgValues: { city: "Lyon" }, locked: ["city"] },
    });
    expect(html).toContain("Organisation : Lyon");
    expect(html).not.toContain(RESET);
  });
});

describe("the model section of an organization without a model", () => {
  it("says so and sends a reader who reaches the models' settings there", () => {
    const html = renderSection("model", {
      spanning: false,
      noModels: true,
      permissions: [...CONFIGURES, "models:read", "models:write"],
    });
    expect(html).toContain(agentsFr["detail.configuration.modelEmpty"]);
    expect(html).toContain(agentsFr["detail.configuration.modelEmptyAction"]);
    expect(html).toContain('href="/o/acme/settings/models"');
    expect(html).not.toMatch(MODEL_SELECT);
  });

  it("is the sentence alone for a reader reaching neither page", () => {
    const html = renderSection("model", { spanning: false, noModels: true });
    expect(html).toContain(agentsFr["detail.configuration.modelEmpty"]);
    expect(html).not.toContain("/models");
  });
});
