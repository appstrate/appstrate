// SPDX-License-Identifier: Apache-2.0

/** What the page holds of the messages being written, and what ends it all. */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage();

const { client } = await import("../../api/client.ts");
const { cacheOrgStore, settleCacheOrg } = await import("../../lib/cache-org.ts");
const { clearSession } = await import("../../lib/clear-session.ts");
const { queryClient } = await import("../../lib/query-client.ts");
const { drafts, uploads } = await import("../composer-drafts.ts");

const file = new File(["x"], "contrat.pdf", { type: "application/pdf" });
const KEY = "exchange:run_1";
const enter = (orgId: string) => settleCacheOrg(new QueryClient(), orgId);

/** Writes a message with a file, which it uploads as `upload://upl_1`. */
async function write() {
  const post = spyOn(client, "POST").mockResolvedValue({
    data: { uri: "upload://upl_1", url: "https://sink.test/1", method: "PUT", headers: {} },
    response: new Response(),
  });
  const put = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  try {
    drafts.write(KEY, "bonjour", null);
    drafts.addTo(KEY, "spc_a", [drafts.add(KEY, file, { after: null })]);
    await Bun.sleep(1);
  } finally {
    post.mockRestore();
    put.mockRestore();
  }
}
/** What is left of it: its text, where its file stands, and the file its address names. */
const left = () => {
  const { text, files } = drafts.get(KEY);
  return [text, files.map((held) => held.in), uploads.fileOf("upload://upl_1")?.file];
};
const WRITTEN = ["bonjour", [{ spc_a: { uri: "upload://upl_1" } }], file];
const NOTHING = ["", [], undefined];

beforeEach(() => {
  cacheOrgStore.setState({ orgId: "org_before" });
  cacheOrgStore.setState({ orgId: null });
});

describe("the messages the page is writing", () => {
  it("end with the organization, the files they uploaded too", async () => {
    enter("org_a");
    await write();
    enter("org_a");
    expect(left()).toEqual(WRITTEN);
    enter("org_b");
    expect(left()).toEqual(NOTHING);
  });

  it("end with the session", async () => {
    enter("org_a");
    await write();
    clearSession();
    expect(left()).toEqual(NOTHING);
  });

  it("stay when the page finds the organization they were begun in", async () => {
    await write();
    enter("org_a");
    expect(left()).toEqual(WRITTEN);
  });

  it("have the storage gauge read again as a file lands", async () => {
    const gauge = ["get", "/api/orgs/{orgId}", {}];
    queryClient.setQueryData(gauge, {});
    await write();
    expect(queryClient.getQueryState(gauge)?.isInvalidated).toBe(true);
    queryClient.clear();
  });
});
