// SPDX-License-Identifier: Apache-2.0

/** What a form's file fields have of the page: its uploads, and the files it knows. */

import { afterEach, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage();
const { client } = await import("../../api/client.ts");
const { queryClient } = await import("../../lib/query-client.ts");
const { uploads } = await import("../../stores/composer-drafts.ts");
const { useFileHost } = await import("../use-file-host.ts");
const { renderInSpace } = await import("../../test/space-context.ts");

const spies: { mockRestore: () => void }[] = [];
afterEach(() => {
  spies.splice(0).forEach((spy) => spy.mockRestore());
  uploads.clear();
  queryClient.clear();
});

const STORED = { uri: "appfile://file_1", name: "mars.pdf", type: "application/pdf", size: 2048 };
const file = new File(["x"], "contrat.pdf", { type: "application/pdf" });

/** A form in the space `spc_a`, and what it heard of its uploads. */
function inForm() {
  const counted: number[] = [];
  let host!: ReturnType<typeof useFileHost>;
  function Probe() {
    host = useFileHost({ stored: [STORED], onUploads: (by) => void counted.push(by) });
    return null;
  }
  renderInSpace(<Probe />, { queryClient, spaceId: "spc_a", spanning: false });
  const field = new AbortController();
  return { host, counted, field, upload: () => host.upload(file, field.signal) };
}

it("holds the file a field uploaded, in the page's space: a launch finds it again", async () => {
  spies.push(
    spyOn(client, "POST").mockResolvedValue({
      data: { uri: "upload://upl_1", url: "https://sink.test/1", method: "PUT", headers: {} },
      response: new Response(),
    }),
    spyOn(globalThis, "fetch").mockResolvedValue(new Response()),
  );
  const { host, upload, counted } = inForm();
  const under = upload();
  expect(counted).toEqual([1]);
  expect(await under).toBe("upload://upl_1");
  expect(counted).toEqual([1, -1]);
  expect(uploads.fileOf("upload://upl_1")).toMatchObject({ file, spaceId: "spc_a" });
  expect(host.fileOf("upload://upl_1")).toBe(file);
});

it("holds a launch no longer for an upload that failed, or that its field stopped", async () => {
  const post = spyOn(client, "POST").mockRejectedValue(new Error("offline"));
  spies.push(post);
  const { upload, counted, field } = inForm();
  const under = upload();
  const { signal } = post.mock.calls[0]![1] as { signal: AbortSignal };
  expect(signal.aborted).toBe(false);
  field.abort();
  expect(signal.aborted).toBe(true);
  await expect(under).rejects.toThrow("offline");
  expect(counted).toEqual([1, -1]);
});

it("knows the stored files its form names, and no other", () => {
  const { host } = inForm();
  expect(host.fileOf(STORED.uri)).toBe(STORED);
  expect(host.fileOf("appfile://file_2")).toBeUndefined();
});
