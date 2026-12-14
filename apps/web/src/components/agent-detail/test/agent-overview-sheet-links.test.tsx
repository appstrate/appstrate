// SPDX-License-Identifier: Apache-2.0

/**
 * The overview's link to the package's sheet (« Voir le package ») is drawn for a reader the sheet
 * opens for, and its skills link to their Studio pages for a reader their route admits. Where the
 * Studio page reads the agent but the sheet does not open for the reader, the sheet's link is gone
 * and the Studio says what the role refuses, in the refusal note the page's sections always used.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { Route, Routes } from "react-router-dom";
import type { AgentDetail } from "@appstrate/shared-types";
import { reporter } from "../../../test/agent-detail.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { libraryItem } = await import("../../../test/library-item.ts");
const { AgentOverviewSkeleton, AgentOverviewTab } = await import("../agent-overview-tab.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const DETAIL: AgentDetail = reporter({
  dependencies: {
    skills: [{ id: "@acme/notes", name: "Notes", home_writable: false }],
    integrations: [],
  },
});

/** The overview, read by a role holding `permissions`, the library listing `listed` for it. */
function render(
  permissions: string[],
  listed: ReturnType<typeof libraryItem>[] | null,
  { skeleton = false }: { skeleton?: boolean } = {},
) {
  const queryClient = memberSpaceClient([
    { ...testSpace("spc_a", permissions), role: { preset_role: "viewer", name: "viewer" } },
  ]);
  if (listed) {
    queryClient.setQueryData(
      ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
      {
        spaces: [],
        packages: {
          agent: listed.filter((item) => item.type === "agent"),
          skill: listed.filter((item) => item.type === "skill"),
          integration: [],
        },
      },
    );
  }
  if (skeleton) {
    // The skeleton names its agent from the page's address, as the route draws it.
    return renderInSpace(
      <Routes>
        <Route path="/o/:org/s/:space/agents/:scope/:name" element={<AgentOverviewSkeleton />} />
      </Routes>,
      { spanning: false, queryClient, rest: `agents/${PACKAGE_ID}` },
    );
  }
  return renderInSpace(<AgentOverviewTab packageId={PACKAGE_ID} detail={DETAIL} />, {
    spanning: false,
    queryClient,
  });
}

const SHEET = '/o/acme/packages/@acme/reporter"';
const SKILL_PAGE = '/o/acme/s/spc_a/skills/@acme/notes"';
const REFUSED = i18n.t("detail.roleLimit.section", { ns: "agents" }).split("{{role}} ")[1]!;
const NOTE = 'role="note"';

describe("the overview's links to the sheet", () => {
  const listed = [
    libraryItem({ id: PACKAGE_ID, type: "agent" }),
    libraryItem({ id: "@acme/notes", type: "skill" }),
  ];

  it("link the package's sheet and its skills' Studio pages for a reader both open for", () => {
    const html = render(["agents:read", "skills:read", "spaces:read"], listed);
    expect(html).toContain(SHEET);
    expect(html).toContain(SKILL_PAGE);
    expect(html).not.toContain(NOTE);
  });

  it("are gone for a reader the library lists nothing for, and the refusal note stands in", () => {
    // A runner given `agents:read` by hand but not the catalogue's floor, or the reverse: the
    // sheet is not theirs, whatever the Studio page reads.
    const html = render(["agents:read"], []);
    expect(html).not.toContain("/o/acme/packages/");
    expect(html).toContain("Notes");
    expect(html).toContain(NOTE);
    expect(html).toContain(REFUSED);
  });

  it("keep the skill as text where its Studio page refuses the reader (no `skills:read`)", () => {
    const html = render(["agents:read", "spaces:read"], [listed[0]!]);
    expect(html).toContain(SHEET);
    expect(html).not.toContain(SKILL_PAGE);
    expect(html).toContain("Notes");
  });

  it("say nothing while the library has not answered", () => {
    const html = render(["agents:read"], null);
    expect(html).not.toContain("/o/acme/packages/");
    expect(html).not.toContain(NOTE);
  });
});

describe("the overview's skeleton", () => {
  it("reserves the refusal note where the loaded card draws it", () => {
    const html = render(["agents:read"], [], { skeleton: true });
    expect(html).toContain(NOTE);
    expect(html).toContain(REFUSED);
  });

  it("draws « Voir le package » for a reader the sheet opens for, and no note", () => {
    const html = render(
      ["agents:read", "spaces:read"],
      [libraryItem({ id: PACKAGE_ID, type: "agent" })],
      { skeleton: true },
    );
    expect(html).toContain(SHEET);
    expect(html).not.toContain(NOTE);
  });
});
