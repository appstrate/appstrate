// SPDX-License-Identifier: Apache-2.0

/** A run list whose background refetch failed keeps the runs it already shows. */

import { describe, it, expect } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { EnrichedRun, ListEnvelope } from "@appstrate/shared-types";
import commonFr from "../../locales/fr/common.json";
import i18n, { i18nReady } from "../../i18n.ts";
import { paginatedRunsKeys } from "../../lib/query-keys.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } from "../../test/space-context.ts";
import { RunList } from "../run-list.tsx";
import { makeRun } from "../../test/run-fixture.ts";

installSpaStorage();
await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const RUN_HREF = `/o/acme/s/spc_a/agents/${PACKAGE_ID}/runs/run_1`;

const readerClient = () => memberSpaceClient([testSpace("spc_a", ["agents:read", "runs:read"])]);

/** The agent's Runs tab, in the space `spc_a` of the test organization. */
const renderList = (queryClient: QueryClient) =>
  renderInSpace(<RunList packageId={PACKAGE_ID} />, {
    queryClient,
    spanning: false,
    rest: `agents/${PACKAGE_ID}`,
  });

/** The cache entry `RunList` reads for an agent's first page, left failed by its last fetch. */
function failedQuery(data: ListEnvelope<EnrichedRun> | undefined): QueryClient {
  const queryClient = readerClient();
  const key = paginatedRunsKeys.list(
    TEST_ORG.id,
    "spc_a",
    `/agents/${PACKAGE_ID}/runs`,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    25,
  );
  queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
  if (data) queryClient.setQueryData(key, { pages: [data], pageParams: [undefined] });
  const query = queryClient.getQueryCache().build(queryClient, { queryKey: key });
  query.setState({ status: "error", error: new Error("refetch failed"), fetchFailureCount: 1 });
  return queryClient;
}

describe("RunList after a failed fetch", () => {
  it("keeps the loaded runs when a background refetch fails", () => {
    const envelope = {
      object: "list",
      data: [makeRun({ packageId: PACKAGE_ID })],
      total: 1,
      hasMore: false,
    } as unknown as ListEnvelope<EnrichedRun>;
    const html = renderList(failedQuery(envelope));
    expect(html).toContain(RUN_HREF);
    expect(html).not.toContain(commonFr["error.generic"]);
  });

  it("says the listing failed when nothing was ever loaded", () => {
    const html = renderList(failedQuery(undefined));
    expect(html).not.toContain(RUN_HREF);
    expect(html).toContain(commonFr["error.generic"]);
  });
});

describe("RunList inside one agent", () => {
  it("leads « Run » with the number, not the agent the page already names", () => {
    const envelope = {
      object: "list",
      data: [makeRun({ packageId: PACKAGE_ID })],
      total: 1,
      hasMore: false,
    } as unknown as ListEnvelope<EnrichedRun>;
    const html = renderList(failedQuery(envelope));
    expect(html).toContain('data-column="run"');
    expect(html).toContain(">#42<");
    expect(html).not.toContain("bg-identity-");
  });
});

describe("RunList of a schedule", () => {
  it("unfolds its runs, which are roots, without a level", () => {
    const queryClient = readerClient();
    queryClient.setQueryData(
      paginatedRunsKeys.list(
        TEST_ORG.id,
        "spc_a",
        "/schedules/sch_1/runs",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        25,
      ),
      {
        pages: [
          {
            object: "list",
            data: [makeRun({ sub_runs: { total: 2, active: 0, failed: 0 } as never })],
            total: 1,
            hasMore: false,
          },
        ],
        pageParams: [undefined],
      },
    );
    const html = renderInSpace(<RunList scheduleId="sch_1" />, { queryClient, spanning: false });
    expect(html).toMatch(/aria-expanded="false"[^>]*aria-label="Sous-runs de /);
  });
});

describe("RunList narrowed by the runs page's filters", () => {
  it("reads the list of the chosen agent and period", () => {
    const queryClient = readerClient();
    const key = paginatedRunsKeys.list(
      TEST_ORG.id,
      "spc_a",
      `/agents/${PACKAGE_ID}/runs`,
      undefined,
      undefined,
      undefined,
      undefined,
      "7d",
      undefined,
      undefined,
      undefined,
      undefined,
      25,
    );
    queryClient.setQueryData(key, {
      pages: [
        { object: "list", data: [makeRun({ packageId: PACKAGE_ID })], total: 1, hasMore: false },
      ],
      pageParams: [undefined],
    });
    const html = renderInSpace(<RunList agent={PACKAGE_ID} period="7d" />, {
      queryClient,
      spanning: false,
    });
    expect(html).toContain(RUN_HREF);
  });
});
