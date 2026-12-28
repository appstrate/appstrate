// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { pickModel, toolStep, withLocalChatModel } from "../../helpers/chat-model.ts";
import { withAssistantIntegration } from "../../helpers/remote-integration.ts";

test("a call of an integration's tool is named for its integration while it runs", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  test.slow();
  // The remote tool answers only once released: the call stays in flight meanwhile.
  const held = Promise.withResolvers<void>();
  let entered = false;
  const { orgId, orgSlug, defaultSpaceId } = browserCtx.org;
  const modelId = "local-call-shown";
  const answer = "Appel terminé.";
  try {
    await withAssistantIntegration(
      apiClient,
      orgId,
      {
        name: `@${orgSlug}/lenteur`,
        display_name: "Lenteur",
        description: "Answers when released",
        tools: [
          {
            descriptor: { name: "hold", inputSchema: { type: "object" } },
            handler: async () => {
              entered = true;
              await held.promise;
              return { content: [{ type: "text" as const, text: "released" }] };
            },
          },
        ],
      },
      () =>
        withLocalChatModel(
          apiClient,
          {
            modelId,
            input: ["text"],
            reply: (body) => toolStep(body, "hold") ?? answer,
          },
          async () => {
            await page.goto(addressesOf(browserCtx.org).chat(defaultSpaceId));
            await pickModel(page, modelId);
            await page
              .getByRole("textbox", { name: "Message Appstrate…", exact: true })
              .fill("Appelle l'outil lent.");
            await page.getByRole("button", { name: "Envoyer", exact: true }).click();

            await expect.poll(() => entered).toBe(true);
            // In flight: the line already reads « integration · tool », not the name the model calls.
            await expect(page.getByRole("button", { name: "Lenteur · hold" })).toBeVisible();
            await expect(page.getByText(answer, { exact: true })).toHaveCount(0);

            held.resolve();
            await expect(page.getByText(answer, { exact: true })).toBeVisible();
          },
        ),
    );
  } finally {
    held.resolve();
  }
});
