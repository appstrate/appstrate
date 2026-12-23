// SPDX-License-Identifier: Apache-2.0

/** The connection table's merged columns: account, status, activity. */

import { afterAll, describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { formatDateField } from "../../../lib/format-date.ts";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import type { ConnectionRow } from "../../../lib/connection-rows.ts";
import type { ClientRow } from "../../../lib/integration-clients.ts";
import type { DataColumn } from "../../data-table.tsx";
import { useConnectionColumns, useIntegrationClientColumns } from "../integration-columns.tsx";
import { integrationClient, type ClientOverrides } from "../../../test/integration-client.ts";

await i18nReady;
afterAll(() => i18n.changeLanguage("fr"));

function cellOf(id: string): DataColumn<ConnectionRow>["cell"] {
  let columns: DataColumn<ConnectionRow>[] = [];
  function Probe(): ReactElement | null {
    columns = useConnectionColumns({
      packageId: "@appstrate/google-drive",
      integrationOf: () => ({ manifest: {} as IntegrationManifestView, auths: [] }),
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
  return columns.find((column) => column.id === id)!.cell;
}

const html = (id: string, connection: Partial<ConnectionRow>) =>
  renderToStaticMarkup(<>{cellOf(id)(connection as ConnectionRow)}</>);

// The account cell owns a rename mutation: it needs the providers `render` wraps around it.
const accountHtml = (connection: Partial<ConnectionRow>) =>
  render(<>{cellOf("account")(connection as ConnectionRow)}</>, { queryClient: new QueryClient() });

const CREATED = "2020-01-02T10:00:00Z";
const RECONNECTED = "2020-06-02T10:00:00Z";
const BASE = {
  id: "conn_1",
  label: "work",
  scopes_granted: [],
  variables: null,
  owner_name: "Alice",
};

describe("the connection account column's subtitle", () => {
  it("joins the method and the owner, and no scopes when none are granted", async () => {
    await i18n.changeLanguage("fr");
    const out = accountHtml(BASE);
    expect(out).toContain("OAuth · Alice");
    expect(out).toContain('title="OAuth · Alice"');
  });

  it("names the owner unknown when the owner row is gone", async () => {
    await i18n.changeLanguage("fr");
    expect(accountHtml({ ...BASE, owner_name: null })).toContain("OAuth · Inconnu");
  });

  it("adds the granted scopes, the raw ones in the full title", async () => {
    await i18n.changeLanguage("fr");
    const out = accountHtml({ ...BASE, scopes_granted: ["drive.read", "drive.write"] });
    expect(out).toContain('title="OAuth · Alice · drive.read drive.write"');
    expect(out).toContain('title="drive.read drive.write"');
  });
});

describe("the connection status column's expiry line", () => {
  it("says when the credential expires, the French way, the exact time on hover", async () => {
    await i18n.changeLanguage("fr");
    const out = html("status", { expiresAt: "2026-03-04T12:00:00Z" });
    expect(out).toContain("Expire le 04/03/2026");
    expect(out).toContain('title="04/03/2026');
  });

  it("CONTROL: and the American way in English", async () => {
    await i18n.changeLanguage("en");
    expect(html("status", { expiresAt: "2026-03-04T12:00:00Z" })).toContain("Expires 03/04/2026");
  });

  it("draws no expiry line for a credential that does not expire", async () => {
    await i18n.changeLanguage("fr");
    expect(html("status", { expiresAt: null })).not.toContain("Expire");
  });
});

describe("the connection activity column", () => {
  it("reads the last use relative, the exact time on hover", async () => {
    await i18n.changeLanguage("fr");
    const out = html("activity", {
      createdAt: CREATED,
      reconnected_at: null,
      lastUsedAt: RECONNECTED,
    });
    expect(out).toContain("Utilisée ");
    expect(out).toContain(`dateTime="${RECONNECTED}"`);
    expect(out).toContain(`title="${formatDateField(RECONNECTED, "datetime")}"`);
  });

  it("says « Aucun appel » for null, the full « Aucun appel enregistré » on hover", async () => {
    await i18n.changeLanguage("fr");
    const out = html("activity", { createdAt: CREATED, reconnected_at: null, lastUsedAt: null });
    expect(out).toContain(">Aucun appel<");
    expect(out).toContain('title="Aucun appel enregistré"');
  });

  it("leaves the last use a dash when the key is absent", async () => {
    await i18n.changeLanguage("fr");
    const out = html("activity", { createdAt: CREATED, reconnected_at: null });
    expect(out).toContain("—");
    expect(out).not.toContain("Aucun appel");
  });

  it("reads « Connectée » with the creation when never reconnected", async () => {
    await i18n.changeLanguage("fr");
    const out = html("activity", { createdAt: CREATED, reconnected_at: null, lastUsedAt: null });
    expect(out).toContain("Connectée ");
    expect(out).not.toContain("Reconnectée");
    expect(out).toContain(`dateTime="${CREATED}"`);
    expect(out).toContain("Connectée le ");
  });

  it("reads « Reconnectée » with the reconnect over the creation", async () => {
    await i18n.changeLanguage("fr");
    const out = html("activity", {
      createdAt: CREATED,
      reconnected_at: RECONNECTED,
      lastUsedAt: null,
    });
    expect(out).toContain("Reconnectée ");
    expect(out).toContain(`dateTime="${RECONNECTED}"`);
    expect(out).not.toContain(`dateTime="${CREATED}"`);
    expect(out).toContain("Reconnectée le ");
  });
});

function clientRow(over: ClientOverrides = {}, rowOver: Partial<ClientRow> = {}): ClientRow {
  const client = integrationClient("icl_a", over);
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
  onEdit?: (row: ClientRow) => void;
  onManageAccess?: (row: ClientRow) => void;
  onDelete?: (row: ClientRow) => void;
}

function clientColumns(handlers: ColumnHandlers = {}): DataColumn<ClientRow>[] {
  let columns: DataColumn<ClientRow>[] = [];
  function Probe(): ReactElement | null {
    columns = useIntegrationClientColumns({
      homed: true,
      pendingClientRef: null,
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
  it("lists client, access, default-in, connections and actions, in that order", () => {
    expect(clientColumns().map((column) => column.id)).toEqual([
      "client",
      "access",
      "defaultIn",
      "connections",
      "actions",
    ]);
  });
});

describe("what may be done to an OAuth client follows the server's verdict", () => {
  it("offers each action the client's `allowed_actions` grants", () => {
    expect(offeredActions(clientRow())).toEqual({ edit: true, access: true, delete: true });
    expect(offeredActions(clientRow({ allowed_actions: ["manage_access"] }))).toEqual({
      edit: false,
      access: true,
      delete: false,
    });
    expect(offeredActions(clientRow({ allowed_actions: ["edit", "delete"] }))).toEqual({
      edit: true,
      access: false,
      delete: true,
    });
    expect(offeredActions(clientRow({ allowed_actions: [] }))).toEqual({
      edit: false,
      access: false,
      delete: false,
    });
  });

  it("offers an adopted platform client's server-granted actions, not an edit the server withholds", () => {
    const row = clientRow({
      ...ADOPTED,
      allowed_actions: ["delete", "manage_access"],
    });
    expect(offeredActions(row)).toEqual({ edit: false, access: true, delete: true });
  });

  it("calls each handler with the row", () => {
    const calls: string[] = [];
    const row = clientRow();
    const actions = actionsOf(row, {
      onEdit: (r) => calls.push(`edit:${r.client.client_ref}`),
      onManageAccess: (r) => calls.push(`access:${r.client.client_ref}`),
      onDelete: (r) => calls.push(`delete:${r.client.client_ref}`),
    });
    for (const action of actions) action.onSelect();

    expect(calls).toEqual(["edit:icl_a", "access:icl_a", "delete:icl_a"]);
    expect(actions.find((a) => a.id === "delete")!.reason).toBeUndefined();
  });

  it("keeps Delete visible, with its reason, while the client is the default in use", () => {
    const row = clientRow({ default_in_use: true, allowed_actions: ["edit", "manage_access"] });
    expect(actionsOf(row).find((a) => a.id === "delete")).toMatchObject({
      hidden: false,
      reason: i18n.t("integration.clients.orgDefault.deleteLocked", { ns: "settings" }),
    });
  });

  it("hides Delete from a caller who does not govern the client, even while its default is in use", () => {
    const row = clientRow({ default_in_use: true, allowed_actions: [] });
    expect(actionsOf(row).find((a) => a.id === "delete")?.hidden).toBe(true);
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

describe("the access column", () => {
  it("sums the access up in words, in French", async () => {
    await i18n.changeLanguage("fr");
    const access = (over: ClientOverrides) =>
      render(<>{clientColumnCell("access")(clientRow(over))}</>);

    expect(access({})).toContain("Le propriétaire de l'intégration seulement");
    expect(access({ space_ids: ["spc_1", "spc_2"] })).toContain("2 espaces d'équipe");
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
    { all_team_spaces: true, connection_count: 3 },
    { orgDefault: true },
  );

  it("badges the org default and counts the connections in the organization", async () => {
    await i18n.changeLanguage("fr");
    expect(render(<>{clientColumnCell("defaultIn")(orgRow)}</>)).toContain("Organisation");
    expect(render(<>{clientColumnCell("connections")(orgRow)}</>)).toContain(
      "3 dans l'organisation",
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
    ).toContain("1 dans l'organisation");
    expect(render(<>{clientColumnCell("connections")(clientRow())}</>)).toContain(
      "Aucune dans l'organisation",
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

describe("an OAuth client whose credentials belong to another server", () => {
  const BADGE = "oauth-client-server-changed-icl_a";

  it("says so before any refresh was stopped, in a short label", async () => {
    for (const [lang, label] of [
      ["fr", "Serveur changé"],
      ["en", "Server changed"],
    ] as const) {
      await i18n.changeLanguage(lang);
      const html = renderToStaticMarkup(<>{clientCell()(clientRow({ server_changed: true }))}</>);
      expect(html).toContain(BADGE);
      expect(html).toContain(`>${label}<`);
    }
  });

  it("stands for the refresh stopped for it, whose code no provider answered", async () => {
    await i18n.changeLanguage("fr");
    const html = renderToStaticMarkup(
      <>
        {clientCell()(
          clientRow({
            server_changed: true,
            last_refresh_error: "oauth_client_server_changed",
            last_refresh_error_at: "2026-03-04T12:00:00Z",
          }),
        )}
      </>,
    );
    expect(html).toContain(BADGE);
    expect(html).not.toContain("oauth-client-refresh-error");
    expect(html).not.toContain("oauth_client_server_changed");
  });

  it("says nothing of a refresh stopped for a server that is the client's again", async () => {
    await i18n.changeLanguage("fr");
    const html = renderToStaticMarkup(
      <>{clientCell()(clientRow({ last_refresh_error: "oauth_client_server_changed" }))}</>,
    );
    expect(html).not.toContain("client-badges");
  });

  it("CONTROL: says nothing for a client of the integration's own server", async () => {
    expect(renderToStaticMarkup(<>{clientCell()(clientRow())}</>)).not.toContain(BADGE);
  });
});

describe("the OAuth client's name and its badges", () => {
  const BADGED = {
    platform: ADOPTED,
    unavailable: UNAVAILABLE,
    refused: { last_refresh_error: "invalid_client", last_refresh_error_at: null },
    "server changed": { server_changed: true },
  } satisfies Record<string, ClientOverrides>;

  it.each(Object.entries(BADGED))(
    "gives the name a line of its own above a badge that shrinks (%s)",
    async (_, over) => {
      await i18n.changeLanguage("fr");
      const html = renderToStaticMarkup(<>{clientCell()(clientRow(over))}</>);
      const [name, badges, ...rest] = html.split('data-slot="client-badges"');
      expect(rest).toEqual([]);
      expect(name).toContain("truncate");
      expect(name).not.toContain("rounded-full");
      // The info button alone keeps its size: a long label ends in an ellipsis, whole on hover.
      const labels = [
        ...badges!.matchAll(/<div class="([^"]*rounded-full[^"]*)"[^>]*title="([^"]*)"/g),
      ];
      expect(labels.length).toBeGreaterThan(0);
      for (const [, classes, title] of labels) {
        expect(classes).toContain("min-w-0");
        expect(classes).not.toContain("shrink-0");
        expect(badges).toContain(`<span class="truncate">${title}</span>`);
      }
    },
  );

  it("keeps a client without a badge on one line", () => {
    const html = renderToStaticMarkup(<>{clientCell()(clientRow())}</>);
    expect(html).not.toContain('data-slot="client-badges"');
  });
});
