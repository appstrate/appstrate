// SPDX-License-Identifier: Apache-2.0

/**
 * An unknown page inside an organization the reader opens answers not-found inside its frame, the
 * sidebar kept (spec §7); only an address whose organization does not resolve answers the bare
 * screen (`OrgScopeGate`).
 */

import { describe, expect, it } from "bun:test";
import { createRoutesFromElements, matchRoutes, Route } from "react-router-dom";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { NotFoundPage, OrgScopeGate, SpaceScopeGate } =
  await import("../../components/route-gate.tsx");
const { organizationRoutes } = await import("../organization.tsx");
const { workRoutes } = await import("../work.tsx");

const WORK_FRAME = "work-frame";

// The `/o/:org` branch as `app.tsx` mounts it, the Work frame's layout marked by an id.
const tree = createRoutesFromElements(
  <Route path="/o/:org" element={<OrgScopeGate pending={null} />}>
    {organizationRoutes}
    <Route id={WORK_FRAME}>{workRoutes}</Route>
  </Route>,
);

const typeOf = (element: unknown) => (element as { type?: unknown } | undefined)?.type;

/** The frame an address renders inside, and what its page is. */
function answer(url: string) {
  const matches = matchRoutes(tree, url) ?? [];
  const work = matches.some((m) => m.route.id === WORK_FRAME);
  // The Organization frame is the pathless layout `organizationRoutes` opens with.
  const organization = matches.some((m) => !m.route.path && m.route.id !== WORK_FRAME);
  return {
    frame: work ? "work" : organization ? "organization" : "none",
    notFound: typeOf(matches[matches.length - 1]?.route.element) === NotFoundPage,
    spaceGate: matches.some((m) => typeOf(m.route.element) === SpaceScopeGate),
  };
}

describe("not-found inside a frame", () => {
  it("answers an unknown page of a space inside the Work frame", () => {
    expect(answer("/o/acme/s/spc_1/no-such-page")).toMatchObject({ frame: "work", notFound: true });
    expect(answer("/o/acme/s/all/agents/@a/b/no/such")).toMatchObject({
      frame: "work",
      notFound: true,
    });
  });

  it("answers an unknown page of the organization inside the Organization frame", () => {
    expect(answer("/o/acme/no-such-page")).toMatchObject({
      frame: "organization",
      notFound: true,
    });
  });

  it("leaves a refused space segment to the space gate, inside the Work frame", () => {
    expect(answer("/o/acme/s/bogus/agents")).toMatchObject({ frame: "work", spaceGate: true });
  });

  it("opens the organization's bare address inside the Work frame", () => {
    // `switchOrg` navigates there: leaving the frame would remount the switcher and close its panel.
    expect(answer("/o/acme")).toMatchObject({ frame: "work", notFound: false });
  });

  it("opens the chat in the Work scope, behind the space gate, and refuses its former address", () => {
    for (const url of ["/o/acme/s/all/chat", "/o/acme/s/spc_1/chat/chs_1"]) {
      expect(answer(url)).toMatchObject({ frame: "work", notFound: false, spaceGate: true });
    }
    for (const url of ["/o/acme/chat", "/o/acme/chat/chs_1"]) {
      expect(answer(url)).toMatchObject({ frame: "organization", notFound: true });
    }
  });

  it("keeps declared pages ahead of the not-found routes", () => {
    expect(answer("/o/acme/s/spc_1/agents")).toMatchObject({ frame: "work", notFound: false });
    expect(answer("/o/acme/settings/members")).toMatchObject({
      frame: "organization",
      notFound: false,
    });
  });
});
