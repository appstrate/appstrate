// SPDX-License-Identifier: Apache-2.0

/**
 * A decline asked from a list of invitations: the request it sends, and the list it reads again
 * whatever the answer, the refusal left to the mutation cache to toast.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({ location: { origin: "https://app.example.test" } });

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { invitationDeclineMutation } = await import("../use-invitations.ts");

/** One decline of `tok_acme`, answered by `decline`; `steps` is what was read again, in order. */
async function decline(answer: () => Promise<{ data: unknown }>) {
  const post = spyOn(client, "POST").mockImplementation(answer as never);
  const queryClient = new QueryClient();
  const steps: string[] = [];
  spyOn(queryClient, "invalidateQueries").mockImplementation(async (filters) => {
    steps.push(`read ${JSON.stringify(filters?.queryKey)}`);
  });
  const observer = new MutationObserver(queryClient, invitationDeclineMutation(queryClient));
  try {
    const outcome = await observer.mutate("tok_acme").then(
      () => "declined" as const,
      (error: unknown) => error,
    );
    return { outcome, steps, requests: post.mock.calls as unknown[] };
  } finally {
    post.mockRestore();
  }
}

describe("a decline asked from a list of invitations", () => {
  it("declines the invitation by its token, then reads the invitations again", async () => {
    const { outcome, steps, requests } = await decline(async () => ({ data: undefined }));

    expect(outcome).toBe("declined");
    expect(requests).toEqual([
      ["/api/me/invitations/{token}/decline", { params: { path: { token: "tok_acme" } } }],
    ]);
    expect(steps).toEqual(['read ["get","/api/me/invitations"]']);
  });

  it("hands a refusal on and reads the invitations again: it was answered elsewhere", async () => {
    const refusal = new ApiError("invitation_accepted", "accepted", 410);
    const { outcome, steps } = await decline(async () => {
      throw refusal;
    });

    expect(outcome).toBe(refusal);
    expect(steps).toEqual(['read ["get","/api/me/invitations"]']);
  });
});
