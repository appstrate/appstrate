// SPDX-License-Identifier: Apache-2.0

import { beforeAll, describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n";
import {
  blamesRole,
  myAccessPath,
  roleRefusalText,
  roleRefusedClause,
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
  held: false,
  ...over,
});

describe("« Mon accès » from a refusal", () => {
  it("opens the refusing space's rights, or the bare page when no space is named", () => {
    expect(myAccessPath("acme", "spc_default")).toBe("/o/acme/me/access?spaceRights=spc_default");
    expect(myAccessPath("acme", "spc a&b")).toBe("/o/acme/me/access?spaceRights=spc+a%26b");
    expect(myAccessPath("acme", null)).toBe("/o/acme/me/access");
  });

  it("is where a refusal of a known role points, in the working space or another one", () => {
    expect(blamesRole(facts({}))).toBe(true);
    expect(blamesRole(facts({ elsewhere: true }))).toBe(true);
    expect(blamesRole(facts({ held: true }))).toBe(false);
    expect(blamesRole(facts({ role: null, space: null, spaceId: null }))).toBe(false);
  });
});

describe("roleRefusalText", () => {
  it("names the role, the lowest preset allowing it, and a space admin to ask", () => {
    const text = roleRefusalText(
      t,
      "agents:detail.roleLimit.section",
      facts({ role: "Exécutant", needed: "Opérateur" }),
    );
    expect(text).toBe(
      "Votre rôle (Exécutant) ne donne pas accès à cette section : il faut le rôle Opérateur. Demandez-le à un administrateur de l'espace.",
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
        "agents:detail.roleLimit.section",
        facts({ needed: "Créateur", elsewhere: true }),
      ),
    ).toBe(
      "Votre rôle (Opérateur) dans Default ne donne pas accès à cette section : il faut le rôle Créateur. Demandez-le à un administrateur de l'espace.",
    );
    expect(roleRefusalText(t, "agents:detail.roleLimit.memory", facts({ elsewhere: true }))).toBe(
      "Votre rôle (Opérateur) dans Default ne donne pas accès à la mémoire de cet agent. Demandez à un administrateur de l'espace.",
    );
  });

  it("never blames a role that holds the permission, nor one not known yet", () => {
    expect(roleRefusalText(t, "agents:detail.roleLimit.section", facts({ held: true }))).toBe(
      "Indisponible dans Default.",
    );
    expect(
      roleRefusalText(t, "agents:detail.roleLimit.section", facts({ role: null, space: null })),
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
          "agents:detail.roleLimit.section",
          facts({ role: "Runner", needed: "Operator" }),
        ),
      ).toBe(
        "Your role (Runner) does not give access to this section: it takes the Operator role. Ask an administrator of the space for it.",
      );
      expect(
        roleRefusalText(
          t,
          "agents:detail.roleLimit.section",
          facts({ role: "Viewer", elsewhere: true }),
        ),
      ).toBe(
        "Your role (Viewer) in Default does not give access to this section. Ask an administrator of the space.",
      );
      expect(roleRefusalText(t, "agents:detail.roleLimit.section", facts({ held: true }))).toBe(
        "Unavailable in Default.",
      );
    } finally {
      await i18n.changeLanguage("fr");
    }
  });
});
