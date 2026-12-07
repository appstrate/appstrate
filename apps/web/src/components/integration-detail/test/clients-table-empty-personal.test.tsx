// SPDX-License-Identifier: Apache-2.0

/**
 * An empty clients table in the caller's own personal space says the organization's clients do
 * not reach personal spaces; in a team space it keeps the plain « none registered » line.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientsTable } = await import("../clients-table.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const i18n = i18nModule.default;
const tr = (key: string) => i18n.t(key, { ns: "settings" });

const PACKAGE = "@acme/gmail";

function renderEmpty(personal: boolean) {
  const queryClient = memberSpaceClient([
    { ...testSpace("spc_a", ["integrations:read", "integrations:configure"]), personal },
  ]);
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/integrations/{packageId}/auths/{authKey}/clients", {
      params: {
        path: { packageId: PACKAGE, authKey: "primary" },
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
      },
    }).queryKey,
    { object: "list", hasMore: false, default: null, org_default_ref: null, data: [] },
  );
  return renderInSpace(
    <ClientsTable
      packageId={PACKAGE}
      authKey="primary"
      autoProvisioned={false}
      systemClients={[]}
    />,
    { overview: false, queryClient },
  );
}

describe("the clients table's empty state", () => {
  it("names personal spaces in the caller's own personal space", () => {
    const html = renderEmpty(true);
    expect(html).toContain(tr("integration.clients.emptyPersonal"));
    expect(html).toContain(tr("integration.clients.emptyPersonalHint"));
    expect(html).not.toContain(tr("integration.clients.empty"));
  });

  it("CONTROL: keeps the plain line in a team space", () => {
    const html = renderEmpty(false);
    expect(html).toContain(tr("integration.clients.empty"));
    expect(html).not.toContain(tr("integration.clients.emptyPersonal"));
  });
});
