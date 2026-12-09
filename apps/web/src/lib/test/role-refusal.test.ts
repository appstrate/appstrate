// SPDX-License-Identifier: Apache-2.0

import { beforeAll, describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n";
import {
  blamesRole,
  MY_ACCESS_PATH,
  myAccessPath,
  needPermissions,
  roleRefusalText,
  roleRefusedClause,
  roleRefusesIn,
  type RoleRefusalFacts,
} from "../role-refusal";

const t = i18n.t.bind(i18n);

beforeAll(async () => {
  await i18nReady;
  await i18n.changeLanguage("fr");
});

/** A refusal by a known role lacking the permission, in the working space. */
const facts = (over: Partial<RoleRefusalFacts>): RoleRefusalFacts => ({
  role: "Opérateur",
  needed: null,
  personal: false,
  space: "Default",
  spaceId: "spc_default",
  elsewhere: false,
  resolved: true,
  held: false,
  ...over,
});

describe("« Mon accès » from a refusal", () => {
  it("opens the refusing space's rights, or the bare page when no space is named", () => {
    expect(MY_ACCESS_PATH).toBe("/org-settings/my-access");
    expect(myAccessPath("spc_default")).toBe("/org-settings/my-access?space=spc_default");
    expect(myAccessPath("spc a&b")).toBe("/org-settings/my-access?space=spc+a%26b");
    expect(myAccessPath(null)).toBe("/org-settings/my-access");
  });

  it("is where a refusal of a known role points, in the working space or another one", () => {
    expect(blamesRole(facts({}))).toBe(true);
    expect(blamesRole(facts({ elsewhere: true }))).toBe(true);
    expect(blamesRole(facts({ held: true }))).toBe(false);
    expect(blamesRole(facts({ resolved: false, space: null, spaceId: null }))).toBe(false);
  });
});

describe("roleRefusalText", () => {
  it("names the role, the lowest preset allowing it, and a space admin to ask", () => {
    const text = roleRefusalText(
      t,
      "agents:detail.roleLimit.runs",
      facts({ role: "Opérateur", needed: "Lecteur" }),
    );
    expect(text).toBe(
      "Votre rôle (Opérateur) ne donne pas accès aux runs de cet agent : il faut le rôle Lecteur. Demandez-le à un administrateur de l'espace.",
    );
  });

  it("without a readable catalogue, names the role and whom to ask only", () => {
    const text = roleRefusalText(
      t,
      "agents:schedule.settings.roleLimit",
      facts({ role: "Lecteur", needed: null }),
    );
    expect(text).toBe(
      "Votre rôle (Lecteur) permet de consulter cette planification, pas de la modifier. Demandez à un administrateur de l'espace.",
    );
  });

  it("in a personal space, sends to an organization admin, who sets its role", () => {
    expect(
      roleRefusalText(
        t,
        "agents:detail.roleLimit.memory",
        facts({ needed: "Créateur", personal: true }),
      ),
    ).toBe(
      "Votre rôle (Opérateur) ne donne pas accès à la mémoire de cet agent : il faut le rôle Créateur. Demandez-le à un administrateur de l'organisation.",
    );
    expect(roleRefusalText(t, "agents:detail.roleLimit.memory", facts({ personal: true }))).toBe(
      "Votre rôle (Opérateur) ne donne pas accès à la mémoire de cet agent. Demandez à un administrateur de l'organisation.",
    );
  });

  it("names the space of a role that is not the working one's, once, after the role", () => {
    expect(
      roleRefusalText(
        t,
        "common:pageSpace.roleRefused",
        facts({ needed: "Créateur", elsewhere: true }),
      ),
    ).toBe(
      "Votre rôle (Opérateur) dans Default ne permet pas cette action : il faut le rôle Créateur. Demandez-le à un administrateur de l'espace.",
    );
    expect(
      roleRefusalText(t, "agents:detail.roleLimit.editDefinition", facts({ elsewhere: true })),
    ).toBe(
      "Votre rôle (Opérateur) dans Default ne permet pas de modifier la définition de cet agent. Demandez à un administrateur de l'espace.",
    );
  });

  it("never blames a role that holds the permission, nor one not known yet", () => {
    expect(roleRefusalText(t, "agents:detail.roleLimit.section", facts({ held: true }))).toBe(
      "Indisponible dans Default.",
    );
    expect(
      roleRefusalText(
        t,
        "agents:detail.roleLimit.section",
        facts({ resolved: false, space: null }),
      ),
    ).toBe("Indisponible ici.");
    expect(
      roleRefusedClause(
        t,
        "agents:detail.integrationMemberPicker.blockedByRole",
        facts({ held: true }),
      ),
    ).toBe("Indisponible dans Default");
  });

  it("closes a refusal of the role with the caller's last sentence, and only it", () => {
    const then = "agents:integrationWizard.connect.someoneElse";
    expect(
      roleRefusalText(t, "agents:integrationWizard.connect.noPermission", facts({}), then),
    ).toBe(
      "Votre rôle (Opérateur) ne permet pas de connecter un compte. Demandez à un administrateur de l'espace. Un membre qui le peut pourra connecter le sien et terminer cet ajout.",
    );
    expect(
      roleRefusalText(
        t,
        "agents:integrationWizard.connect.noPermission",
        facts({ held: true }),
        then,
      ),
    ).toBe("Indisponible dans Default.");
  });

  it("reads the same in English", async () => {
    await i18n.changeLanguage("en");
    try {
      expect(
        roleRefusalText(
          t,
          "agents:detail.roleLimit.runs",
          facts({ role: "Operator", needed: "Viewer" }),
        ),
      ).toBe(
        "Your role (Operator) does not give access to this agent's runs: it takes the Viewer role. Ask an administrator of the space for it.",
      );
      expect(
        roleRefusalText(
          t,
          "common:pageSpace.roleRefused",
          facts({ role: "Viewer", elsewhere: true }),
        ),
      ).toBe(
        "Your role (Viewer) in Default does not allow this action. Ask an administrator of the space.",
      );
      expect(roleRefusalText(t, "agents:detail.roleLimit.section", facts({ held: true }))).toBe(
        "Unavailable in Default.",
      );
    } finally {
      await i18n.changeLanguage("fr");
    }
  });
});

describe("roleRefusesIn: why a deed is greyed in the page's space", () => {
  const space = (permissions: string[], extra: { personal?: boolean } = {}) => ({
    id: "spc_default",
    permissions,
    shows_studio: true,
    personal: false,
    ...extra,
  });
  const NONE = {};

  it("is the role when the space holds the object and the role lacks the permission", () => {
    expect(
      roleRefusesIn(space(["agents:read"]), { permission: "schedules:write" }, undefined, NONE),
    ).toBe(true);
    expect(
      roleRefusesIn(
        space(["agents:read"]),
        { permission: "schedules:write" },
        ["spc_default"],
        NONE,
      ),
    ).toBe(true);
  });

  it("is not the role when the object is not in that space", () => {
    expect(
      roleRefusesIn(space(["agents:read"]), { permission: "schedules:write" }, ["spc_other"], NONE),
    ).toBe(false);
  });

  it("is not the role when the role holds the permission (another cause excluded the space)", () => {
    expect(
      roleRefusesIn(space(["schedules:write"]), { permission: "schedules:write" }, undefined, NONE),
    ).toBe(false);
  });

  it("is the role for a route the role does not open, not for one absent from the space", () => {
    expect(roleRefusesIn(space([]), { route: "/schedules" }, undefined, NONE)).toBe(true);
    expect(roleRefusesIn(space(["schedules:read"]), { route: "/schedules" }, undefined, NONE)).toBe(
      false,
    );
    // A team-space-only route does not exist in a personal space: not the role.
    expect(
      roleRefusesIn(
        space([], { personal: true }),
        { route: "/workspace-settings/members" },
        undefined,
        NONE,
      ),
    ).toBe(false);
  });
});

describe("needPermissions", () => {
  it("is the permission, or the route's own", () => {
    expect(needPermissions({ permission: "agents:run" })).toEqual(["agents:run"]);
    expect(needPermissions({ route: "/schedules" })).toEqual(["schedules:read"]);
  });
});
