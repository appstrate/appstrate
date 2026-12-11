// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { organizationTitleKey, spaceSettingsSectionKey } from "../frame-title.ts";
import { documentTitle } from "../../hooks/use-document-title.ts";

describe("organizationTitleKey", () => {
  it("titles a settings or « Moi ici » page with its rail entry", () => {
    expect(organizationTitleKey("settings/members", "orgSettings.tabMembers")).toBe(
      "orgSettings.tabMembers",
    );
    expect(organizationTitleKey("me/models", "providers.col.models")).toBe("providers.col.models");
  });

  it("titles the catalogue with its kind, whatever the rail entry", () => {
    expect(organizationTitleKey("catalogue/skill", undefined)).toBe("packages.type.skills");
    expect(organizationTitleKey("catalogue/agent", "x")).toBe("packages.type.agents");
    expect(organizationTitleKey("catalogue/unknown", undefined)).toBeUndefined();
  });

  it("leaves a package sheet to name itself", () => {
    expect(organizationTitleKey("packages/@acme/mail", "x")).toBeUndefined();
    expect(organizationTitleKey("packages/@acme/mail/versions/1.0.0", "x")).toBeUndefined();
  });

  it("gives the tab its « <label> · Appstrate » form", () => {
    expect(documentTitle([{ label: "Utilisateurs" }])).toBe("Utilisateurs · Appstrate");
  });
});

describe("spaceSettingsSectionKey", () => {
  const item = {
    to: "/o/acme/s/spc_a/settings/end-users",
    labelKey: "endUsers.tab",
    tabs: [
      { to: "/o/acme/s/spc_a/settings/end-users" },
      { to: "/o/acme/s/spc_a/settings/end-users/sso" },
    ],
  };
  const webhooks = { to: "/o/acme/s/spc_a/settings/webhooks", labelKey: "webhooks.title" };

  it("titles the entry's page and each of its tabs", () => {
    expect(spaceSettingsSectionKey(item, item.to)).toBe("endUsers.tab");
    expect(spaceSettingsSectionKey(item, "/o/acme/s/spc_a/settings/end-users/sso")).toBe(
      "endUsers.tab",
    );
    expect(spaceSettingsSectionKey(webhooks, webhooks.to)).toBe("webhooks.title");
  });

  it("leaves a page under the entry (a webhook) to its own trail", () => {
    expect(spaceSettingsSectionKey(webhooks, `${webhooks.to}/whk_1`)).toBeUndefined();
    expect(spaceSettingsSectionKey(undefined, webhooks.to)).toBeUndefined();
  });
});
