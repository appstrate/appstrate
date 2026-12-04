// SPDX-License-Identifier: Apache-2.0

/** The connection request table: the set, each recipient under their status, who asked and when. */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { ConnectionRequest } from "../../../hooks/use-connection-requests.ts";
import type { DataColumn } from "../../data-table.tsx";
import { useConnectionRequestColumns } from "../connection-request-columns.tsx";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const REQUEST: ConnectionRequest = {
  id: "r1",
  integration_package_id: "@acme/gmail",
  auth_key: "google",
  scope_set: { id: "s1", name: "Envoi" },
  message: null,
  created_by_name: "Alice Admin",
  createdAt: "2026-12-01T10:00:00Z",
  recipients: [
    {
      userId: "u1",
      name: "Bob",
      email: "bob@acme.test",
      status: "pending",
      declined_at: null,
      fulfilled_at: null,
    },
    {
      userId: "u2",
      name: "Carol",
      email: "carol@acme.test",
      status: "fulfilled",
      declined_at: null,
      fulfilled_at: "2026-12-01T11:30:00Z",
    },
    {
      userId: "u3",
      name: "Dan",
      email: "dan@acme.test",
      status: "declined",
      declined_at: "2026-12-01T11:00:00Z",
      fulfilled_at: null,
    },
  ],
};

interface ColumnOptions {
  several?: boolean;
  canCancel?: boolean;
}

function Probe({
  options,
  onColumns,
}: {
  options: ColumnOptions;
  onColumns: (columns: DataColumn<ConnectionRequest>[]) => void;
}): ReactElement | null {
  onColumns(
    useConnectionRequestColumns({
      authLabel: () => (options.several ? "OAuth2 (google)" : undefined),
      canCancel: options.canCancel ?? true,
      pendingId: null,
      onCancel: () => {},
    }),
  );
  return null;
}

function columns(options: ColumnOptions = {}) {
  let result: DataColumn<ConnectionRequest>[] = [];
  render(<Probe options={options} onColumns={(found) => (result = found)} />);
  return result;
}

const cell = (id: string, options?: Parameters<typeof columns>[0]) =>
  render(
    <>
      {columns(options)
        .find((c) => c.id === id)!
        .cell(REQUEST)}
    </>,
  );

const S = (status: string) => i18n.t(`settings:integration.connectionRequests.status.${status}`);

describe("the connection request columns", () => {
  it("names the permission set, without an auth when the integration has one", () => {
    const html = cell("set");
    expect(html).toContain("Envoi");
    expect(html).not.toContain("OAuth2 (google)");
  });

  it("names the auth under the set when the integration has several", () => {
    expect(cell("set", { several: true })).toContain("OAuth2 (google)");
  });

  it("lists every recipient with the status badge of their own answer", () => {
    const html = cell("recipients");
    for (const [userId, name, status] of [
      ["u1", "Bob", "pending"],
      ["u2", "Carol", "fulfilled"],
      ["u3", "Dan", "declined"],
    ] as const) {
      expect(html).toContain(name);
      expect(html).toMatch(
        new RegExp(`data-testid="connection-request-status-${userId}"[^>]*>${S(status)}<`),
      );
    }
  });

  it("shows who asked, and a dash when that account is gone", () => {
    expect(cell("requestedBy")).toContain("Alice Admin");
    const gone = render(
      <>
        {columns()
          .find((c) => c.id === "requestedBy")!
          .cell({ ...REQUEST, created_by_name: null })}
      </>,
    );
    expect(gone).toContain("—");
  });

  it("ends each row with its menu only for who may cancel", () => {
    expect(columns().map((c) => c.id)).toEqual([
      "set",
      "recipients",
      "requestedBy",
      "date",
      "actions",
    ]);
    expect(columns({ canCancel: false }).map((c) => c.id)).not.toContain("actions");
  });
});
