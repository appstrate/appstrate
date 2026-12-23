// SPDX-License-Identifier: Apache-2.0

/**
 * A notification's page: under « Tous les espaces » it reads through the organization, never in a
 * space it was not asked in, and with a space in the address it reads there. The route is open under both.
 */

import { describe, expect, it } from "bun:test";
import { Route, Routes } from "react-router";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { NotificationDetailPage } = await import("../notification-detail.tsx");
const { RouteGate } = await import("../../components/route-gate.tsx");
const { makeNotification } = await import("../../test/notification-fixture.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { acceptsScope } = await import("../../lib/route-access.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const SPACES = [
  testSpace("spc_a", ["runs:read"], "Studio"),
  testSpace("spc_b", ["runs:read"], "Coffre"),
];

const NOTIFICATION = makeNotification("agent_message", {
  spaceId: "spc_b",
  read_at: "2026-09-10T10:05:00.000Z",
});
const MESSAGE = "12 factures attendent votre relecture.";

const ROUTE = "/o/:org/s/:space/notifications/:id";

/** The page at `space` (`all` or a space), `actingSpaceId` the space a spanning render is given. */
function renderAt(
  space: "all" | string,
  actingSpaceId: string,
  notification: ReturnType<typeof makeNotification> = NOTIFICATION,
) {
  const queryClient = memberSpaceClient(SPACES);
  // The notification as its own space answers it, and as the organization does: it finds its space.
  queryClient.setQueryData(
    [
      "get",
      "/api/orgs/{orgId}/notifications/{id}",
      { params: { path: { orgId: "org_1", id: NOTIFICATION.id } } },
    ],
    notification,
  );
  queryClient.setQueryData(
    [
      "get",
      "/api/notifications/{id}",
      {
        params: {
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_b" },
          path: { id: NOTIFICATION.id },
        },
      },
    ],
    notification,
  );
  return renderInSpace(
    <Routes>
      <Route
        path={ROUTE}
        element={
          <RouteGate path={ROUTE} pending={<p>pending</p>}>
            <NotificationDetailPage />
          </RouteGate>
        }
      />
    </Routes>,
    {
      spanning: space === "all",
      // The page names its read space itself, from the notification.
      readSpace: false,
      spaceId: space === "all" ? actingSpaceId : space,
      queryClient,
      rest: `notifications/${NOTIFICATION.id}`,
    },
  );
}

describe("a notification's page", () => {
  it("opens under « Tous les espaces » and in a single space", () => {
    expect(acceptsScope(ROUTE, "all")).toBe(true);
    expect(acceptsScope(ROUTE, "spc_b")).toBe(true);
  });

  it("reads it through the organization under « Tous les espaces », whatever space is given", () => {
    expect(renderAt("all", "spc_a")).toContain(MESSAGE);
    expect(renderAt("all", "spc_b")).toContain(MESSAGE);
  });

  it("reads it in the space its address names, as a reload does", () => {
    // The message body: the page read the notification (the bar renders in the shell's slot).
    expect(renderAt("spc_b", "spc_a")).toContain(MESSAGE);
  });
});
