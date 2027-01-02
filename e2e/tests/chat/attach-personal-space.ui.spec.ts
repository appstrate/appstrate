// SPDX-License-Identifier: Apache-2.0

/**
 * A file dropped into the chat from « Tous les espaces », where the member acts in several team
 * spaces, is uploaded at once to their personal space (« Mon espace »): no space question, and the
 * file is listed there once the turn has materialized it. The model is a local OpenAI-compatible stub.
 */

import type { Locator, Page } from "@playwright/test";
import { pickModel, withLocalChatModel } from "../../helpers/chat-model.ts";
import { createSpace } from "../../helpers/seed.ts";
import {
  test,
  expect,
  createAuthedContext,
  seedRolePreview,
} from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";

interface SpaceDto {
  id: string;
  personal: boolean;
  access: "member" | "none";
}

/** Drops a file on the conversation. */
async function dropFile(page: Page, conversation: Locator, name: string): Promise<void> {
  const transfer = await page.evaluateHandle((fileName) => {
    const data = new DataTransfer();
    data.items.add(new File(["Bonjour"], fileName, { type: "text/plain" }));
    return data;
  }, name);
  await conversation.dispatchEvent("dragover", { dataTransfer: transfer });
  await conversation.dispatchEvent("drop", { dataTransfer: transfer });
}

test("a drop in « Tous les espaces » uploads the file to the personal space", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  test.slow();
  const a = addressesOf(browserCtx.org);
  await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  const spaces = (await (await orgOnlyClient.get("/spaces")).json()) as { data: SpaceDto[] };
  const personal = spaces.data.find((space) => space.personal && space.access === "member");
  expect(personal).toBeDefined();

  const answer = "Fichier reçu.";
  // The chat over « Tous les espaces », its address's scope.
  const context = await createAuthedContext(browser, browserCtx.auth);
  try {
    await withLocalChatModel(
      apiClient,
      { modelId: "local-chat-text", input: ["text"], reply: () => answer },
      async ({ modelId }) => {
        const page = await context.newPage();
        await page.goto(a.chat(ALL_SPACES));
        await pickModel(page, modelId);
        const message = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
        await expect(message).toBeVisible();
        // The attach button is usable at once: no space to choose.
        const attach = page.getByRole("button", { name: "Joindre des fichiers", exact: true });
        await expect(attach).toBeEnabled();
        const kept = /Les fichiers sont enregistrés dans « Mon espace »/;
        await expect(attach).toHaveAccessibleDescription(kept);
        await attach.hover();
        // The copy that describes it, then its tooltip, there while it is open.
        await expect(page.getByText(kept)).toHaveCount(2);

        const upload = page.waitForResponse(
          (res) =>
            res.request().method() === "POST" && new URL(res.url()).pathname === "/api/uploads",
        );
        await dropFile(page, page.getByTestId("composer-drop-area"), "depose.txt");
        await expect(page.getByText("depose.txt", { exact: true })).toBeVisible();
        const response = await upload;
        expect(response.ok()).toBe(true);
        expect(await response.request().headerValue("X-Space-Id")).toBe(personal!.id);

        await message.fill("Voici le fichier.");
        await page.getByRole("button", { name: "Envoyer", exact: true }).click();
        await expect(page.getByText(answer, { exact: true })).toBeVisible();
        await expect(page.getByText("depose.txt", { exact: true })).toBeVisible();

        // The turn materialized the upload: the file is listed in « Mon espace ».
        await expect
          .poll(async () => {
            const listed = await apiClient.withSpace(personal!.id).get("/files");
            const { data } = (await listed.json()) as { data: { name: string }[] };
            return data.map((file) => file.name);
          })
          .toContain("depose.txt");
      },
    );
  } finally {
    await context.close();
  }
});

test("a drop under a role preview says why nothing is attached", async ({
  browser,
  browserCtx,
}) => {
  const { orgId } = browserCtx.org;
  const a = addressesOf(browserCtx.org);
  // The chat over « Tous les espaces », its address's scope.
  const context = await createAuthedContext(browser, browserCtx.auth);
  // A previewed role holds no personal space: attaching is unavailable for good.
  await seedRolePreview(context, { orgId, orgRole: "member", space: null });
  try {
    const page = await context.newPage();
    await page.goto(a.chat(ALL_SPACES));
    await expect(
      page.getByRole("textbox", { name: "Message Appstrate…", exact: true }),
    ).toBeVisible();
    await dropFile(page, page.getByTestId("composer-drop-area"), "depose.txt");
    await expect(page.getByRole("status").filter({ hasText: /Aperçu d’un rôle/ })).toBeVisible();
  } finally {
    await context.close();
  }
});
