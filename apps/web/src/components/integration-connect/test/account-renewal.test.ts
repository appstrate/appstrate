// SPDX-License-Identifier: Apache-2.0

/**
 * What a row of « Mes connexions » offers to bring its connection back: a renewal the server
 * refuses stays in the menu with its reason, and a dead row gets its replacement when a space
 * takes one.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { splitMenuActions } from "../../../lib/menu-action.ts";
import { accountRenewal } from "../account-renewal.ts";

await i18nReady;
await i18n.changeLanguage("fr");
const t = i18n.getFixedT("fr", ["settings", "common", "agents"]);

type Conn = Parameters<typeof accountRenewal>[0];

const CONN: Conn = {
  connection_id: "conn_1",
  auth_key: "api",
  org: { id: "org_1", name: "Acme" },
  needs_reconnection: false,
  requested_scopes: ["mail.send"],
  reconnect_space_id: "spc_a",
  reconnect_blocked_by: null,
  replacement_space_id: null,
};

const UNIDENTIFIED = {
  reconnect_space_id: null,
  reconnect_blocked_by: "unidentified_account",
} as const;

function menuOf(over: Partial<Conn>) {
  const opened: unknown[] = [];
  const openPopup = async (input: unknown) => {
    opened.push(input);
    return true;
  };
  const { actions, note } = accountRenewal({ ...CONN, ...over }, "@acme/mail", openPopup, t);
  const { plain } = splitMenuActions(actions);
  const click = (id: string) => plain.find((action) => action.id === id)?.onSelect?.();
  return { ids: plain.map((action) => action.id), plain, note, opened, click };
}

describe("accountRenewal", () => {
  it("renews in the space the server names, with or without the requested scopes", () => {
    const menu = menuOf({ needs_reconnection: true });
    expect(menu.ids).toEqual(["reconnect", "reconnect-scopes"]);
    expect(menu.plain[0]!.reason).toBeUndefined();
    expect(menu.note).toBeNull();
    menu.click("reconnect");
    menu.click("reconnect-scopes");
    const renewal = {
      packageId: "@acme/mail",
      authKey: "api",
      connectionId: "conn_1",
      space: { orgId: "org_1", spaceId: "spc_a" },
    };
    expect(menu.opened).toEqual([renewal, { ...renewal, scopes: ["mail.send"] }]);
  });

  it("keeps a refused renewal in the menu with its own reason, and opens nothing", () => {
    const unidentified = menuOf(UNIDENTIFIED);
    const noSpace = menuOf({ reconnect_space_id: null, reconnect_blocked_by: "no_space" });
    for (const menu of [unidentified, noSpace]) {
      expect(menu.ids).toEqual(["reconnect"]);
      expect(menu.note).toBeNull();
      menu.click("reconnect");
      expect(menu.opened).toEqual([]);
    }
    expect(unidentified.plain[0]!.reason).toContain("à quel compte");
    expect(noSpace.plain[0]!.reason).toContain("Aucun de vos espaces");
  });

  it("replaces a dead one with a new connection, saying what stays on the old one", () => {
    const menu = menuOf({
      ...UNIDENTIFIED,
      needs_reconnection: true,
      replacement_space_id: "spc_b",
    });
    expect(menu.ids).toEqual(["reconnect", "replacement"]);
    expect(menu.note).toContain("restent liés à l’ancienne connexion");
    menu.click("replacement");
    expect(menu.opened).toEqual([
      { packageId: "@acme/mail", authKey: "api", space: { orgId: "org_1", spaceId: "spc_b" } },
    ]);
  });

  it("says whom to ask when no space takes the replacement", () => {
    const menu = menuOf({ ...UNIDENTIFIED, needs_reconnection: true });
    expect(menu.ids).toEqual(["reconnect"]);
    expect(menu.note).toContain("demandez à un administrateur");
  });
});
