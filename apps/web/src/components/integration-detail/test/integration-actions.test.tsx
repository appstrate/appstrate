// SPDX-License-Identifier: Apache-2.0

/**
 * The integration Studio page's Actions menu: « Voir le package », as on the agent's and the
 * skill's. The menu is drawn where the sheet opens for the reader, and not otherwise: an empty
 * menu draws no trigger.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/" },
});

const { $api } = await import("../../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { IntegrationActions } = await import("../integration-actions.tsx");
const { i18nReady } = await import("../../../i18n.ts");
await i18nReady;

const ID = "@acme/crm";
const SPACES = [testSpace("spc_a", ["integrations:read", "spaces:read"])];

/** The organization library, listing the integration or not. */
function library(listed: boolean) {
  return {
    object: "library",
    spaces: [{ id: "spc_a", name: "Atelier" }],
    packages: {
      agent: [],
      skill: [],
      integration: listed
        ? [
            {
              id: ID,
              access: { all_team_spaces: false, space_ids: [] },
              allowed_actions: [],
              placements: [{ space_id: "spc_a", via: "home", state: "active", shared_by: null }],
              activation: [],
            },
          ]
        : [],
    },
  };
}

function render(listed: boolean) {
  const queryClient = memberSpaceClient(SPACES);
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
      .queryKey,
    library(listed),
  );
  return renderInSpace(<IntegrationActions packageId={ID} />, {
    spanning: false,
    queryClient,
    rest: `integrations/${ID}`,
  });
}

describe("the integration page's Actions menu", () => {
  it("is drawn where the sheet opens for the reader", () => {
    expect(render(true)).toContain("data-page-actions-trigger");
  });

  it("still copies the identifier where the sheet does not open", () => {
    expect(render(false)).toContain("data-page-actions-trigger");
  });
});
