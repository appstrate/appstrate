// SPDX-License-Identifier: Apache-2.0

/**
 * A detail page its read space cannot read: out of « Tous les espaces », or for a failure that is
 * no refusal, it says so. Under `/s/all` the address names no space: a run's page, already read in
 * the space the organization found holding it, says it is unavailable in none of the reader's
 * spaces; a package's page waits for the look-up across spaces and rereads the package in the next
 * space holding it (the page's pick, drawing its skeleton meanwhile: the pick is an effect), the
 * address unchanged. Which space is `nextReadSpace`'s (`lib/across-spaces.ts`).
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { ALL_SPACES } from "@appstrate/core/dashboard-addresses";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/" },
});

const { $api, ApiError } = await import("../../api/client.ts");
const { studioPath } = await import("../../lib/addresses.ts");
const { UnreadableDetail } = await import("../unreadable-detail.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const i18nModule = await import("../../i18n.ts");
await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const i18n = i18nModule.default;

const ORG_ID = "org_1";
const GRANTS = ["runs:read", "agents:read"];
const SPACES = [testSpace("spc_hidden", GRANTS), testSpace("spc_other", GRANTS)];
const PENDING = "PAGE-SKELETON";
const refused = new ApiError("not_found", "not here", 404);

const AGENT_REST = "agents/@acme/a" as const;
/** The agent's page under « Tous les espaces », where a pick is filed. */
const AGENT_ALL = studioPath({ org: "acme", space: ALL_SPACES }, AGENT_REST);

function detail(options: {
  overview: boolean;
  agent?: { version?: boolean };
  error?: unknown;
  seed?: (qc: QueryClient) => void;
  picked?: string;
}): string {
  const queryClient = memberSpaceClient(SPACES);
  // A look-up seeded as failed stays failed: no retry on mount.
  queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
  options.seed?.(queryClient);
  const error = options.error === undefined ? refused : options.error;
  return renderInSpace(
    options.agent ? (
      <UnreadableDetail
        kind="agent"
        id="@acme/a"
        version={options.agent.version}
        error={error}
        pending={<span>{PENDING}</span>}
      />
    ) : (
      <UnreadableDetail kind="run" id="run_1" error={error} />
    ),
    {
      spanning: options.overview,
      spaceId: "spc_hidden",
      queryClient,
      rest: options.agent ? AGENT_REST : "agents/@acme/a/runs/run_1",
      search: "?journalFilter=tools",
      readFallback: options.picked ? { pathname: AGENT_ALL, spaceId: options.picked } : undefined,
    },
  );
}

const UNAVAILABLE = () => i18n.t("common:error.resourceUnavailable");
const HINT_HERE = () => i18n.t("common:error.resourceUnavailableHint");
const HINT_ACROSS = () => i18n.t("common:error.resourceUnavailableHintAcross");

const placements =
  (readable: boolean, currentPlaced = true) =>
  (qc: QueryClient) => {
    qc.setQueryData(
      $api.queryOptions("get", "/api/packages/{scope}/{name}/home", {
        params: {
          path: { scope: "@acme", name: "a" },
          header: { "X-Org-Id": ORG_ID, "X-Space-Id": "spc_hidden" },
        },
      }).queryKey,
      {
        id: "@acme/a",
        type: "agent",
        read_space_ids: currentPlaced ? ["spc_other", "spc_hidden"] : ["spc_other"],
      },
    );
    qc.setQueryData(
      $api.queryOptions("get", "/api/spaces", {
        params: { header: { "X-Org-Id": ORG_ID } },
      }).queryKey,
      {
        data: [
          { ...SPACES[0], permissions: ["agents:run"], shows_studio: true },
          {
            ...SPACES[1],
            permissions: [readable ? "agents:read" : "agents:run"],
            shows_studio: true,
          },
        ],
      },
    );
  };

describe("UnreadableDetail", () => {
  it("says the resource is unavailable in this space in one space", () => {
    const html = detail({ overview: false });
    expect(html).toContain(UNAVAILABLE());
    expect(html).toContain(HINT_HERE());
  });

  it("shows a failure that is no refusal as it is, across spaces too", () => {
    const html = detail({ overview: true, error: new ApiError("internal", "boom", 500) });
    expect(html).not.toContain(UNAVAILABLE());
    expect(html).not.toContain(PENDING);
  });

  it("says a run refused under `all` unavailable in none of the reader's spaces, waiting for nothing", () => {
    // Its page already reads in the one space the organization found holding it.
    const html = detail({ overview: true });
    expect(html).toContain(UNAVAILABLE());
    expect(html).toContain(HINT_ACROSS());
    expect(html).not.toContain(HINT_HERE());
    expect(html).not.toContain(PENDING);
  });

  it("waits for a package's look-up across spaces with the page's own skeleton", () => {
    expect(detail({ overview: true, agent: {} })).toContain(PENDING);
  });

  it("looks a package read as nothing (a 404 answered `null`) up across spaces", () => {
    expect(detail({ overview: true, agent: {}, error: null })).toContain(PENDING);
  });

  it("rereads the package under `all` in the next space holding it, never drawing a blank page", () => {
    // The address stays `/s/all/…`: the page's pick moves its read space, its skeleton drawn meanwhile.
    expect(detail({ overview: true, agent: {}, seed: placements(false, false) })).toContain(
      PENDING,
    );
    // The home lookup ranks the other placement first. A summary-only read in the
    // current space must not skip a historical version that is readable there.
    expect(detail({ overview: true, agent: { version: true }, seed: placements(true) })).toContain(
      PENDING,
    );
    expect(detail({ overview: true, agent: { version: true }, seed: placements(false) })).toContain(
      HINT_ACROSS(),
    );
  });

  it("says unavailable when the space already picked was not followed by the read space", () => {
    const html = detail({
      overview: true,
      agent: {},
      seed: placements(false, false),
      picked: "spc_other",
    });
    expect(html).toContain(HINT_ACROSS());
    expect(html).not.toContain(PENDING);
  });
});
