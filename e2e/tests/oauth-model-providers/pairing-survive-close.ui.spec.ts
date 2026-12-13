// SPDX-License-Identifier: Apache-2.0

/**
 * Browser coverage for a pairing whose modal is gone before the helper redeems
 * (apps/web: `pairing-store`, `<PendingPairingsWatcher>`, `OAuthPairingBody`,
 * `usePairingDismissConfirm`). The tests prove:
 *
 *   - closing the modal mid-flow never fires `DELETE /pairing`;
 *   - the watcher toasts the success and refreshes the credential list with no
 *     modal open, then clears the localStorage entry;
 *   - the pairing survives a full page reload;
 *   - only non-secret fields are persisted, never the bearer token.
 *
 * @tags @smoke
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import {
  SUCCESS_TOAST,
  closePairingModal,
  anthropicRow,
  deleteCredential,
  helperRedeem,
  openPairingModal,
  readStore,
} from "../../helpers/pairing.ts";
import { provideModelByMembers } from "../../helpers/models.ts";

test.describe("OAuth Model Providers — pairing survives modal close @smoke", () => {
  test("closing the modal mid-flow does not drop the connection", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const pairingDeletes: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "DELETE" && r.url().includes("/model-providers-oauth/pairing/")) {
        pairingDeletes.push(r.url());
      }
    });

    await provideModelByMembers(apiClient);
    await page.goto(addressesOf(browserCtx.org).me("models"));
    const { token } = await openPairingModal(page);

    const stored = await readStore(page);
    expect(stored).not.toBeNull();
    const persisted = JSON.parse(stored as string) as Record<string, unknown>[];
    expect(persisted).toHaveLength(1);
    expect(Object.keys(persisted[0] ?? {}).sort()).toEqual([
      "expiresAt",
      "id",
      "orgId",
      "providerId",
      "target",
    ]);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain("appp_");

    await closePairingModal(page);

    const { credentialId, email } = await helperRedeem(page, token);

    try {
      await expect(page.getByText(SUCCESS_TOAST)).toBeVisible({ timeout: 15_000 });
      // The configuration's row now names the caller's own connection: the paired account.
      await expect(
        anthropicRow(page).getByText(`Ma connexion · ${email}`, { exact: true }),
      ).toBeVisible({ timeout: 15_000 });

      await expect.poll(() => readStore(page), { timeout: 15_000 }).toBeNull();
      expect(pairingDeletes).toEqual([]);
    } finally {
      await deleteCredential(apiClient, credentialId);
    }
  });

  test("pairing survives a full page reload", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    await provideModelByMembers(apiClient);
    await page.goto(addressesOf(browserCtx.org).me("models"));
    const { token } = await openPairingModal(page);
    expect(await readStore(page)).not.toBeNull();

    // Hard reload — the modal has no address, so it does not come back;
    // only the persisted pairing remains.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Mes clés de modèles" })).toBeVisible({
      timeout: 15_000,
    });

    const { credentialId } = await helperRedeem(page, token);

    try {
      await expect(page.getByText(SUCCESS_TOAST)).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => readStore(page), { timeout: 15_000 }).toBeNull();

      // Credential really landed (independent of which tab is shown).
      const list = await apiClient.get("/model-provider-credentials");
      const body = (await list.json()) as { data: { id: string }[] };
      expect(body.data.find((r) => r.id === credentialId)).toBeDefined();
    } finally {
      await deleteCredential(apiClient, credentialId);
    }
  });
});
