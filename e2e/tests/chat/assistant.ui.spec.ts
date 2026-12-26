// SPDX-License-Identifier: Apache-2.0

/**
 * The reader's own assistant, from the browser: its page, what a conversation shows of its memory
 * and of a change it proposes, and the conversation that continues a run it made alone. Its states
 * are covered by `assistant-page.test.tsx` and `proposal-card.test.tsx`.
 */

import { test, expect, seedRolePreview } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath, runRest } from "../../helpers/addresses.ts";
import { memoryRow, stubAssistant } from "../../helpers/assistant.ts";
import { pickModel, withLocalChatModel } from "../../helpers/chat-model.ts";
import {
  assistantText,
  mockTranscript,
  toolCallEntry,
  toolResultEntry,
  turnEnd,
  userEntry,
} from "../../helpers/chat-transcript.ts";
import { stubRunTree } from "../../helpers/run-tree.ts";

test("the page changes the instructions and the memory, from the chat's sidebar", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const { writes } = await stubAssistant(page, orgId, defaultSpaceId, {
    memories: [memoryRow(1, "Aime le thé."), memoryRow(2, "Travaille le lundi.")],
  });
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  await page.locator("#app-sidebar").getByRole("link", { name: "Mon assistant" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Mon assistant" })).toBeVisible();

  await page.getByRole("textbox", { name: "Instructions" }).fill("Réponds en français.");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Modifications non enregistrées")).toHaveCount(0);

  // From the keyboard: the row's menu, its first action, the text, then the focus is back.
  const tea = page.getByRole("button", { name: "Actions pour Aime le thé." });
  await tea.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Corriger" })).toBeFocused();
  await page.keyboard.press("Enter");
  const correction = page.getByRole("dialog").getByRole("textbox");
  await correction.fill("Aime le café.");
  await page.getByRole("dialog").getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("Aime le café.").first()).toBeVisible();

  await page.getByRole("button", { name: "Tout supprimer" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("2 souvenirs seront supprimés");
  await confirm.getByRole("button", { name: "Tout supprimer" }).click();
  await expect(page.getByText("Aucun souvenir")).toBeVisible();

  expect(writes).toEqual([
    'PATCH  {"instructions":"Réponds en français.","model_id":null,"generation":null}',
    'PATCH /memories/1 {"content":"Aime le café."}',
    "DELETE /memories",
  ]);
});

test("once deleted, the chat brings none back: the page does, when it is opened", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const { writes } = await stubAssistant(page, orgId, defaultSpaceId);
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  const entry = page.locator("#app-sidebar").getByRole("link", { name: "Mon assistant" });
  await entry.click();
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Supprimer" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Supprimer" }).click();
  await expect(page.getByText("Assistant supprimé")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Instructions" })).toHaveCount(0);

  const read = page.waitForResponse((response) => response.url().endsWith("/assistant"));
  await page.reload();
  expect((await read).status()).toBe(404);
  expect(writes).toEqual(["DELETE agent"]);

  await entry.click();
  await expect(page.getByRole("textbox", { name: "Instructions" })).toBeVisible();
  expect(writes).toEqual(["DELETE agent", "POST"]);
});

test("a role preview hides the assistant and says so", async ({ authedPage: page, browserCtx }) => {
  await seedRolePreview(page, {
    orgId: browserCtx.org.orgId,
    orgRole: "member",
    space: {
      spaceId: browserCtx.org.defaultSpaceId,
      role: "preset:operator",
      roleLabel: "Operator",
      spaceName: "Default",
    },
  });
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  const sidebar = page.locator("#app-sidebar");
  await expect(sidebar.getByText("masqué pendant l’aperçu d’un rôle")).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Mon assistant" })).toHaveCount(0);
});

test("a conversation offers to delete a memory just written and to apply a proposed change", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title: "Thé" });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const { writes } = await stubAssistant(page, orgId, defaultSpaceId, {
    memories: [memoryRow(1, "Aime le thé.")],
    proposal: {
      object: "assistant_proposal",
      id: "prp_1",
      status: "open",
      reason: "Vous me le demandez souvent.",
      changes: [{ kind: "instructions", before: "Sois bref.", after: "Sois bref et cordial." }],
      chat_session_id: id,
      runId: "run_1",
      outcome: null,
      createdAt: "2026-12-20T08:00:00.000Z",
      decided_at: null,
    },
  });
  await mockTranscript(page, orgId, id, [
    userEntry(1, "Retiens que j'aime le thé"),
    toolCallEntry(2, { id: "c_1", name: "note", arguments: { content: "Aime le thé." } }),
    toolResultEntry(3, "c_1", {
      content: [{ type: "text", text: "Saved." }],
      memory: { id: 1, key: null, action: "written" },
    }),
    toolCallEntry(4, { id: "c_2", name: "propose_settings", arguments: {} }),
    toolResultEntry(5, "c_2", {
      content: [{ type: "text", text: JSON.stringify({ proposal_id: "prp_1", status: "open" }) }],
    }),
    assistantText(6, "C'est noté."),
    turnEnd(7),
  ]);
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));

  await expect(page.getByText("Aime le thé.")).toBeVisible();
  await page.getByTestId("memory-delete").click();
  await expect(page.getByTestId("memory-delete")).toHaveCount(0);

  await expect(page.getByText("Sois bref et cordial.")).toBeVisible();
  await page.getByRole("button", { name: "Appliquer", exact: true }).click();
  await expect(page.getByText("Appliquée", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Refuser", exact: true })).toHaveCount(0);

  expect(writes).toEqual(["DELETE /memories/1", "POST /proposals/prp_1/accept"]);
});

test("a model is picked for one conversation, not for the others", async ({
  authedPage: page,
  apiClient,
  orgOnlyClient,
  browserCtx,
}) => {
  const { orgId } = browserCtx.org;
  const create = async (title: string) => {
    const response = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  const model = (modelId: string) => ({ modelId, input: ["text" as const], reply: () => "Oui." });
  await withLocalChatModel(apiClient, model("premier-modele"), () =>
    withLocalChatModel(apiClient, model("second-modele"), async ({ modelId, presetId }) => {
      const picked = await create("Choisi");
      const other = await create("Autre");
      const at = addressesOf(browserCtx.org);
      const chosen = page.waitForRequest(
        (request) => request.method() === "PATCH" && request.url().endsWith(`/sessions/${picked}`),
      );
      await page.goto(at.chat(ALL_SPACES, picked));
      await pickModel(page, modelId);
      expect((await chosen).postDataJSON()).toMatchObject({ model_id: presetId });

      const named = page.getByTestId("composer-panel").getByTestId("composer-panel-model");
      await page.goto(at.chat(ALL_SPACES, other));
      await page.getByTestId("composer-settings-trigger").click();
      await expect(named).toBeVisible();
      await expect(named).not.toContainText(modelId);

      await page.goto(at.chat(ALL_SPACES, picked));
      await page.getByTestId("composer-settings-trigger").click();
      await expect(named).toContainText(modelId);
    }),
  );
});

test("« Répondre » opens the conversation that continues the run", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title: "Point" });
  expect(created.status()).toBe(201);
  const session = (await created.json()) as { id: string };
  await stubRunTree(page, defaultSpaceId, { can_reply: true });
  let body: unknown;
  await page.route(`**/api/orgs/${orgId}/chat/sessions`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    body = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: session });
  });
  const at = addressesOf(browserCtx.org);
  await page.goto(at.studio(runRest("@acme/veille", "veille")));
  await page.getByRole("button", { name: "Répondre", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.chat(ALL_SPACES, session.id)));
  expect(body).toEqual({ reply_to_run_id: "veille" });
});
