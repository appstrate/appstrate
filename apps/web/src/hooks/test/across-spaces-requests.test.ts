// SPDX-License-Identifier: Apache-2.0

/**
 * The schedules list asks the current space's `GET /api/schedules` unless it spans spaces, then
 * `GET /api/orgs/{orgId}/schedules`, naming no space: the server lists every one the reader
 * reaches. The files list asks `GET /api/orgs/{orgId}/files` the same way, keyset-paged like the
 * space's own; the agent index `GET /api/orgs/{orgId}/agents`, a package index
 * `GET /api/orgs/{orgId}/packages/{type}`. Each fetcher takes `acrossOrgId`: null for the current
 * space.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { fetchSchedules } = await import("../use-schedules.ts");
const { fetchFilePage } = await import("../use-files.ts");
const { fetchAgents, fetchPackageIndex } = await import("../use-packages.ts");

let get: ReturnType<typeof spyOn>;
beforeEach(() => {
  get = spyOn(client, "GET").mockResolvedValue({ data: { object: "list", data: [] } });
});
afterEach(() => get.mockRestore());

/** The `params.header` of a request naming `spc_1`. */
const SPC_1 = { "X-Org-Id": undefined, "X-Space-Id": "spc_1" };

describe("fetchSchedules", () => {
  it("asks the space it names unless it spans spaces", async () => {
    await fetchSchedules(null, undefined, "spc_1");
    expect(get.mock.calls).toEqual([["/api/schedules", { params: { header: SPC_1 } }]]);
  });

  it("asks the org route, naming no space", async () => {
    await fetchSchedules("org_1");
    expect(get.mock.calls).toEqual([
      ["/api/orgs/{orgId}/schedules", { params: { path: { orgId: "org_1" } } }],
    ]);
  });
});

describe("fetchFilePage", () => {
  const query = {
    purpose: "agent_output" as const,
    q: "rapport",
    limit: 25,
    startingAfter: "file_9",
  };
  const header = { "X-Org-Id": "org_1", "X-Space-Id": "spc_1" };

  it("asks the current space with its scope unless it spans spaces", async () => {
    await fetchFilePage(null, query, header);
    expect(get.mock.calls).toEqual([
      ["/api/files", { params: { query, header }, signal: undefined }],
    ]);
  });

  it("asks the org route with the page's query and its cursor, naming no space", async () => {
    await fetchFilePage("org_1", query, header);
    expect(get.mock.calls).toEqual([
      [
        "/api/orgs/{orgId}/files",
        { params: { path: { orgId: "org_1" }, query }, signal: undefined },
      ],
    ]);
  });
});

describe("fetchAgents", () => {
  it("asks the space it names unless it spans spaces", async () => {
    await fetchAgents(null, "spc_1");
    expect(get.mock.calls).toEqual([["/api/agents", { params: { header: SPC_1 } }]]);
  });

  it("asks the org route, naming no space", async () => {
    await fetchAgents("org_1");
    expect(get.mock.calls).toEqual([
      ["/api/orgs/{orgId}/agents", { params: { path: { orgId: "org_1" } } }],
    ]);
  });
});

describe("fetchPackageIndex", () => {
  it("asks the index of the space it names unless it spans spaces", async () => {
    await fetchPackageIndex("skill", null, "spc_1");
    expect(get.mock.calls).toEqual([["/api/packages/skills", { params: { header: SPC_1 } }]]);
  });

  it("asks the org route of each type, naming no space", async () => {
    for (const type of ["skill", "integration"] as const) {
      await fetchPackageIndex(type, "org_1");
    }
    expect(get.mock.calls).toEqual(
      ["skills", "integrations"].map((segment) => [
        `/api/orgs/{orgId}/packages/${segment}`,
        { params: { path: { orgId: "org_1" } } },
      ]),
    );
  });
});
