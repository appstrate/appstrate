// SPDX-License-Identifier: Apache-2.0

/**
 * A detail page its read space cannot read. An agent's or a skill's content answers alike from
 * every space the reader enters, so a refusal names no space, in one space as under `/s/all`.
 * Otherwise, out of « Tous les espaces », or for a failure that is no refusal, it says so. Under
 * `/s/all` the address names no space: a run's page, already read in the space the organization
 * found holding it, says it is unavailable in none of the reader's spaces; an integration's page,
 * the view of one space holding it, waits for the look-up across spaces and rereads it in the next
 * space holding it (the page's pick, drawing its skeleton meanwhile: the pick is an effect), the
 * address unchanged. Which space is `nextReadSpace`'s (`lib/across-spaces.ts`).
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/" },
});

const { $api, ApiError } = await import("../../api/client.ts");
const { ALL_SPACES, studioPath } = await import("../../lib/addresses.ts");
const { UnreadableDetail } = await import("../unreadable-detail.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const i18nModule = await import("../../i18n.ts");
await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const i18n = i18nModule.default;

const ORG_ID = "org_1";
const GRANTS = ["runs:read", "agents:read", "integrations:read"];
const SPACES = [testSpace("spc_hidden", GRANTS), testSpace("spc_other", GRANTS)];
const PENDING = "PAGE-SKELETON";
const refused = new ApiError("not_found", "not here", 404);

const INTEGRATION_REST = "integrations/@acme/a" as const;
/** The integration's page under « Tous les espaces », where a pick is filed. */
const INTEGRATION_ALL = studioPath({ org: "acme", space: ALL_SPACES }, INTEGRATION_REST);

function detail(options: {
  overview: boolean;
  kind?: "run" | "agent" | "integration";
  error?: unknown;
  seed?: (qc: QueryClient) => void;
  picked?: string;
}): string {
  const kind = options.kind ?? "run";
  const queryClient = memberSpaceClient(SPACES);
  // A look-up seeded as failed stays failed: no retry on mount.
  queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
  options.seed?.(queryClient);
  const error = options.error === undefined ? refused : options.error;
  return renderInSpace(
    kind === "integration" ? (
      <UnreadableDetail
        kind="integration"
        id="@acme/a"
        error={error}
        pending={<span>{PENDING}</span>}
      />
    ) : kind === "agent" ? (
      <UnreadableDetail kind="agent" id="@acme/a" error={error} />
    ) : (
      <UnreadableDetail kind="run" id="run_1" error={error} />
    ),
    {
      spanning: options.overview,
      spaceId: "spc_hidden",
      queryClient,
      rest: kind === "integration" ? INTEGRATION_REST : "agents/@acme/a/runs/run_1",
      search: "?journalFilter=tools",
      readFallback: options.picked
        ? { pathname: INTEGRATION_ALL, spaceId: options.picked }
        : undefined,
    },
  );
}

const UNAVAILABLE = () => i18n.t("common:error.resourceUnavailable");
const HINT_HERE = () => i18n.t("common:error.resourceUnavailableHint");
const HINT_ACROSS = () => i18n.t("common:error.resourceUnavailableHintAcross");

const placements =
  (currentPlaced = true) =>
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
        type: "integration",
        read_space_ids: currentPlaced ? ["spc_other", "spc_hidden"] : ["spc_other"],
      },
    );
    qc.setQueryData(
      $api.queryOptions("get", "/api/spaces", {
        params: { header: { "X-Org-Id": ORG_ID } },
      }).queryKey,
      {
        data: [
          { ...SPACES[0], permissions: GRANTS, shows_studio: true },
          { ...SPACES[1], permissions: GRANTS, shows_studio: true },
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

  it("says an agent refused unavailable in none of the reader's spaces, in one space too", () => {
    // Its content reads the same from every space: no other space would answer.
    for (const overview of [false, true]) {
      const html = detail({ overview, kind: "agent" });
      expect(html).toContain(UNAVAILABLE());
      expect(html).toContain(HINT_ACROSS());
      expect(html).not.toContain(HINT_HERE());
      expect(html).not.toContain(PENDING);
    }
  });

  it("waits for an integration's look-up across spaces with the page's own skeleton", () => {
    expect(detail({ overview: true, kind: "integration" })).toContain(PENDING);
  });

  it("looks an integration read as nothing (a 404 answered `null`) up across spaces", () => {
    expect(detail({ overview: true, kind: "integration", error: null })).toContain(PENDING);
  });

  it("rereads the integration under `all` in the next space holding it, never drawing a blank page", () => {
    // The address stays `/s/all/…`: the page's pick moves its read space, its skeleton drawn meanwhile.
    expect(detail({ overview: true, kind: "integration", seed: placements(false) })).toContain(
      PENDING,
    );
    // The current space is the last one holding it: none left to try.
    expect(detail({ overview: true, kind: "integration", seed: placements(true) })).toContain(
      HINT_ACROSS(),
    );
  });

  it("says unavailable when the space already picked was not followed by the read space", () => {
    const html = detail({
      overview: true,
      kind: "integration",
      seed: placements(false),
      picked: "spc_other",
    });
    expect(html).toContain(HINT_ACROSS());
    expect(html).not.toContain(PENDING);
  });
});
