// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { notificationRow, type NotificationItem } from "../notification-row";

await i18nReady;
await i18n.changeLanguage("fr");

const REQUESTED = {
  id: "n1",
  spaceId: "spc_1",
  type: "connection_requested",
  runId: null,
  payload: {
    packageId: "@acme/notes",
    integration_name: "Notes",
    request_id: "6f1c0a52-0000-4000-8000-000000000001",
    auth_key: "google",
    scope_set_id: "6f1c0a52-0000-4000-8000-000000000002",
    scope_set_name: "Envoi",
    requested_by_name: "Alice",
  },
  read_at: null,
  createdAt: "2026-09-10T10:00:00.000Z",
} as NotificationItem;

const row = (canReach: (target: string) => boolean) =>
  notificationRow(REQUESTED, () => undefined, canReach, i18n.t.bind(i18n));

describe("notificationRow, connection_requested", () => {
  it("says who asks to connect which integration, the permission set on the second line", () => {
    const view = row(() => true);
    expect(view.title).toBe("Alice vous demande de connecter Notes");
    expect(view.message).toBe("Jeu de permissions : Envoi");
  });

  it("leads to the integration's page with the connect dialog and the request in the address", () => {
    expect(row(() => true).target).toBe(
      "/integrations/@acme/notes?connectScopes=google&connectionRequest=6f1c0a52-0000-4000-8000-000000000001#connections",
    );
  });

  it("leads nowhere when the page is closed to the reader", () => {
    expect(row(() => false).target).toBeNull();
  });
});
