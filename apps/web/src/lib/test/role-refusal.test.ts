// SPDX-License-Identifier: Apache-2.0

import { beforeAll, describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n";
import { needPermissions, roleRefusalText, roleRefusesIn } from "../role-refusal";

const t = i18n.t.bind(i18n);

beforeAll(async () => {
  await i18nReady;
  await i18n.changeLanguage("fr");
});

describe("roleRefusalText", () => {
  it("names the role, the lowest preset allowing it, and a space admin to ask", () => {
    const text = roleRefusalText(t, "agents:detail.roleLimit.runs", {
      role: "Opérateur",
      needed: "Lecteur",
      personal: false,
    });
    expect(text).toBe(
      "Votre rôle (Opérateur) ne donne pas accès aux runs de cet agent : il faut le rôle Lecteur. Demandez-le à un administrateur de l'espace.",
    );
  });

  it("without a readable catalogue, names the role and whom to ask only", () => {
    const text = roleRefusalText(t, "agents:schedule.settings.roleLimit", {
      role: "Lecteur",
      needed: null,
      personal: false,
    });
    expect(text).toBe(
      "Votre rôle (Lecteur) permet de consulter cette planification, pas de la modifier. Demandez à un administrateur de l'espace.",
    );
  });

  it("in a personal space, sends to an organization admin, who sets its role", () => {
    expect(
      roleRefusalText(t, "agents:detail.roleLimit.memory", {
        role: "Opérateur",
        needed: "Créateur",
        personal: true,
      }),
    ).toBe(
      "Votre rôle (Opérateur) ne donne pas accès à la mémoire de cet agent : il faut le rôle Créateur. Demandez-le à un administrateur de l'organisation.",
    );
    expect(
      roleRefusalText(t, "agents:detail.roleLimit.memory", {
        role: "Opérateur",
        needed: null,
        personal: true,
      }),
    ).toBe(
      "Votre rôle (Opérateur) ne donne pas accès à la mémoire de cet agent. Demandez à un administrateur de l'organisation.",
    );
  });

  it("words a greyed deed of « Tous les espaces » with its space", () => {
    const text = roleRefusalText(
      t,
      "common:pageSpace.roleRefused",
      { role: "Opérateur", needed: "Créateur", personal: false },
      { space: "Default" },
    );
    expect(text).toBe(
      "Votre rôle (Opérateur) ne permet pas cette action dans Default : il faut le rôle Créateur. Demandez-le à un administrateur de l'espace.",
    );
  });

  it("reads the same in English", async () => {
    await i18n.changeLanguage("en");
    try {
      expect(
        roleRefusalText(t, "agents:detail.roleLimit.runs", {
          role: "Operator",
          needed: "Viewer",
          personal: false,
        }),
      ).toBe(
        "Your role (Operator) does not give access to this agent's runs: it takes the Viewer role. Ask an administrator of the space for it.",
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
