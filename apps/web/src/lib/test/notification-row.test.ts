// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { notificationHref, notificationRow, type NotificationItem } from "../notification-row";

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
  notificationRow(REQUESTED, () => undefined, canReach, i18n.t.bind(i18n), {
    org: "acme",
    space: "spc_1",
  });

describe("notificationRow, connection_requested", () => {
  it("says who asks to connect which integration, the permission set on the second line", () => {
    const view = row(() => true);
    expect(view.title).toBe("Alice vous demande de connecter Notes");
    expect(view.message).toBe("Jeu de permissions : Envoi");
  });

  it("leads to the integration's page with the connect dialog and the request in the address", () => {
    expect(row(() => true).target).toBe(
      "/o/acme/s/spc_1/integrations/@acme/notes?connectScopes=google&connectionRequest=6f1c0a52-0000-4000-8000-000000000001#connections",
    );
  });

  it("leads to the integration's page in the request's own space under « Tous les espaces »", () => {
    // The connect dialog acts in the space of the page: the one the request was made in.
    const view = notificationRow(
      REQUESTED,
      () => undefined,
      () => true,
      i18n.t.bind(i18n),
      {
        org: "acme",
        space: "all",
      },
    );
    expect(view.target).toStartWith("/o/acme/s/spc_1/integrations/@acme/notes?");
  });

  it("leads nowhere when the page is closed to the reader", () => {
    expect(row(() => false).target).toBeNull();
  });
});

describe("notificationRow, integration_tools_review", () => {
  const REVIEW = {
    ...REQUESTED,
    type: "integration_tools_review",
    payload: { packageId: "@acme/notes", integration_name: "Notes" },
  } as NotificationItem;
  const review = (canReach: (target: string) => boolean) =>
    notificationRow(REVIEW, () => undefined, canReach, i18n.t.bind(i18n), {
      org: "acme",
      space: "spc_1",
    });

  it("leads to the « Outils » tab of the integration's sheet, where the organization decides", () => {
    const view = review(() => true);
    expect(view.title).toBe(i18n.t("notifications.integrationToolsReview", { name: "Notes" }));
    expect(view.target).toBe("/o/acme/packages/@acme/notes#tools");
  });

  it("leads nowhere when the sheet is closed to the reader", () => {
    expect(review(() => false).target).toBeNull();
  });
});

describe("notificationHref", () => {
  const failed = { ...REQUESTED, type: "run_failed", spaceId: "spc_2" } as NotificationItem;

  it("opens the failed run's address in the notification's own space", () => {
    expect(
      notificationHref(failed, "/o/acme/s/spc_1/agents/@acme/notes/runs/run_1", {
        org: "acme",
        space: "spc_1",
      }),
    ).toBe("/o/acme/s/spc_2/agents/@acme/notes/runs/run_1");
  });

  it("keeps a run and a notification page under « Tous les espaces »", () => {
    const scope = { org: "acme", space: "all" } as const;
    expect(notificationHref(failed, "/o/acme/s/all/agents/@acme/notes/runs/run_1", scope)).toBe(
      "/o/acme/s/all/agents/@acme/notes/runs/run_1",
    );
    expect(notificationHref(REQUESTED, null, scope)).toBe("/o/acme/s/all/notifications/n1");
  });
});
