// SPDX-License-Identifier: Apache-2.0

/**
 * What the detail page of a switched-off agent says, and to whom.
 *
 * The page opens in full for such an agent — reading and configuring a package
 * is not running it, so every read route answers 200 and only the execution
 * doors refuse — and the server reports the blockage on the readiness read
 * (`agent_not_active`, 200) rather than 404-ing the panel that would have
 * displayed it. This banner is that display: ONE line of state and a switch,
 * because the reader arrived from the space library or from a kept link, both
 * of which already say the package is off here. Two halves are worth pinning:
 * it states the blockage to everyone, and it offers the switch only to a caller
 * the activation route would actually accept (the verdict the server serves on the
 * agent's library row — the type's grant in THIS space, or owning it, RBAC spec
 * §3.6).
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { AgentInactiveAlert } = await import("../package-detail/agent-inactive-alert.tsx");
const { $api } = await import("../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const i18n = i18nModule.default;
const SPACE_ID = "spc_a";

type Verdict = "allowed" | "not_shareable" | "forbidden";

/** The banner in Atelier, whose library row carries `verdict`; across spaces when `overview`. */
function renderAlert(verdict: Verdict, overview = false): string {
  const queryClient = memberSpaceClient([
    testSpace(SPACE_ID, ["agents:read"]),
    testSpace("spc_b", ["agents:read"]),
  ]);
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/spaces/{id}/library", {
      params: { path: { id: SPACE_ID }, header: { "X-Org-Id": "org_1" } },
    }).queryKey,
    {
      object: "library",
      spaces: [],
      packages: {
        agent: [
          {
            id: "@acme/worker",
            org_offerable: false,
            access: { all_personal_spaces: false, all_team_spaces: false, space_ids: [] },
            active_by_default: false,
            placements: [],
            activation: [{ spaceId: SPACE_ID, activate: verdict, deactivate: verdict }],
          },
        ],
        skill: [],
        integration: [],
      },
    },
  );
  return renderInSpace(<AgentInactiveAlert packageId="@acme/worker" inactive />, {
    overview,
    queryClient,
    spaceId: SPACE_ID,
  });
}

/** The activation control, by the label it carries. */
function hasActivateButton(html: string): boolean {
  const label = i18n.t("detail.activate", { ns: "agents" });
  return html
    .split("<button")
    .slice(1)
    .some((chunk) => chunk.slice(0, chunk.indexOf("</button>")).includes(label));
}

describe("the switched-off banner", () => {
  it("states the blockage and offers the switch when the server allows the act", () => {
    const html = renderAlert("allowed");
    expect(html).toContain(i18n.t("detail.deactivatedHere", { ns: "agents" }));
    expect(hasActivateButton(html)).toBe(true);
  });

  it("CONTROL: states the blockage alone when the server forbids it", () => {
    // The sentence stays, the cure goes — naming a remedy the route would
    // refuse is worse than naming none.
    const html = renderAlert("forbidden");
    expect(html).toContain(i18n.t("detail.deactivatedHere", { ns: "agents" }));
    expect(hasActivateButton(html)).toBe(false);
  });
});

describe("the banner of an agent that runs", () => {
  it("draws nothing, keeping its mount for the question « Activer » opened", () => {
    const queryClient = memberSpaceClient([testSpace(SPACE_ID, ["agents:read"])]);
    const html = renderInSpace(<AgentInactiveAlert packageId="@acme/worker" inactive={false} />, {
      overview: false,
      queryClient,
      spaceId: SPACE_ID,
    });
    expect(html).toBe("");
  });
});

describe("the switched-off banner in « Tous les espaces »", () => {
  it("is silent: it would speak of a space the page does not name", () => {
    expect(renderAlert("allowed", true)).toBe("");
  });
});
