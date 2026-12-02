// SPDX-License-Identifier: Apache-2.0

/** The permission set table: the name over its description, the permissions, a mark for scopes the integration lost. */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import type { IntegrationScopeSet } from "../../../hooks/use-scope-sets.ts";
import type { DataColumn } from "../../data-table.tsx";
import { useScopeSetColumns } from "../scope-set-columns.tsx";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const MANIFEST = {
  auths: {
    google: {
      type: "oauth2",
      scope_catalog: [
        { value: "gmail.compose", label: "Rédiger des brouillons" },
        { value: "gmail.send", label: "Envoyer des courriels" },
      ],
    },
  },
} as unknown as IntegrationManifestView;

const SET: IntegrationScopeSet = {
  id: "s1",
  auth_key: "google",
  name: "Envoi",
  description: "Pour les relances",
  scopes: ["gmail.compose", "gmail.send"],
  unknown_scopes: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

function columns(): DataColumn<IntegrationScopeSet>[] {
  let result: DataColumn<IntegrationScopeSet>[] = [];
  function Probe(): ReactElement | null {
    result = useScopeSetColumns({
      manifest: MANIFEST,
      authKey: "google",
      pendingId: null,
      onEdit: () => {},
      onDelete: () => {},
    });
    return null;
  }
  render(<Probe />);
  return result;
}

const cell = (id: string, set: IntegrationScopeSet) =>
  render(
    <>
      {columns()
        .find((c) => c.id === id)!
        .cell(set)}
    </>,
  );

describe("the permission set columns", () => {
  it("shows the name with its description under it", () => {
    const html = cell("name", SET);
    expect(html).toContain("Envoi");
    expect(html).toContain("Pour les relances");
  });

  it("names the permissions by the catalog's labels and marks none lost", () => {
    const html = cell("scopes", SET);
    expect(html).toContain("Rédiger des brouillons, Envoyer des courriels");
    expect(html).not.toContain("scope-set-unknown-s1");
  });

  it("warns, with its reason in text, when the integration no longer offers some permissions", () => {
    const html = cell("scopes", {
      ...SET,
      scopes: [...SET.scopes, "gmail.gone"],
      unknown_scopes: ["gmail.gone"],
    });
    expect(html).toContain("gmail.gone");
    expect(html).toContain('data-testid="scope-set-unknown-s1"');
    expect(html).toContain(i18n.t("settings:integration.scopeSets.unknownScopes"));
  });

  it("ends each row with its menu", () => {
    expect(columns().map((c) => c.id)).toEqual(["name", "scopes", "actions"]);
  });
});
