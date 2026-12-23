// SPDX-License-Identifier: Apache-2.0

/** The message a run's agent sent its reader, at the top of the run's page when the address names it. */

import { describe, expect, it } from "bun:test";
import { Route, Routes } from "react-router";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { RunDetailPage } = await import("../run-detail.tsx");
const { runKeys } = await import("../../lib/query-keys.ts");
const { makeNotification } = await import("../../test/notification-fixture.ts");
const { makeRun } = await import("../../test/run-fixture.ts");
const { failRead, memberSpaceClient, renderInSpace, testSpace } =
  await import("../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const KEY = [
  "get",
  "/api/notifications/{id}",
  {
    params: {
      header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
      path: { id: "ntf_1" },
    },
  },
];
const MESSAGE = "12 factures attendent votre relecture.";

/** The page of `run_1`; `answer`: the notification its address names, `refused`, or none yet. */
function page(
  answer?: ReturnType<typeof makeNotification> | "refused",
  { search = "?notification=ntf_1", spanning = false } = {},
) {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["runs:read", "agents:read"])]);
  const run = makeRun({ id: "run_1", spaceId: "spc_a", packageId: "@acme/worker" });
  queryClient.setQueryData(runKeys.detail("org_1", "spc_a", "run_1"), run);
  if (spanning) {
    queryClient.setQueryData(
      ["get", "/api/orgs/{orgId}/runs/{id}", { params: { path: { orgId: "org_1", id: "run_1" } } }],
      run,
    );
  }
  if (answer === "refused") {
    queryClient.setQueryDefaults(KEY, { retryOnMount: false });
    failRead(queryClient, KEY);
  } else if (answer) {
    queryClient.setQueryData(KEY, answer);
  }
  const html = renderInSpace(
    <Routes>
      <Route path="/o/:org/s/:space/agents/:scope/:name/runs/:runId" element={<RunDetailPage />} />
    </Routes>,
    { spanning, readSpace: false, queryClient, rest: "agents/@acme/worker/runs/run_1", search },
  );
  // The run's own page is drawn in every case.
  expect(html).toContain("data-run-detail-surface");
  return html;
}

describe("the message of a run's agent", () => {
  it("stands in full above the page's content", () => {
    const html = page(makeNotification("agent_message"));
    expect(html).toContain("Factures prêtes");
    expect(html.indexOf(MESSAGE)).toBeGreaterThan(-1);
    expect(html.indexOf(MESSAGE)).toBeLessThan(html.indexOf("data-run-detail-surface"));
  });

  it("is read in the run's own space under « Tous les espaces »", () => {
    expect(page(makeNotification("agent_message"), { spanning: true })).toContain(MESSAGE);
  });

  it("is absent when the address names none", () => {
    expect(page(makeNotification("agent_message"), { search: "" })).not.toContain(MESSAGE);
  });

  it("is absent while loading, for another kind, for another run's, and when the read is refused", () => {
    const silent = page(undefined, { search: "" }).length;
    for (const answer of [
      undefined,
      makeNotification("run_failed"),
      makeNotification("agent_message", { runId: "run_2" }),
      "refused" as const,
    ]) {
      const html = page(answer);
      expect(html).not.toContain(MESSAGE);
      expect(html).toHaveLength(silent);
    }
  });
});
