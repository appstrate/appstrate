// SPDX-License-Identifier: Apache-2.0

/**
 * The one toast a launch (or a schedule write) makes of its `warnings[]`: the
 * integrations the run starts without, each named once, by display name — and
 * why, read from each item's `code` (and `source` for a chosen none).
 */

import { afterAll, describe, expect, it } from "bun:test";
import {
  CONNECTION_RESOLUTION_SOURCES,
  CONNECTION_RESOLUTION_WARNING_CODES,
} from "@appstrate/core/integration";
import i18n, { i18nReady } from "../../i18n.ts";
import { ALL_SPACES, studioPath } from "../addresses.ts";
import {
  connectActionHelps,
  connectActionHref,
  isViewersLaunch,
  launchReadinessSpace,
  launchWarningsToast,
  noneChosenBy,
  skillScriptsToast,
  skillsContextToast,
  timeoutToast,
  warnedIntegrationIds,
  type LaunchWarning,
} from "../launch-warnings.ts";

await i18nReady;
afterAll(async () => {
  await i18n.changeLanguage("fr");
});

const warning = (id: string, over: Partial<LaunchWarning> = {}): LaunchWarning => ({
  field: `integrations.${id}`,
  code: "not_connected",
  message: "not connected",
  ...over,
});

const NAMES: Record<string, string> = { "@acme/gmail": "Gmail", "@acme/slack": "Slack" };
const nameOf = (id: string) => NAMES[id] ?? id;
/** Whether « Connecter » helps, where every integration may take a new connection unless `canAdd` says not. */
const helps = (warnings: LaunchWarning[], canAdd: (id: string) => boolean = () => true) =>
  connectActionHelps(warnings, canAdd);

const SHARED = {
  id: "c1",
  label: "Équipe",
  account_id: "team@acme.test",
  owned_by_actor: false,
  needs_reconnection: false,
  scopes_granted: [],
  missing_scopes: [],
  extra_scopes: [],
  refused_broader: false,
};

describe("launchWarningsToast", () => {
  it("says nothing when the launch reports nothing", async () => {
    await i18n.changeLanguage("fr");
    expect(launchWarningsToast({ kind: "run", warnings: [], nameOf })).toBeNull();
  });

  it("names one integration, by display name, in one toast", async () => {
    await i18n.changeLanguage("fr");
    expect(
      launchWarningsToast({
        kind: "run",
        warnings: [warning("@acme/gmail", { auth_key: "oauth" })],
        nameOf,
      }),
    ).toEqual({
      message: "Ce run s'exécute sans l'intégration Gmail",
      description: "Elle n'est pas connectée ; l'agent en est informé.",
    });
  });

  it("lists several integrations once each, in the server's order, falling back to the id", async () => {
    await i18n.changeLanguage("fr");
    const toast = launchWarningsToast({
      kind: "run",
      warnings: [
        warning("@acme/slack", { auth_key: "oauth" }),
        warning("@acme/gmail", { auth_key: "oauth" }),
        warning("@acme/slack", { code: "integration_not_active" }),
        warning("@acme/notion", { auth_key: "api_key" }),
      ],
      nameOf,
    });
    expect(toast?.message).toBe(
      "Ce run s'exécute sans les intégrations Slack, Gmail, @acme/notion",
    );
    expect(toast?.description).toBe("Elles ne sont pas connectées ; l'agent en est informé.");
  });

  it("speaks of the fires for a schedule", async () => {
    await i18n.changeLanguage("en");
    expect(
      launchWarningsToast({ kind: "schedule", warnings: [warning("@acme/gmail")], nameOf })
        ?.message,
    ).toBe("Scheduled runs will start without the Gmail integration");
  });

  it("says an integration served without a connection is used, not left out", async () => {
    await i18n.changeLanguage("fr");
    const served = warning("@acme/gmail", { code: "integration_served_without_connection" });
    expect(launchWarningsToast({ kind: "run", warnings: [served], nameOf })).toEqual({
      message: "Ce run utilise l'intégration Gmail sans connexion",
      description:
        "Aucun compte n'y est connecté : ses outils qui demandent un compte échouent tant qu'aucun n'est connecté.",
    });
  });

  it("with mixed causes, names only the integrations left out, and adds those served without a connection", async () => {
    await i18n.changeLanguage("fr");
    const toast = launchWarningsToast({
      kind: "run",
      warnings: [
        warning("@acme/gmail", { code: "integration_served_without_connection" }),
        warning("@acme/slack", { auth_key: "oauth" }),
      ],
      nameOf,
    });
    expect(toast).toEqual({
      message: "Ce run s'exécute sans l'intégration Slack",
      description:
        "Elle n'est pas connectée ; l'agent en est informé. L'intégration Gmail est utilisée sans connexion : ses outils qui demandent un compte échouent tant qu'aucun n'est connecté.",
    });
  });

  it("ignores an item about anything but an integration", async () => {
    await i18n.changeLanguage("fr");
    expect(
      launchWarningsToast({
        kind: "run",
        warnings: [warning("x", { field: "input.prompt" })],
        nameOf,
      }),
    ).toBeNull();
  });
});

describe("launchWarningsToast — why", () => {
  const describeOf = (warnings: LaunchWarning[]) =>
    launchWarningsToast({ kind: "run", warnings, nameOf });

  it("words every warning code, in both locales", async () => {
    for (const lang of ["fr", "en"]) {
      await i18n.changeLanguage(lang);
      for (const code of CONNECTION_RESOLUTION_WARNING_CODES) {
        const description = describeOf([warning("@acme/gmail", { code })])?.description;
        expect(description).toBeString();
        expect(description).not.toContain("launchWarnings.");
      }
    }
  });

  it("invites a pick when only other members' shared connections exist", async () => {
    await i18n.changeLanguage("fr");
    const toast = describeOf([
      warning("@acme/gmail", { code: "must_choose_connection", candidate_connections: [SHARED] }),
    ]);
    expect(toast?.description).toBe(i18n.t("agents:launchWarnings.cause.sharedOnly", { count: 1 }));
    // A choice among shared connections, which a block on new ones leaves open.
    expect(helps([warning("@acme/gmail", { code: "must_choose_connection" })], () => false)).toBe(
      true,
    );
  });

  it("an integration not connected offers to connect, whatever its auth type", async () => {
    await i18n.changeLanguage("fr");
    const notConnected = [warning("@acme/gmail", { auth_key: "primary" })];
    expect(describeOf(notConnected)?.description).toBe(
      "Elle n'est pas connectée ; l'agent en est informé.",
    );
    expect(helps(notConnected)).toBe(true);
  });

  it("says a connection on another auth method is no 'not connected', and offers to connect", async () => {
    await i18n.changeLanguage("fr");
    const mismatch = warning("@acme/gmail", {
      code: "auth_key_mismatch",
      required_auth_key: "api_key",
      available_auth_keys: ["oauth"],
    });
    const toast = describeOf([mismatch]);
    expect(toast?.description).toBe(
      "Elle est connectée avec une autre méthode d'authentification que celle attendue ; l'agent en est informé.",
    );
    expect(helps([mismatch])).toBe(true);
    await i18n.changeLanguage("en");
    expect(describeOf([mismatch])?.description).toBe(
      "It is connected with a different authentication method than the agent expects; the agent is told it is unavailable.",
    );
  });

  it("says an integration switched off in the space is disabled, with nothing to connect", async () => {
    await i18n.changeLanguage("fr");
    const inactive = [warning("@acme/gmail", { code: "integration_not_active" })];
    expect(describeOf(inactive)?.description).toBe(
      "Elle est désactivée dans cet espace ; l'agent en est informé.",
    );
    expect(helps(inactive)).toBe(false);
  });

  it("names who chose no connection, and offers nothing to connect", async () => {
    await i18n.changeLanguage("fr");
    const chosenNone = [
      warning("@acme/gmail", { code: "integration_unbound", source: "run_override" }),
    ];
    expect(describeOf(chosenNone)?.description).toBe(
      "Aucune connexion n'est choisie pour elle (choix pour ce run) ; l'agent en est informé.",
    );
    expect(helps(chosenNone)).toBe(false);
    const choosingNone = CONNECTION_RESOLUTION_SOURCES.filter((s) => noneChosenBy(s) !== null);
    expect([...choosingNone].sort()).toEqual([
      "admin_pin",
      "member_pin",
      "run_override",
      "schedule_override",
    ]);
    const bySource = choosingNone.map(
      (source) =>
        describeOf([warning("@acme/gmail", { code: "integration_unbound", source })])?.description,
    );
    expect(new Set(bySource).size).toBe(bySource.length);
    for (const description of bySource) expect(description).not.toContain("noneChosenBy.");
  });

  it("falls back to the neutral sentence when the causes differ", async () => {
    await i18n.changeLanguage("fr");
    const mixed = [
      warning("@acme/gmail", { auth_key: "oauth" }),
      warning("@acme/slack", { code: "integration_not_active" }),
    ];
    expect(describeOf(mixed)?.description).toBe("L'agent est informé qu'elles sont indisponibles.");
    // Control: one of them a connection would still bring back.
    expect(helps(mixed)).toBe(true);
  });

  it("keeps two chosen nones apart when different layers chose them", async () => {
    await i18n.changeLanguage("fr");
    const toast = describeOf([
      warning("@acme/gmail", { code: "integration_unbound", source: "member_pin" }),
      warning("@acme/slack", { code: "integration_unbound", source: "admin_pin" }),
    ]);
    expect(toast?.description).toBe("L'agent est informé qu'elles sont indisponibles.");
    const same = describeOf([
      warning("@acme/gmail", { code: "integration_unbound", source: "member_pin" }),
      warning("@acme/slack", { code: "integration_unbound", source: "member_pin" }),
    ]);
    expect(same?.description).toBe(
      "Aucune connexion n'est choisie pour elles (votre choix) ; l'agent en est informé.",
    );
  });
});

describe("connectActionHelps", () => {
  it("offers « Connecter » for an integration needing a new connection only where one may be added", () => {
    for (const code of [
      "not_connected",
      "auth_key_mismatch",
      "integration_served_without_connection",
    ] as const) {
      const ws = [warning("@acme/gmail", { code }), warning("@acme/slack", { code })];
      expect(helps(ws)).toBe(true);
      // The space blocks member connections: the Connexions tab could only say so.
      expect(helps(ws, () => false)).toBe(false);
      expect(helps(ws, (id) => id === "@acme/slack")).toBe(true);
    }
  });
});

describe("connectActionHref", () => {
  const AGENT = "@acme/mailer";
  /** A viewer in `spc_a` holding `granted` per space, reaching the agent's page where `reached`. */
  const hrefFor = (
    over: Partial<Parameters<typeof connectActionHref>[0]> = {},
    granted: Record<string, string[]> = {
      spc_a: ["integrations:read"],
      spc_b: ["integrations:read"],
    },
  ) => {
    const reached: string[] = [];
    const asked: (string | undefined)[] = [];
    const href = connectActionHref({
      target: { kind: "run" },
      viewerId: "usr_me",
      agentPackageId: AGENT,
      launchSpaceId: "spc_b",
      workingSpaceId: "spc_a",
      studio: (rest, space) => studioPath({ org: "acme", space: space ?? ALL_SPACES }, rest),
      canReach: (path) => (reached.push(path), true),
      grants: (spaceId, permission) => {
        asked.push(spaceId);
        return (granted[spaceId ?? "spc_a"] ?? []).includes(permission);
      },
      ...over,
    });
    return { href, reached, asked };
  };

  it("leads to the agent's Connexions in the launch's space, judged there", () => {
    const { href, reached, asked } = hrefFor();
    expect(href).toBe("/o/acme/s/spc_b/agents/@acme/mailer?section=connections#configuration");
    expect(reached).toEqual(["/o/acme/s/spc_b/agents/@acme/mailer"]);
    expect(asked).toEqual(["spc_b"]);
  });

  it("falls back to the working space when the launch names none", () => {
    expect(hrefFor({ launchSpaceId: null }).href).toBe(
      "/o/acme/s/spc_a/agents/@acme/mailer?section=connections#configuration",
    );
  });

  it("is withheld where the launch's space shows no Connexions tab, whatever the working one grants", () => {
    expect(hrefFor({}, { spc_a: ["integrations:read"], spc_b: [] }).href).toBeNull();
  });

  it("is withheld when the agent's page in the launch's space is out of reach", () => {
    expect(hrefFor({ canReach: (path) => !path.includes("/spc_b/") }).href).toBeNull();
  });

  it("is withheld from a schedule running as someone else", () => {
    expect(hrefFor({ target: { kind: "schedule", userId: "usr_bob" } }).href).toBeNull();
  });
});

describe("launchReadinessSpace", () => {
  it("reads the launch's own space, else the working one, when a connection may help", () => {
    for (const code of [
      "not_connected",
      "auth_key_mismatch",
      "integration_served_without_connection",
    ] as const) {
      expect(launchReadinessSpace([warning("@acme/gmail", { code })], "spc_run", "spc_here")).toBe(
        "spc_run",
      );
    }
    expect(launchReadinessSpace([warning("@acme/gmail")], null, "spc_here")).toBe("spc_here");
  });

  it("reads none when no warned integration is cleared by a connection", () => {
    const noConnect = (
      ["must_choose_connection", "integration_not_active", "integration_unbound"] as const
    ).map((code) => warning("@acme/gmail", { code }));
    for (const w of noConnect) expect(launchReadinessSpace([w], "spc_run", "spc_here")).toBeNull();
    expect(launchReadinessSpace([], "spc_run", "spc_here")).toBeNull();
  });
});

describe("warnedIntegrationIds", () => {
  it("names each warned integration once, and nothing when the toast has nothing to say", () => {
    expect(warnedIntegrationIds([])).toEqual([]);
    expect(warnedIntegrationIds([warning("x", { field: "input.prompt" })])).toEqual([]);
    expect(
      warnedIntegrationIds([
        warning("@acme/gmail"),
        warning("@acme/slack"),
        warning("@acme/gmail", { code: "integration_unbound" }),
      ]),
    ).toEqual(["@acme/gmail", "@acme/slack"]);
  });
});

describe("isViewersLaunch", () => {
  it("a run is always the viewer's", () => {
    expect(isViewersLaunch({ kind: "run" }, "usr_me")).toBe(true);
  });

  it("a schedule is the viewer's only when it runs as them", () => {
    expect(isViewersLaunch({ kind: "schedule", userId: "usr_me" }, "usr_me")).toBe(true);
    expect(isViewersLaunch({ kind: "schedule", userId: "usr_bob" }, "usr_me")).toBe(false);
    // An end-user's schedule names no member.
    expect(isViewersLaunch({ kind: "schedule", userId: null }, "usr_me")).toBe(false);
    expect(isViewersLaunch({ kind: "schedule", userId: null }, undefined)).toBe(false);
  });
});

describe("skillScriptsToast", () => {
  const skill = (id: string): LaunchWarning => ({
    field: `skills.${id}`,
    code: "skill_scripts_need_sandbox",
    message: "no sandbox",
  });

  it("names each skill whose scripts the run cannot execute, once", async () => {
    await i18n.changeLanguage("fr");
    expect(skillScriptsToast([skill("@acme/pdf"), skill("@acme/pdf")], true)).toEqual({
      message: "Le skill @acme/pdf ne peut pas exécuter ses scripts",
      description:
        "Cet agent s'exécute sans sandbox : déclarez l'intégration Sandbox pour que le skill puisse lancer ses scripts.",
    });
  });

  it("tells an instance without a sandbox that the scripts cannot run here, not to declare one", async () => {
    await i18n.changeLanguage("fr");
    expect(skillScriptsToast([skill("@acme/pdf")], false)?.description).toBe(
      "Cette instance n'a pas de sandbox : le skill s'exécute sans ses scripts.",
    );
  });

  it("says nothing without such a warning, and leaves it out of the integrations' toast", () => {
    const warnings = [warning("@acme/gmail"), skill("@acme/pdf")];
    expect(skillScriptsToast([warning("@acme/gmail")], true)).toBeNull();
    expect(warnedIntegrationIds(warnings)).toEqual(["@acme/gmail"]);
  });
});

describe("skillsContextToast", () => {
  it("says the skills loaded at start fill the context, and what to do", async () => {
    await i18n.changeLanguage("fr");
    const full: LaunchWarning = { field: "skills", code: "skills_fill_context", message: "x" };
    expect(skillsContextToast([warning("@acme/gmail"), full])).toEqual({
      message: "Les skills chargés au démarrage prennent plus d'un quart du contexte du modèle",
      description: "Passez à « À la demande » ceux qui ne servent que dans certains cas.",
    });
    expect(warnedIntegrationIds([full])).toEqual([]);
  });

  it("says nothing without that warning", () => {
    expect(skillsContextToast([warning("@acme/gmail")])).toBeNull();
  });
});

describe("timeoutToast", () => {
  it("says the runs end before the agent's timeout, and only when they do", async () => {
    await i18n.changeLanguage("fr");
    const capped: LaunchWarning = { field: "timeout", code: "timeout_capped", message: "x" };
    expect(timeoutToast([warning("@acme/gmail"), capped])).toEqual({
      message: "Le timeout de l'agent dépasse le plafond de l'instance",
      description: "Ses runs s'arrêtent à ce plafond, avant la durée déclarée.",
    });
    expect(warnedIntegrationIds([capped])).toEqual([]);
    expect(timeoutToast([warning("@acme/gmail")])).toBeNull();
  });
});
