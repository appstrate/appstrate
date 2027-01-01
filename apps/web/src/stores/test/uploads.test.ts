// SPDX-License-Identifier: Apache-2.0

/** The files the page uploads, where no message is being written. */

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage();

const { client } = await import("../../api/client.ts");
const { cacheOrgStore, settleCacheOrg } = await import("../../lib/cache-org.ts");
const { queryClient } = await import("../../lib/query-client.ts");
const { uploads } = await import("../uploads.ts");

const spies = [
  spyOn(client, "POST").mockResolvedValue({
    data: { uri: "upload://upl_1", url: "https://sink.test/1", method: "PUT", headers: {} },
    response: new Response(),
  }),
  spyOn(globalThis, "fetch").mockResolvedValue(new Response()),
];
afterAll(() => {
  spies.forEach((spy) => spy.mockRestore());
  cacheOrgStore.setState({ orgId: null });
  uploads.clear();
  queryClient.clear();
});

const file = new File(["x"], "contrat.pdf", { type: "application/pdf" });
const enter = (orgId: string) => settleCacheOrg(new QueryClient(), orgId);

describe("the files the page uploaded", () => {
  it("are forgotten with the organization", async () => {
    enter("org_a");
    const uri = await uploads.stage(file, "spc_a");
    enter("org_a");
    expect(uploads.fileOf(uri)?.file).toBe(file);
    enter("org_b");
    expect(uploads.fileOf(uri)).toBeUndefined();
  });

  it("have the storage gauge read again as one lands", async () => {
    const gauge = ["get", "/api/orgs/{orgId}", {}];
    queryClient.setQueryData(gauge, {});
    await uploads.stage(file, "spc_a");
    expect(queryClient.getQueryState(gauge)?.isInvalidated).toBe(true);
  });
});
