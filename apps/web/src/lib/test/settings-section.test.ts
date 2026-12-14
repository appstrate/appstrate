// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { settingsSectionKey } from "../settings-section.ts";
import { documentTitle } from "../../hooks/use-document-title.ts";

describe("settingsSectionKey", () => {
  const item = {
    to: "/o/acme/s/spc_a/settings/end-users",
    labelKey: "endUsers.tab",
    tabs: [
      { to: "/o/acme/s/spc_a/settings/end-users" },
      { to: "/o/acme/s/spc_a/settings/end-users/sso" },
    ],
  };
  const webhooks = { to: "/o/acme/s/spc_a/settings/webhooks", labelKey: "webhooks.title" };

  it("names the entry's page and each of its tabs", () => {
    expect(settingsSectionKey(item, item.to)).toBe("endUsers.tab");
    expect(settingsSectionKey(item, "/o/acme/s/spc_a/settings/end-users/sso")).toBe("endUsers.tab");
    expect(settingsSectionKey(webhooks, webhooks.to)).toBe("webhooks.title");
  });

  it("leaves a page under the entry (a webhook) to its own trail", () => {
    expect(settingsSectionKey(webhooks, `${webhooks.to}/whk_1`)).toBeUndefined();
    expect(settingsSectionKey(undefined, webhooks.to)).toBeUndefined();
  });

  it("gives the tab its « <label> · Appstrate » form, from the trail's last entry", () => {
    expect(documentTitle([{ label: "Paramètres" }, { label: "Utilisateurs" }])).toBe(
      "Utilisateurs · Appstrate",
    );
  });
});
