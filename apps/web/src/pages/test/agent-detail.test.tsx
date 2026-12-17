// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's Studio page under the content rule (RBAC spec §6.8): the detail answers in full to a
 * reader holding `agents:read` in some space where the agent is placed, whatever space the page
 * reads in, and in its summary projection (no composition) to a launcher holding only
 * `agents:run` there. The Aperçu follows the projection the server served.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { AgentDetail } from "@appstrate/shared-types";
import { reporter } from "../../test/agent-detail.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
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

const { Route, Routes } = await import("react-router");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../../hooks/use-packages.ts");
const { AgentDetailPage } = await import("../agent-detail.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const ID = "@acme/reporter";
const t = (key: string) => i18n.t(key, { ns: "agents" });
/** The Aperçu's refusal: a role-limit note in place of the definition. */
const ROLE_NOTE = 'role="note"';

/** Runner in Atelier (the space the page reads in), viewer in Studio; placed in both. */
const SPACES = [
  testSpace("spc_a", ["agents:run", "runs:read", "spaces:read"]),
  testSpace("spc_b", ["agents:read", "spaces:read"]),
];

const placedInBoth = (over: Partial<AgentDetail> = {}) =>
  reporter({
    active: true,
    space_ids: ["spc_a", "spc_b"],
    read_space_ids: ["spc_a", "spc_b"],
    ...over,
  });

function renderPage(detail: AgentDetail, spaces: readonly unknown[] = SPACES) {
  const qc = memberSpaceClient(spaces);
  qc.setQueryData(
    packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, ID).queryKey,
    detail,
  );
  return renderInSpace(
    <Routes>
      <Route path="/o/:org/s/:space/agents/:scope/:name" element={<AgentDetailPage />} />
    </Routes>,
    { spanning: false, queryClient: qc, rest: `agents/${ID}` },
  );
}

describe("the agent page's Aperçu under the content rule", () => {
  it("draws the definition to a runner here who reads the agent in another of its spaces", () => {
    // The server served the full projection: `agents:read` in Studio, where it is placed.
    const html = renderPage(placedInBoth());
    expect(html).toContain(t("detail.overview.definition"));
    expect(html).not.toContain(ROLE_NOTE);
  });

  it("says what the role allows when the server served the summary", () => {
    // No space where it is placed grants `agents:read`: the composition is withheld.
    const summary = placedInBoth({
      dependencies: { integrations: [] },
      prompt: undefined,
      manifest: undefined,
      version_count: undefined,
    });
    const html = renderPage(summary, [
      testSpace("spc_a", ["agents:run", "spaces:read"]),
      testSpace("spc_b", ["agents:run", "spaces:read"]),
    ]);
    expect(html).toContain(ROLE_NOTE);
    expect(html).not.toContain(t("detail.overview.definition"));
  });
});
