// SPDX-License-Identifier: Apache-2.0

/**
 * A join asked from a list of invitations: the request it sends, and what it
 * reads again before the caller opens the organization or shows the list again.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({ location: { origin: "https://app.example.test" } });

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { toast } = await import("sonner");
const { invitationJoinMutation } = await import("../use-invitations.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");

await i18nReady;
await i18n.changeLanguage("fr");

/** One join of `inv_acme`, answered by `accept`; `steps` is what happened, in order. */
async function join(accept: () => Promise<{ data: unknown }>) {
  const post = spyOn(client, "POST").mockImplementation(accept as never);
  const queryClient = new QueryClient();
  const steps: string[] = [];
  spyOn(queryClient, "invalidateQueries").mockImplementation(async (filters) => {
    steps.push(`read ${JSON.stringify(filters?.queryKey)}`);
  });
  const observer = new MutationObserver(
    queryClient,
    invitationJoinMutation(queryClient, (orgId) => steps.push(`open ${orgId}`)),
  );
  try {
    const outcome = await observer.mutate("inv_acme").then(
      () => "joined" as const,
      (error: unknown) => error,
    );
    return { outcome, steps, requests: post.mock.calls as unknown[] };
  } finally {
    post.mockRestore();
  }
}

describe("a join asked from a list of invitations", () => {
  it("accepts the invitation, reads the organizations, opens the one joined, then reads the invitations", async () => {
    const { outcome, steps, requests } = await join(async () => ({
      data: { id: "org_acme", role: "member", created: true },
    }));

    expect(outcome).toBe("joined");
    expect(requests).toEqual([
      ["/api/me/invitations/{id}/accept", { params: { path: { id: "inv_acme" } } }],
    ]);
    expect(steps).toEqual(['read ["orgs"]', "open org_acme", 'read ["get","/api/me/invitations"]']);
  });

  it("tells an existing member that their role did not change", async () => {
    const info = spyOn(toast, "info").mockImplementation(() => "");
    try {
      await join(async () => ({ data: { id: "org_acme", role: "admin", created: false } }));
      expect(info.mock.calls).toEqual([
        ["Vous étiez déjà membre de cette organisation : votre rôle reste « Administrateur »."],
      ]);
    } finally {
      info.mockRestore();
    }
  });

  it("opens nothing on a refusal, and reads both lists again: the invitation may be gone or already accepted", async () => {
    const refusal = new ApiError("invitation_expired", "expired", 410);
    const { outcome, steps } = await join(async () => {
      throw refusal;
    });

    expect(outcome).toBe(refusal);
    expect(steps).toEqual(['read ["orgs"]', 'read ["get","/api/me/invitations"]']);
  });
});
