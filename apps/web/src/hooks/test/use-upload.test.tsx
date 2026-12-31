// SPDX-License-Identifier: Apache-2.0

/** What a file input uploads is the page's: a launch finds its file again by its address. */

import { afterEach, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage();
const { client } = await import("../../api/client.ts");
const { queryClient } = await import("../../lib/query-client.ts");
const { uploads } = await import("../../stores/composer-drafts.ts");
const { useUploadClient } = await import("../use-upload.ts");
const { renderInSpace } = await import("../../test/space-context.ts");

afterEach(() => {
  uploads.clear();
  queryClient.clear();
});

it("holds the file an input uploaded, in the page's space", async () => {
  const post = spyOn(client, "POST").mockResolvedValue({
    data: { uri: "upload://upl_1", url: "https://sink.test/1", method: "PUT", headers: {} },
    response: new Response(),
  });
  const put = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const captured: ReturnType<typeof useUploadClient>[] = [];
  function Probe() {
    captured.push(useUploadClient());
    return null;
  }
  renderInSpace(<Probe />, { queryClient, spaceId: "spc_a", spanning: false });
  const file = new File(["x"], "contrat.pdf", { type: "application/pdf" });
  try {
    expect(await captured[0]!(file)).toBe("upload://upl_1");
    const held = uploads.fileOf("upload://upl_1");
    expect(held?.file).toBe(file);
    expect(held?.spaceId).toBe("spc_a");
  } finally {
    post.mockRestore();
    put.mockRestore();
  }
});
