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
import { useConnectionColumns, useIntegrationClientColumns } from "../integration-columns.tsx";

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
  over: Partial<IntegrationClient> = {},
  rowOver: Partial<ClientRow> = {},
): ClientRow {
  const client: IntegrationClient = {
    client_ref: "icl_a",
    home_space_id: "spc_home",
    all_personal_spaces: false,
    all_team_spaces: false,
    space_ids: [],
    actions: { edit: true, delete: true, manage_access: true },
    client_id: "icl_a.apps.example.com",
    client_id_fingerprint: null,
    last_refresh_error: null,
    last_refresh_error_at: null,
    auto_provisioned: false,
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
    reachesHere: true,
    spaceChoice: false,
    orgDefault: false,
    defaultSpaceIds: [],
    ...rowOver,
  };
}

const ADOPTED = { system_client_ref: "sys_a", client_id: null, client_id_fingerprint: "sys_9f2c" };
const UNAVAILABLE = { system_client_ref: "sys_a", client_id: null, available: false };

interface ColumnHandlers {
  pendingClientRef?: string | null;
  deleteLockReason?: (row: ClientRow) => string | undefined;
  onEdit?: (row: ClientRow) => void;
  onManageAccess?: (row: ClientRow) => void;
  onDelete?: (row: ClientRow) => void;
}

function clientColumns(handlers: ColumnHandlers = {}): DataColumn<ClientRow>[] {
  let columns: DataColumn<ClientRow>[] = [];
  function Probe(): ReactElement | null {
    columns = useIntegrationClientColumns({
      pendingClientRef: null,
      deleteLockReason: () => undefined,
      onEdit: () => {},
      onManageAccess: () => {},
      onDelete: () => {},
      ...handlers,
    });
    return null;
  }
  render(<Probe />);
  return columns;
}

function clientColumnCell(id: string): DataColumn<ClientRow>["cell"] {
  return clientColumns().find((column) => column.id === id)!.cell;
}
const clientCell = () => clientColumnCell("client");

interface ActionProps {
  id: string;
  hidden?: boolean;
  disabled?: boolean;
  reason?: string;
  onSelect: () => void;
}

/** The row's action menu entries, by id. */
function actionsOf(row: ClientRow, handlers: ColumnHandlers = {}): ActionProps[] {
  const cell = clientColumns(handlers)
    .find((column) => column.id === "actions")!
    .cell(row);
  return (cell as ReactElement<{ actions: ActionProps[] }>).props.actions;
}

/** The row's action menu entries, by id, with whether each is offered. */
function offeredActions(row: ClientRow) {
  return Object.fromEntries(actionsOf(row).map((a) => [a.id, !a.hidden]));
}

describe("the client table's columns", () => {
  it("lists client, owner, access, default-in, connections and actions, in that order", () => {
    expect(clientColumns().map((column) => column.id)).toEqual([
      "client",
      "owner",
      "access",
      "defaultIn",
      "connections",
      "actions",
    ]);
  });
});

describe("what may be done to an OAuth client follows the server's verdict", () => {
  it("offers each action the client's `actions` grants", () => {
    expect(offeredActions(clientRow())).toEqual({ edit: true, access: true, delete: true });
    expect(
      offeredActions(clientRow({ actions: { edit: false, delete: false, manage_access: true } })),
    ).toEqual({ edit: false, access: true, delete: false });
    expect(
      offeredActions(clientRow({ actions: { edit: true, delete: true, manage_access: false } })),
    ).toEqual({ edit: true, access: false, delete: true });
    expect(
      offeredActions(clientRow({ actions: { edit: false, delete: false, manage_access: false } })),
    ).toEqual({ edit: false, access: false, delete: false });
  });

  it("offers an adopted platform client's server-granted actions, not an edit the server withholds", () => {
    const row = clientRow({
      ...ADOPTED,
      actions: { edit: false, delete: true, manage_access: true },
    });
    expect(offeredActions(row)).toEqual({ edit: false, access: true, delete: true });
  });

  it("calls each handler with the row, and carries the delete lock reason", () => {
    const calls: string[] = [];
    const row = clientRow();
    const actions = actionsOf(row, {
      onEdit: (r) => calls.push(`edit:${r.client.client_ref}`),
      onManageAccess: (r) => calls.push(`access:${r.client.client_ref}`),
      onDelete: (r) => calls.push(`delete:${r.client.client_ref}`),
      deleteLockReason: () => "locked",
    });
    for (const action of actions) action.onSelect();

    expect(calls).toEqual(["edit:icl_a", "access:icl_a", "delete:icl_a"]);
    expect(actions.find((a) => a.id === "delete")).toMatchObject({ reason: "locked" });
    expect(actions.find((a) => a.id === "edit")!.reason).toBeUndefined();
  });

  it("disables Delete only on the row with a write in flight", () => {
    const row = clientRow();
    expect(
      actionsOf(row, { pendingClientRef: "icl_a" }).find((a) => a.id === "delete")!.disabled,
    ).toBe(true);
    expect(
      actionsOf(row, { pendingClientRef: "icl_other" }).find((a) => a.id === "delete")!.disabled,
    ).toBe(false);
  });
});

describe("an adopted platform client", () => {
  it("is badged Platform next to its name", () => {
    expect(renderToStaticMarkup(<>{clientCell()(clientRow(ADOPTED))}</>)).toContain(
      i18n.t("integration.clients.platformBadge", { ns: "settings" }),
    );
  });

  it("carries no Platform badge on a client with its own credentials", () => {
    const html = renderToStaticMarkup(<>{clientCell()(clientRow())}</>);
    expect(html).not.toContain(i18n.t("integration.clients.platformBadge", { ns: "settings" }));
  });
});

describe("an adopted platform client the deployment no longer provides", () => {
  it("is badged Unavailable", () => {
    expect(renderToStaticMarkup(<>{clientCell()(clientRow(UNAVAILABLE))}</>)).toContain(
      i18n.t("integration.clients.unavailable", { ns: "settings" }),
    );
  });

  it("CONTROL: an available client shows no Unavailable badge", () => {
    expect(renderToStaticMarkup(<>{clientCell()(clientRow(ADOPTED))}</>)).not.toContain(
      i18n.t("integration.clients.unavailable", { ns: "settings" }),
    );
  });
});

describe("the owner and access columns", () => {
  it("names the owner space, or says it is not visible when the listing lacks it", async () => {
    await i18n.changeLanguage("fr");
    const html = render(<>{clientColumnCell("owner")(clientRow())}</>);
    expect(html).toContain("oauth-client-owner-icl_a");
    expect(html).toContain("Espace non visible");
  });

  it("sums the access up in words, in French", async () => {
    await i18n.changeLanguage("fr");
    const access = (over: Partial<IntegrationClient>) =>
      render(<>{clientColumnCell("access")(clientRow(over))}</>);

    expect(access({ all_personal_spaces: true, all_team_spaces: true })).toContain(
      "Tous les espaces",
    );
    expect(access({})).toContain("Son espace seulement");
    expect(access({ all_personal_spaces: true, space_ids: ["spc_1", "spc_2"] })).toContain(
      "Tous les espaces personnels · 2 espaces d'équipe",
    );
    expect(access({ all_personal_spaces: true })).toContain("Tous les espaces personnels");
    expect(access({ all_team_spaces: true })).toContain("Tous les espaces d'équipe");
    expect(access({ space_ids: ["spc_1"] })).toContain("1 espace d'équipe");
  });

  it("calls an auto-provisioned client what it is, whatever it reaches", async () => {
    await i18n.changeLanguage("fr");
    expect(
      render(<>{clientColumnCell("access")(clientRow({ auto_provisioned: true }))}</>),
    ).toContain("Auto-enregistré");
  });
});

describe("the default-in and connections columns", () => {
  const orgRow: ClientRow = clientRow(
    { all_personal_spaces: true, all_team_spaces: true, connection_count: 3 },
    { orgDefault: true },
  );

  it("badges the org default and counts the connections in the organization", async () => {
    await i18n.changeLanguage("fr");
    expect(render(<>{clientColumnCell("defaultIn")(orgRow)}</>)).toContain("Organisation");
    expect(render(<>{clientColumnCell("connections")(orgRow)}</>)).toContain(
      "3 dans l’organisation",
    );
  });

  it("CONTROL: draws nothing for a client that is no default", async () => {
    await i18n.changeLanguage("fr");
    const html = render(<>{clientColumnCell("defaultIn")(clientRow())}</>);
    expect(html).not.toContain("Organisation");
    expect(html).not.toContain("oauth-client-default-in-");
  });

  it("counts a client's connections org-wide, none included", async () => {
    await i18n.changeLanguage("fr");
    expect(
      render(<>{clientColumnCell("connections")(clientRow({ connection_count: 1 }))}</>),
    ).toContain("1 dans l’organisation");
    expect(render(<>{clientColumnCell("connections")(clientRow())}</>)).toContain(
      "Aucune dans l’organisation",
    );
  });
});

describe("an OAuth client whose last refresh the provider refused", () => {
  const REFUSED = {
    last_refresh_error: "invalid_client",
    last_refresh_error_at: "2026-03-04T12:00:00Z",
  };

  it("shows a warning naming the code", async () => {
    await i18n.changeLanguage("fr");
    const html = renderToStaticMarkup(<>{clientCell()(clientRow(REFUSED))}</>);
    expect(html).toContain("oauth-client-refresh-error-icl_a");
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
    expect(renderToStaticMarkup(<>{clientCell()(clientRow())}</>)).not.toContain(
      "oauth-client-refresh-error",
    );
  });
});
