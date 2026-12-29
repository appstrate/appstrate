// SPDX-License-Identifier: Apache-2.0

/**
 * The reader's own assistant, from the browser: its page, what a conversation shows of its memory
 * and of a change it proposes, an integration it proposed and then uses, one it requires and lacks
 * the account of, and the conversation that continues a run it made alone. Its states are covered by
 * `assistant-page.test.tsx` and `proposal-card.test.tsx`.
 */

import type { Page } from "@playwright/test";
import { test, expect, seedRolePreview } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath, runRest } from "../../helpers/addresses.ts";
import { memoryRow, stubAssistant } from "../../helpers/assistant.ts";
import { questionEntry, stubConversation } from "../../helpers/chat-path.ts";
import { offeredTool, pickModel, toolStep, withLocalChatModel } from "../../helpers/chat-model.ts";
import {
  assistantText,
  mockTranscript,
  readTranscript,
  toolCallEntry,
  toolResultEntry,
  turnEnd,
  userEntry,
  type TranscriptEntry,
} from "../../helpers/chat-transcript.ts";
import {
  listIntegration,
  openAssistant,
  withRemoteIntegration,
} from "../../helpers/remote-integration.ts";
import { stubRunTree } from "../../helpers/run-tree.ts";
import { createIntegration } from "../../helpers/seed.ts";

const NOTED = "C'est noté.";
const assistantPage = (org: Parameters<typeof addressesOf>[0]) =>
  addressesOf(org).chat(ALL_SPACES).replace(/chat$/, "assistant");

/** Follows the last row of the composer's settings panel. */
async function openFromChat(page: Page) {
  await page.getByTestId("composer-settings-trigger").click();
  await page.getByRole("link", { name: "Réglages de l’assistant" }).click();
}

test("the page changes the instructions and the memory, from the chat's settings menu", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const { writes } = await stubAssistant(page, orgId, defaultSpaceId, {
    memories: [memoryRow(1, "Aime le thé."), memoryRow(2, "Travaille le lundi.")],
  });
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  await openFromChat(page);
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
    'PATCH  {"instructions":"Réponds en français."}',
    'PATCH /memories/1 {"content":"Aime le café."}',
    "DELETE /memories",
  ]);
});

test("a memory deleted meanwhile leaves its correction on screen, and says so", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const { writes, forgetElsewhere } = await stubAssistant(page, orgId, defaultSpaceId, {
    memories: [memoryRow(1, "Aime le thé.")],
  });
  await page.goto(assistantPage(browserCtx.org));
  await page.getByRole("button", { name: "Actions pour Aime le thé." }).click();
  await page.getByRole("menuitem", { name: "Corriger" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("Aime le café.");
  forgetElsewhere(1);
  const save = dialog.getByRole("button", { name: "Enregistrer" });
  await save.click();
  await expect(dialog.getByText("Ce souvenir a été supprimé entre-temps.")).toHaveCount(1);
  await expect(dialog.getByRole("textbox")).toHaveValue("Aime le café.");
  await expect(save).toBeDisabled();
  await expect(page.getByText("Aucun souvenir")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toHaveLength(1);
});

test("the skills say why there are none to pick", async ({ authedPage: page, browserCtx }) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  await stubAssistant(page, orgId, defaultSpaceId);
  let fails = true;
  await page.route(`**/api/orgs/${orgId}/packages/skills`, (route) =>
    fails
      ? route.fulfill({
          status: 500,
          contentType: "application/problem+json",
          json: { type: "about:blank", title: "Error", status: 500, code: "internal_error" },
        })
      : route.fulfill({ json: { object: "list", data: [], hasMore: false } }),
  );
  await page.goto(assistantPage(browserCtx.org));
  const add = page.getByRole("button", { name: "Ajouter", exact: true });
  await add.click();
  const dialog = page.getByRole("dialog");
  const none = dialog.getByText("Aucune compétence ne correspond à ces critères.");
  const failed = dialog.getByText("Une erreur interne est survenue.");
  await expect(failed).toHaveCount(1);
  await expect(none).toHaveCount(0);

  fails = false;
  await page.reload();
  await add.click();
  await expect(none).toHaveCount(1);
  await expect(failed).toHaveCount(0);
});

test("the page waits in the shape it then takes", async ({ authedPage: page, browserCtx }) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  await stubAssistant(page, orgId, defaultSpaceId, {
    memories: [memoryRow(1, "Aime le thé."), memoryRow(2, "Travaille le lundi.")],
  });
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**/api/orgs/${orgId}/assistant`, async (route) => {
    await answered;
    return route.fallback();
  });
  await page.goto(assistantPage(browserCtx.org));
  const title = page.getByRole("heading", { level: 1, name: "Mon assistant" });
  await expect(title).toBeVisible();
  const height = () =>
    title.evaluate((element) => element.closest(".max-w-page")!.getBoundingClientRect().height);
  await expect.poll(height).toBeGreaterThan(400);
  const waiting = await height();
  answer();
  await expect(page.getByText("Travaille le lundi.").first()).toBeVisible();
  await expect(page.getByText("Aucune intégration")).toBeVisible();
  await expect(page.getByText("Aucune planification")).toBeVisible();
  // A row more or less, a hint over one more line.
  await expect.poll(async () => Math.abs((await height()) - waiting)).toBeLessThan(200);
});

test("once deleted, the chat brings none back: the page does, when it is opened", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const { writes } = await stubAssistant(page, orgId, defaultSpaceId);
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  await openFromChat(page);
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Supprimer" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Supprimer" }).click();
  await expect(page.getByText("Assistant supprimé")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Instructions" })).toHaveCount(0);

  const read = page.waitForResponse((response) => response.url().endsWith("/assistant"));
  await page.reload();
  expect((await read).status()).toBe(404);
  expect(writes).toEqual(["DELETE agent"]);

  await openFromChat(page);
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
  await page.goto(assistantPage(browserCtx.org));
  await expect(page.getByText("masqué pendant l’aperçu d’un rôle")).toBeVisible();
  await expect(
    page.locator("#app-sidebar").getByRole("link", { name: "Mon assistant" }),
  ).toHaveCount(0);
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
      required_permissions: [],
      chat_session_id: id,
      runId: "run_1",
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
    assistantText(6, NOTED),
    turnEnd(7),
  ]);
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));

  await expect(page.getByText("Aime le thé.")).toBeVisible();
  await page.getByTestId("memory-delete").click();
  await expect(page.getByTestId("memory-delete")).toHaveCount(0);

  await expect(page.getByText("Sois bref et cordial.")).toBeVisible();
  const card = page.getByTestId("proposal-card");
  const gap = async () => {
    const [above, below] = [await card.boundingBox(), await page.getByText(NOTED).boundingBox()];
    return below!.y - above!.y - above!.height;
  };
  expect(await gap()).toBe(24);
  const { height } = (await card.boundingBox())!;
  const [apply, refuse] = ["Appliquer", "Refuser"].map((name) =>
    card.getByRole("button", { name, exact: true }),
  );
  await apply!.click();
  await expect(page.getByText("Appliquée", { exact: true })).toBeVisible();
  // Answered, it is the same card: its buttons stay, out of use, and nothing under it moves.
  await expect(apply!).toBeDisabled();
  await expect(refuse!).toBeDisabled();
  expect((await card.boundingBox())!.height).toBe(height);
  await expect(card.getByRole("status")).toBeFocused();

  expect(writes).toEqual(["DELETE /memories/1", "POST /proposals/prp_1/accept"]);
});

test("accepting the card of an integration opens a message that calls its tool, and puts it on My assistant", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  test.slow();
  const { orgId, orgSlug } = browserCtx.org;
  const integration = `@${orgSlug}/agenda`;
  const ASK = "Qu'ai-je demain ?";
  // What the platform tells the model in the message it opens.
  const ANSWERED = "The user answered a change of your settings";
  const PROPOSED = "Je regarderai dès que vous aurez accepté.";
  const ANSWER = "Un rendez-vous à 9 h.";
  let calls = 0;
  const reply: Parameters<typeof withLocalChatModel>[1]["reply"] = (body) => {
    const messages = JSON.stringify(body.messages);
    if (messages.includes(ANSWERED)) {
      const step = toolStep(body, "list_events");
      return step ?? (messages.includes("Dentiste") ? ANSWER : "Missing tool result");
    }
    if (offeredTool(body, "list_events")) return "Tool offered before the card";
    const proposal = {
      changes: [
        {
          kind: "integration",
          action: "set",
          id: integration,
          tools: ["list_events"],
          // The server has not been listed yet: nothing says that the tool only reads.
          access: "write",
        },
      ],
      reason: "Pour lire votre agenda.",
    };
    return toolStep(body, "propose_settings", proposal) ?? PROPOSED;
  };
  const agenda = {
    name: integration,
    display_name: "Agenda",
    description: "Lists the day's events",
    tools: [
      {
        descriptor: { name: "list_events", inputSchema: { type: "object" as const } },
        handler: async () => {
          calls++;
          return { content: [{ type: "text" as const, text: "9:00 Dentiste" }] };
        },
      },
    ],
  };
  await withRemoteIntegration(apiClient, orgId, agenda, () =>
    withLocalChatModel(
      apiClient,
      { modelId: "local-agenda", input: ["text"], reply },
      async ({ modelId }) => {
        await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
        await pickModel(page, modelId);
        await page.getByRole("textbox", { name: "Message Appstrate…", exact: true }).fill(ASK);
        await page.getByRole("button", { name: "Envoyer", exact: true }).click();
        const card = page.getByTestId("proposal-card");
        await expect(card.getByText("Ajouter l’intégration « Agenda »")).toBeVisible();
        await expect(page.getByText(PROPOSED, { exact: true })).toBeVisible();
        await card.getByRole("button", { name: "Appliquer", exact: true }).click();
        await expect(card.getByText("Appliquée", { exact: true })).toBeVisible();
        // Nobody writes anything more: the page follows the message the platform opens.
        await expect(page.getByText(ANSWER, { exact: true })).toBeVisible();
        expect(calls).toBe(1);

        const sessionId = new URL(page.url()).pathname.split("/").at(-1)!;
        const entries = () => readTranscript(apiClient, orgId, sessionId);
        const endsOf = (read: TranscriptEntry[]) => read.filter(({ type }) => type === "turn_end");
        await expect.poll(async () => endsOf(await entries()).length).toBe(2);

        await page.goto(assistantPage(browserCtx.org));
        await expect(page.getByRole("link", { name: "Agenda" })).toBeVisible();

        const read = await entries();
        expect(new Set(read.map((entry) => entry.turn_id)).size).toBe(2);
        expect(read.filter(({ role }) => role === "user")).toHaveLength(1);
        const [asked, opened] = endsOf(read).map((end) => end.turn_id);
        expect(read.filter(({ type }) => type === "reprompt")).toMatchObject([
          { turn_id: opened, data: { reason: "proposal_answered" } },
        ]);
        expect(read.find(({ role }) => role === "user")!.turn_id).toBe(asked);
        const called = read
          .filter(({ turn_id }) => turn_id === opened)
          .flatMap(({ parts = [] }) => parts.filter(({ type }) => type === "tool_call"));
        expect(called).toMatchObject([{ name: expect.stringMatching(/__list_events$/) }]);
      },
    ),
  );
});

test("a send is refused for want of the account of a required integration, with the page that fixes it", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const { orgId, orgSlug } = browserCtx.org;
  const assistant = await openAssistant(apiClient, orgId);
  await createIntegration(assistant.client, `@${orgSlug}`, "factures", { serverless: true });
  await listIntegration(assistant, `@${orgSlug}/factures`, { required: true });

  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  await page.getByRole("textbox", { name: "Message Appstrate…", exact: true }).fill("Bonjour");
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith(`/orgs/${orgId}/chat`),
  );
  await page.getByRole("button", { name: "Envoyer", exact: true }).click();
  expect((await answered).status()).toBe(409);
  const alert = page.getByRole("alert");
  await expect(alert).toContainText(
    "Votre assistant exige l’intégration Test Integration factures,",
  );
  // Its account is a key to type: the assistant's page is where it is given.
  await expect(alert.getByRole("link", { name: "Réglages de l’assistant" })).toHaveAttribute(
    "href",
    assistantPage(browserCtx.org),
  );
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

test("« Répondre » opens the conversation that continues the run, its question to answer on the card", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  // Of a run that is no message, no `turn_end` closes what it did.
  const format = { question: "Quel format ?", choices: [{ label: "PDF" }, { label: "Word" }] };
  const chat = await stubConversation(page, orgOnlyClient, orgId, [
    [userEntry(1, "Fais la veille"), questionEntry(2, [format])],
  ]);
  const read = await orgOnlyClient.get(`/orgs/${orgId}/chat/sessions/${chat.id}`);
  const session = (await read.json()) as { id: string };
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

  const card = page.getByTestId("question-card");
  await expect(card).toHaveAttribute("data-phase", "open");
  await card.getByText("PDF", { exact: true }).click();
  await expect(card).toHaveAttribute("data-phase", "answered");
  await expect(page.getByText(NOTED)).toBeVisible();
  expect(chat.sends).toMatchObject([
    { answer: { runId: "trn_1", answers: [{ choices: ["PDF"] }] } },
  ]);
});
