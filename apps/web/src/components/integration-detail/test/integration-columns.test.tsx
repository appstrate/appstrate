// SPDX-License-Identifier: Apache-2.0

/** A connection's expiry is a date in the interface's language, not the runtime's. */

import { afterAll, describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import type {
  IntegrationClient,
  IntegrationManifestView,
} from "../../../hooks/use-integrations.ts";
import type { ConnectionRow } from "../../../lib/connection-rows.ts";
import type { ClientRow } from "../../../lib/integration-clients.ts";
import type { DataColumn } from "../../data-table.tsx";
import {
  clientDeeds,
  clientLevelKey,
  useConnectionColumns,
  useIntegrationClientColumns,
} from "../integration-columns.tsx";

await i18nReady;
afterAll(() => i18n.changeLanguage("fr"));

function expiresCell(): DataColumn<ConnectionRow>["cell"] {
  let columns: DataColumn<ConnectionRow>[] = [];
  function Probe(): ReactElement | null {
    columns = useConnectionColumns({
      packageId: "@appstrate/google-drive",
      manifestOf: () => ({}) as IntegrationManifestView,
      userId: "user_1",
      isAdminOf: () => false,
      spanning: false,
      authForConnection: () => ({
        authKey: "drive",
        methodReady: true,
        canCreate: true,
        canRenew: true,
      }),
      methodLabel: () => "OAuth",
    });
    return null;
  }
  render(<Probe />);
  return columns.find((column) => column.id === "expires")!.cell;
}

const CONNECTION = { expiresAt: "2026-03-04T12:00:00Z" } as ConnectionRow;

describe("the connection expiry column", () => {
  it("writes the date the French way in French", async () => {
    await i18n.changeLanguage("fr");
    expect(renderToStaticMarkup(<>{expiresCell()(CONNECTION)}</>)).toContain("04/03/2026");
  });

  it("CONTROL: and the American way in English", async () => {
    await i18n.changeLanguage("en");
    expect(renderToStaticMarkup(<>{expiresCell()(CONNECTION)}</>)).toContain("03/04/2026");
  });
});

function clientRow(
  level: ClientRow["level"],
  autoProvisioned = false,
  over: Partial<IntegrationClient> = {},
): ClientRow {
  const client: IntegrationClient = {
    client_ref: `${level}_a`,
    source: level,
    client_id: `${level}_a.apps.example.com`,
    client_id_fingerprint: null,
    last_refresh_error: null,
    last_refresh_error_at: null,
    auto_provisioned: autoProvisioned,
    has_client_secret: true,
    token_endpoint_auth_method: null,
    redirect_uri: null,
    system_client_ref: null,
    available: true,
    connection_count: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
  return {
    client,
    level,
    spaceChoice: false,
    orgDefault: false,
    defaultSpaceIds: [],
    inSpaceList: true,
    inOrgList: false,
    connectionCount: client.connection_count,
  };
}

const ADOPTED = { system_client_ref: "sys_a", client_id: null, client_id_fingerprint: "sys_9f2c" };
const UNAVAILABLE = {
  system_client_ref: "sys_a",
  client_id: null,
  client_id_fingerprint: null,
  available: false,
};

describe("an OAuth client's level", () => {
  it("names the tier, and an auto-provisioned client apart at any tier", () => {
    expect(clientLevelKey(clientRow("org"))).toBe("source.org");
    expect(clientLevelKey(clientRow("space"))).toBe("source.space");
    expect(clientLevelKey(clientRow("space", true))).toBe("source.autoProvisioned");
    expect(clientLevelKey(clientRow("org", true))).toBe("source.autoProvisioned");
  });
});

describe("what may be done to an OAuth client", () => {
  it("edits a space's own client, an org one only for an org admin", () => {
    expect(clientDeeds(clientRow("space"), false)).toMatchObject({
      ownLevel: true,
      editable: true,
    });
    expect(clientDeeds(clientRow("org"), false)).toMatchObject({
      ownLevel: false,
      editable: false,
    });
    expect(clientDeeds(clientRow("org"), true)).toMatchObject({ ownLevel: true, editable: true });
  });

  it("deletes an adopted platform client but never edits it", () => {
    expect(clientDeeds(clientRow("space", false, ADOPTED), true)).toEqual({
      ownLevel: true,
      editable: false,
      deletable: true,
    });
  });

  it("deletes an auto-provisioned client but never edits it", () => {
    expect(clientDeeds(clientRow("space", true), true)).toEqual({
      ownLevel: true,
      editable: false,
      deletable: true,
    });
  });

  it("lets an org integrations admin delete the org's auto-provisioned client of an auto auth", () => {
    // An auto-provisioned auth grants no `canManageOrg`; deletion of its org machine client rides
    // on `org-integrations:configure` alone — and on nothing for a manual org client.
    expect(clientDeeds(clientRow("org", true), false, true)).toEqual({
      ownLevel: false,
      editable: false,
      deletable: true,
    });
    expect(clientDeeds(clientRow("org", true), false, false).deletable).toBe(false);
    expect(clientDeeds(clientRow("org"), false, true).deletable).toBe(false);
  });
});

function clientColumnCell(id: string): DataColumn<ClientRow>["cell"] {
  let columns: DataColumn<ClientRow>[] = [];
  function Probe(): ReactElement | null {
    columns = useIntegrationClientColumns({
      canManageOrg: true,
      canDeleteOrgMachineClients: true,
      pendingClientRef: null,
      deleteLockReason: () => undefined,
      onEdit: () => {},
      onPromote: () => {},
      onDelete: () => {},
    });
    return null;
  }
  render(<Probe />);
  return columns.find((column) => column.id === id)!.cell;
}
const clientCell = () => clientColumnCell("client");

/** The row's action menu entries, by id, with whether each is offered. */
function offeredActions(
  row: ClientRow,
  flags: { canManageOrg: boolean; canDeleteOrgMachineClients: boolean },
) {
  let columns: DataColumn<ClientRow>[] = [];
  function Probe(): ReactElement | null {
    columns = useIntegrationClientColumns({
      pendingClientRef: null,
      deleteLockReason: () => undefined,
      onEdit: () => {},
      onPromote: () => {},
      onDelete: () => {},
      ...flags,
    });
    return null;
  }
  render(<Probe />);
  const cell = columns.find((column) => column.id === "actions")!.cell(row);
  const actions = (cell as ReactElement<{ actions: Array<{ id: string; hidden?: boolean }> }>).props
    .actions;
  return Object.fromEntries(actions.map((a) => [a.id, !a.hidden]));
}

describe("the actions of an auto-provisioned org client, for an org integrations admin", () => {
  it("offers Delete, never edit or promote", () => {
    const row = { ...clientRow("org", true), inSpaceList: true, inOrgList: true };
    expect(offeredActions(row, { canManageOrg: false, canDeleteOrgMachineClients: true })).toEqual({
      promote: false,
      edit: false,
      delete: true,
    });
  });

  it("CONTROL: offers nothing to a caller without org-integrations:configure", () => {
    const row = clientRow("org", true);
    expect(
      offeredActions(row, { canManageOrg: false, canDeleteOrgMachineClients: false }).delete,
    ).toBe(false);
  });
});

describe("an adopted platform client", () => {
  const flags = { canManageOrg: true, canDeleteOrgMachineClients: true };

  it("keeps its real level and is badged Platform next to its name", () => {
    const row = clientRow("space", false, ADOPTED);
    expect(clientLevelKey(row)).toBe("source.space");
    expect(renderToStaticMarkup(<>{clientCell()(row)}</>)).toContain(
      i18n.t("integration.clients.platformBadge", { ns: "settings" }),
    );
  });

  it("offers promotion and delete, never edit", () => {
    const row = { ...clientRow("space", false, ADOPTED), inSpaceList: true };
    expect(offeredActions(row, flags)).toMatchObject({
      promote: true,
      edit: false,
      delete: true,
    });
  });

  it("carries no Platform badge on a client with its own credentials", () => {
    const html = renderToStaticMarkup(<>{clientCell()(clientRow("space"))}</>);
    expect(html).not.toContain(i18n.t("integration.clients.platformBadge", { ns: "settings" }));
  });
});

describe("an adopted platform client the deployment no longer provides", () => {
  it("is badged Unavailable and only offers delete", () => {
    const row = { ...clientRow("space", false, UNAVAILABLE), inSpaceList: true };
    expect(offeredActions(row, { canManageOrg: true, canDeleteOrgMachineClients: true })).toEqual({
      promote: false,
      edit: false,
      delete: true,
    });
    expect(renderToStaticMarkup(<>{clientCell()(row)}</>)).toContain(
      i18n.t("integration.clients.unavailable", { ns: "settings" }),
    );
  });

  it("CONTROL: an available client shows no Unavailable badge", () => {
    expect(
      renderToStaticMarkup(<>{clientCell()(clientRow("space", false, ADOPTED))}</>),
    ).not.toContain(i18n.t("integration.clients.unavailable", { ns: "settings" }));
  });
});

describe("the default-in and connections columns", () => {
  const orgRow: ClientRow = {
    ...clientRow("org"),
    orgDefault: true,
    inOrgList: true,
    connectionCount: 3,
  };

  it("badges the org default and counts an org row in the organization", async () => {
    await i18n.changeLanguage("fr");
    expect(render(<>{clientColumnCell("defaultIn")(orgRow)}</>)).toContain("Organisation");
    expect(render(<>{clientColumnCell("connections")(orgRow)}</>)).toContain(
      "3 dans l’organisation",
    );
  });

  it("CONTROL: draws nothing for a client that is no default", async () => {
    await i18n.changeLanguage("fr");
    const html = render(<>{clientColumnCell("defaultIn")(clientRow("space"))}</>);
    expect(html).not.toContain("Organisation");
    expect(html).not.toContain("oauth-client-default-in-");
  });

  it("counts a space row in the working space", async () => {
    await i18n.changeLanguage("fr");
    const row = { ...clientRow("space"), connectionCount: 1 };
    expect(render(<>{clientColumnCell("connections")(row)}</>)).toContain("1 dans cet espace");
  });
});

describe("an OAuth client whose last refresh the provider refused", () => {
  const REFUSED = {
    last_refresh_error: "invalid_client",
    last_refresh_error_at: "2026-03-04T12:00:00Z",
  };

  it("shows a warning naming the code", async () => {
    await i18n.changeLanguage("fr");
    const html = renderToStaticMarkup(<>{clientCell()(clientRow("space", false, REFUSED))}</>);
    expect(html).toContain("oauth-client-refresh-error-space_a");
    expect(html).toContain(
      i18n.t("integration.clients.refreshError", { ns: "settings", code: "invalid_client" }),
    );
  });

  it("words the hint with the code and the date, in each language", async () => {
    for (const [lang, date] of [
      ["fr", "04/03/2026"],
      ["en", "03/04/2026"],
    ] as const) {
      await i18n.changeLanguage(lang);
      const hint = i18n.t("integration.clients.refreshErrorHint", {
        ns: "settings",
        code: "invalid_client",
        date,
      });
      expect(hint).toContain("invalid_client");
      expect(hint).toContain(date);
    }
  });

  it("CONTROL: a client with no recorded refusal shows no warning", async () => {
    await i18n.changeLanguage("fr");
    expect(renderToStaticMarkup(<>{clientCell()(clientRow("space"))}</>)).not.toContain(
      "oauth-client-refresh-error",
    );
  });
});
