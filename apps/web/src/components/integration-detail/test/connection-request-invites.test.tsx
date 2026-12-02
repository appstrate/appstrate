// SPDX-License-Identifier: Apache-2.0

/** The requests waiting for the caller, above the connections of the integration they name. */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import i18n, { i18nReady } from "../../../i18n.ts";
import { $api } from "../../../api/client.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { ConnectionRequest } from "../../../hooks/use-connection-requests.ts";
import { scopeHeader } from "../../../lib/scoping-headers.ts";
import { ConnectionRequestInvites } from "../connection-request-invites.tsx";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const REQUEST: ConnectionRequest = {
  id: "r1",
  integration_package_id: "@acme/gmail",
  auth_key: "google",
  scope_set: { id: "s1", name: "Envoi" },
  message: null,
  created_by_name: "Alice",
  createdAt: "2026-12-01T10:00:00Z",
  recipients: [],
};

function renderInvites(received: ConnectionRequest[]): string {
  const queryClient = new QueryClient();
  const { queryKey } = $api.queryOptions("get", "/api/connection-requests/received", {
    params: { header: scopeHeader(null, null) },
  });
  queryClient.setQueryData(queryKey, { object: "list", data: received, hasMore: false });
  return render(<ConnectionRequestInvites packageId="@acme/gmail" />, { queryClient });
}

describe("ConnectionRequestInvites", () => {
  it("shows who asks and the permission set, with the action that connects", () => {
    const html = renderInvites([REQUEST]);
    expect(html).toContain("Alice vous demande de connecter cette intégration avec le jeu");
    expect(html).toContain("Envoi");
    expect(html).toContain('data-testid="connection-request-connect-r1"');
    expect(html).toContain(i18n.t("agents:detail.integrationConnect"));
  });

  it("shows nothing when no request waits", () => {
    expect(renderInvites([])).not.toContain("connection-request-invites");
  });

  it("shows nothing for a request that names another integration", () => {
    const html = renderInvites([{ ...REQUEST, integration_package_id: "@acme/notion" }]);
    expect(html).not.toContain("connection-request-invites");
    expect(html).not.toContain("Alice");
  });
});
