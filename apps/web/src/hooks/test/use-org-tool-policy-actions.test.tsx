// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { render } = await import("../../test/render.tsx");
const { useOrgToolPolicyActions } = await import("../use-integrations.ts");

const PATH = "/api/org-integrations/{scope}/{name}/tool-policy";
const POLICY = ["get", PATH, { params: { path: {} } }];
const path = { scope: "@acme", name: "notion" };
const APPROVED = [
  "POST",
  `${PATH}/approvals`,
  { params: { path }, body: { tools: [{ name: "search", fingerprint: "fp" }] } },
];
const UNBLOCKED = [
  "DELETE",
  `${PATH}/blocks/{toolName}`,
  { params: { path: { ...path, toolName: "search" } } },
];

let sent: unknown[] = [];
let refuse: string | undefined;
const stubs = (["POST", "DELETE"] as const).map((method) =>
  spyOn(client, method).mockImplementation((async (url: string, init: unknown) => {
    sent.push([method, url, init]);
    if (method === refuse) throw new ApiError("x", "boom", 500);
    return { response: new Response() };
  }) as never),
);
afterAll(() => stubs.forEach((stub) => stub.mockRestore()));
beforeEach(() => {
  sent = [];
  refuse = undefined;
});

/** Approves `search`; how its one write ended, and whether the policy is read again. */
async function approve(liftBlock: boolean) {
  const qc = new QueryClient();
  qc.setQueryData(POLICY, {});
  let writes!: ReturnType<typeof useOrgToolPolicyActions>;
  function Probe() {
    writes = useOrgToolPolicyActions("@acme/notion");
    return null;
  }
  render(<Probe />, { queryClient: qc });
  writes.approve({ name: "search", fingerprint: "fp", liftBlock });
  const mutations = qc.getMutationCache().getAll();
  expect(mutations).toHaveLength(1);
  while (mutations[0]!.state.status === "pending") await Bun.sleep(1);
  return [mutations[0]!.state.status, qc.getQueryState(POLICY)?.isInvalidated];
}

describe("useOrgToolPolicyActions, approving", () => {
  it("only approves a tool that waits", async () => {
    expect(await approve(false)).toEqual(["success", true]);
    expect(sent).toEqual([APPROVED]);
  });

  it("approves a blocked tool, then lifts its block, in one write", async () => {
    expect(await approve(true)).toEqual(["success", true]);
    expect(sent).toEqual([APPROVED, UNBLOCKED]);
  });

  it("leaves the block when the approval is refused", async () => {
    refuse = "POST";
    expect((await approve(true))[0]).toBe("error");
    expect(sent).toEqual([APPROVED]);
  });

  it("reads the tools again when only the block could not be lifted: the approval is applied", async () => {
    refuse = "DELETE";
    expect(await approve(true)).toEqual(["error", true]);
    expect(sent).toEqual([APPROVED, UNBLOCKED]);
  });
});
