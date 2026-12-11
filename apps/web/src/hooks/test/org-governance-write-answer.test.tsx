// SPDX-License-Identifier: Apache-2.0

/**
 * A write or a removal of the organization's pin or default answers the organization's read
 * (#2542's shape): the answer goes into that read's cache, which is not fetched again, while the
 * space reads it moved are refreshed.
 */

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { $api, client } = await import("../../api/client.ts");
const { render } = await import("../../test/render.tsx");
const { ORG_DEFAULT, ORG_PIN, useDeleteAdminPin, useSaveIntegrationDefault, useUpsertAdminPin } =
  await import("../use-integrations.ts");
const { orgDefaultRead, orgPinRead } = await import("../../lib/org-integration-requests.ts");
const { orgOnlyHeader } = await import("../use-org-scope.ts");

const INTEGRATION = "@acme/gmail";
const AGENT = "@acme/mailer";
const VIEW = { connection_ids: ["c1"], overrides: [], connections: [] };

const stubs = (["PUT", "DELETE"] as const).map((method) =>
  spyOn(client, method).mockImplementation((async () => ({
    data: { ...VIEW, schedules_disabled_count: 0 },
    response: new Response(),
  })) as never),
);
afterAll(() => stubs.forEach((stub) => stub.mockRestore()));

/** Renders `use` once in `qc`, then hands back what it returned. */
function mounted<T>(use: () => T, qc: QueryClient): T {
  let value!: T;
  function Probe() {
    value = use();
    return null;
  }
  render(<Probe />, { queryClient: qc });
  return value;
}

const header = orgOnlyHeader(null);
const PIN_READ = $api.queryOptions("get", ORG_PIN, orgPinRead(INTEGRATION, AGENT, header)).queryKey;
const DEFAULT_READ = $api.queryOptions(
  "get",
  ORG_DEFAULT,
  orgDefaultRead(INTEGRATION, header),
).queryKey;
const SPACE_PINS = ["get", "/api/integrations/{packageId}/pins", { params: { path: {} } }];

const WRITES = [
  [
    "a pin write",
    PIN_READ,
    (qc: QueryClient) =>
      mounted(() => useUpsertAdminPin(INTEGRATION, "organization"), qc).mutateAsync({
        agentPackageId: AGENT,
        body: { connection_ids: ["c1"] },
      }),
  ],
  [
    "a pin removal",
    PIN_READ,
    (qc: QueryClient) =>
      mounted(() => useDeleteAdminPin(INTEGRATION, "organization"), qc).mutateAsync(AGENT),
  ],
  [
    "a default write",
    DEFAULT_READ,
    (qc: QueryClient) =>
      mounted(() => useSaveIntegrationDefault(INTEGRATION, "organization"), qc).mutateAsync({
        connection_ids: ["c1"],
        enforce: false,
      }),
  ],
  [
    "a default removal",
    DEFAULT_READ,
    (qc: QueryClient) =>
      mounted(() => useSaveIntegrationDefault(INTEGRATION, "organization"), qc).mutateAsync(null),
  ],
] as const;

describe("the organization's level", () => {
  for (const [what, read, write] of WRITES) {
    it(`puts the answer of ${what} into its read, and refreshes the space reads`, async () => {
      const qc = new QueryClient();
      qc.setQueryData(read, { connection_ids: null, overrides: [], connections: [] });
      qc.setQueryData(SPACE_PINS, { data: [] });

      await write(qc);
      expect(qc.getQueryData(read)).toEqual(VIEW);
      expect(qc.getQueryState(read)?.isInvalidated).toBe(false);
      expect(qc.getQueryState(SPACE_PINS)?.isInvalidated).toBe(true);
    });
  }
});
