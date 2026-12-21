// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { render } = await import("../../test/render.tsx");
const { useDecideTools } = await import("../use-integrations.ts");

const PATH = "/api/org-integrations/{scope}/{name}/tool-policy";
const POLICY = ["get", PATH, { params: { path: {} } }];
const CATALOG = ["get", "/api/integrations/{packageId}", { params: { path: {} } }];
const path = { scope: "@acme", name: "notion" };

let sent: [string, string, unknown][] = [];
let refuse: ((url: string) => Error | undefined) | undefined;
const stubs = (["POST", "PUT"] as const).map((method) =>
  spyOn(client, method).mockImplementation((async (url: string, init: unknown) => {
    sent.push([method, url, init]);
    const error = refuse?.(url);
    if (error) throw error;
    return { data: {}, response: new Response() };
  }) as never),
);
afterAll(() => stubs.forEach((stub) => stub.mockRestore()));
beforeEach(() => {
  sent = [];
  refuse = undefined;
});

function decide(qc: QueryClient) {
  let hook!: ReturnType<typeof useDecideTools>;
  function Probe() {
    hook = useDecideTools("@acme/notion");
    return null;
  }
  render(<Probe />, { queryClient: qc });
  return hook.mutateAsync({
    approve: [{ name: "search", fingerprint: "fp" }],
    block: ["delete"],
    rule: "auto",
  });
}
function seeded() {
  const qc = new QueryClient();
  qc.setQueryData(POLICY, {});
  qc.setQueryData(CATALOG, {});
  return qc;
}
const stale = (qc: QueryClient) =>
  [POLICY, CATALOG].map((key) => qc.getQueryState(key)?.isInvalidated);

describe("useDecideTools", () => {
  it("sends the organization's blocks, approvals and rule, then reads the tools again", async () => {
    const qc = seeded();
    expect(await decide(qc)).toEqual({ refused: [] });
    expect(sent).toEqual([
      ["POST", `${PATH}/blocks`, { params: { path }, body: { tools: ["delete"] } }],
      [
        "POST",
        `${PATH}/approvals`,
        { params: { path }, body: { tools: [{ name: "search", fingerprint: "fp" }] } },
      ],
      ["PUT", `${PATH}/admission`, { params: { path }, body: { tool_admission: "auto" } }],
    ]);
    expect(stale(qc)).toEqual([true, true]);
  });

  it("reads the tools again when it fails midway: the blocks are applied", async () => {
    const qc = seeded();
    refuse = (url) => (url.endsWith("/approvals") ? new ApiError("x", "boom", 500) : undefined);
    await expect(decide(qc)).rejects.toThrow("boom");
    expect(stale(qc)).toEqual([true, true]);
  });
});
