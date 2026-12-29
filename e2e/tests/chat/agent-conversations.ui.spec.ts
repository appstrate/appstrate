// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation with an agent, begun on a run's page and gone on with in the chat, for real: saved
 * agents, a local model and the platform between them.
 */

import type { Page } from "@playwright/test";
import { expect, test } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath, packageRest, runRest } from "../../helpers/addresses.ts";
import type { ApiClient } from "../../helpers/api-client.ts";
import { withLocalChatModel } from "../../helpers/chat-model.ts";
import { completionFrame } from "../../helpers/completion-stream.ts";
import { menuItem } from "../../helpers/menu.ts";

/** `text` as a model writes it, a few words at a time. */
const written = (text: string) => {
  const frames = [
    ...(text.match(/[^]{1,12}/g) ?? []).map((content) => completionFrame({ content })),
    completionFrame({}, "stop"),
  ];
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(stream) {
      for (const frame of frames) {
        stream.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      stream.enqueue(encoder.encode("data: [DONE]\n\n"));
      stream.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
};

/**
 * Runs `run` with a default model that answers `Demande <x>` by `Réponse <x>`, `lines` long; at once,
 * or as it writes them when asked « lentement ».
 */
const withModel = (apiClient: ApiClient, run: () => Promise<void>, lines = 0) =>
  withLocalChatModel(
    apiClient,
    {
      modelId: "local-replies",
      input: ["text"],
      reply: ({ messages }) => {
        const asked = [...JSON.stringify(messages).matchAll(/Demande (\w+)( lentement)?/g)];
        const text = Array.from({ length: lines }, (_, i) => `Paragraphe ${i + 1}.`);
        const last = asked[asked.length - 1];
        const answer = [`Réponse ${last?.[1]}`, ...text].join("\n\n");
        return last?.[2] ? written(answer) : answer;
      },
    },
    async ({ presetId }) => {
      const set = await apiClient.put("/models/default", { modelId: presetId });
      expect(set.ok(), await set.text()).toBe(true);
      await run();
    },
  );

/** A published agent taking a message, and `properties` besides. */
async function createAgent(
  apiClient: ApiClient,
  scope: string,
  properties: Record<string, object> = {},
  required: string[] = [],
) {
  const id = `${scope}/contrats`;
  const created = await apiClient.post("/packages/agents", {
    manifest: {
      schema_version: "0.1",
      type: "agent",
      name: id,
      version: "1.0.0",
      display_name: "Contrats",
      _meta: { "dev.appstrate/interaction": { message_field: "message" } },
      input: {
        schema: {
          type: "object",
          properties: { message: { type: "string" }, ...properties },
          required,
        },
      },
    },
    content: "Answer the message.",
  });
  expect(created.ok(), await created.text()).toBe(true);
  return id;
}

/** Sends `message` to `agent`, after the run `previous` when given, and resolves once it is over. */
async function runOnce(
  apiClient: ApiClient,
  agent: string,
  input: Record<string, unknown>,
  previous?: string,
) {
  const launched = await apiClient.post(`/agents/${agent}/run`, {
    input,
    ...(previous && { previous_response_id: previous }),
  });
  expect(launched.ok(), await launched.text()).toBe(true);
  const { id } = (await launched.json()) as { id: string };
  const over = await (await apiClient.get(`/runs/${id}?wait=true`)).json();
  expect(over.status, over.error).toBe("success");
  return id;
}

/** The conversation the exchange of the run `id` is, once it holds two runs. */
async function conversationOf(apiClient: ApiClient, id: string): Promise<string> {
  const { conversation } = await (await apiClient.get(`/runs/${id}`)).json();
  return conversation.id;
}

const parts = (page: Page) => page.getByRole("main").getByRole("article");
const box = (page: Page) => page.getByRole("textbox", { name: "Message à Contrats", exact: true });
/** Sends `text`, once the box takes one: it reads the agent first, and waits for the run to end. */
async function say(page: Page, text: string) {
  await box(page).fill(text);
  await expect(page.getByRole("button", { name: "Envoyer", exact: true })).toBeEnabled();
  await page.keyboard.press("Enter");
}
const rowOf = (page: Page, name: string) =>
  page.locator('[data-sidebar="menu-item"]', { hasText: name });
/** The thread is at its end. */
const expectAtEnd = (page: Page) =>
  expect
    .poll(() =>
      page
        .getByRole("main")
        .getByRole("log")
        .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeLessThanOrEqual(1);

test("replying to a run puts its conversation in the chat, where it goes on at one address", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, { message: "Demande un" });
    await page.goto(at.studio(runRest(agent, first)));
    await say(page, "Demande deux");
    await expect(parts(page)).toHaveCount(2);
    await expect(parts(page).last()).toContainText("Réponse deux");

    // The page now leads to the conversation, which the chat lists.
    await page.getByRole("link", { name: "Ouvrir dans le chat", exact: true }).click();
    const here = at.chat(org.defaultSpaceId, await conversationOf(apiClient, first));
    await expect(page).toHaveURL(atPath(here));
    const row = rowOf(page, "Demande un");
    await expect(row).toBeVisible();
    await expect(parts(page)).toHaveCount(2);
    await expect(parts(page).last()).toContainText("Réponse deux");
    await expect(page.getByRole("main").getByRole("log")).not.toContainText("Run #");

    await say(page, "Demande trois");
    await expect(parts(page)).toHaveCount(3);
    await expect(parts(page).last()).toContainText("Réponse trois");
    await expect(parts(page).last()).toBeInViewport();
    await expect(page).toHaveURL(atPath(here));
    await expect(box(page)).toHaveValue("");
    await expect(box(page)).toBeFocused();

    // Its Trace is read beside it, at the same address.
    await parts(page)
      .last()
      .getByRole("button", { name: /^Trace/ })
      .click();
    const panel = page.getByRole("complementary", { name: "Détails du run" });
    await expect(panel.getByRole("log")).toContainText("Réponse trois");
    await expect(page).toHaveURL(atPath(here));

    // The run its person sent last is one press away.
    await page.getByRole("link", { name: "Ouvrir dans Runs", exact: true }).click();
    await expect(page).toHaveURL(/\/runs\//);
    await expect(parts(page).last()).toContainText("Réponse trois");
    await expect(parts(page).last()).toHaveAttribute("aria-current", "true");
  });
});

test("a conversation taken off the list stays with its agent, and a reply brings it back", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, { message: "Demande un" });
    await runOnce(apiClient, agent, { message: "Demande deux" }, first);
    await page.goto(at.chat(ALL_SPACES, await conversationOf(apiClient, first)));
    const row = rowOf(page, "Demande un");
    await expect(row).toBeVisible();
    await expect(parts(page)).toHaveCount(2);

    // Renamed from its row, everywhere it is named.
    await row.hover();
    await row.getByRole("button", { name: "Actions de « Demande un »" }).click();
    await menuItem(page, "Renommer").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill("Contrat Dupont");
    await dialog.getByRole("button", { name: "Enregistrer" }).click();
    const renamed = rowOf(page, "Contrat Dupont");
    await expect(renamed).toBeVisible();
    await expect(page.getByRole("link", { name: "Contrat Dupont", exact: true })).toBeVisible();

    await page.getByTestId("chat-conversation-menu").click();
    await menuItem(page, "Retirer de la liste").click();
    await expect(page).toHaveURL(atPath(at.chat(ALL_SPACES)));
    await expect(renamed).toHaveCount(0);

    // Its agent keeps it.
    await page.goto(`${at.studio(packageRest("agent", agent))}#conversations`);
    await page.getByRole("link", { name: /^Contrat Dupont/ }).click();
    await expect(parts(page)).toHaveCount(2);
    // Opening it in the chat does not put it back.
    await page.getByRole("link", { name: "Ouvrir dans le chat", exact: true }).click();
    await expect(page).toHaveURL(/\/chat\//);
    await expect(parts(page)).toHaveCount(2);
    await expect(page.getByText("Aucune conversation pour l’instant")).toBeVisible();

    await say(page, "Demande trois");
    await expect(parts(page).last()).toContainText("Réponse trois");
    await expect(renamed).toBeVisible();
  });
});

test("a file and a required setting go with one message, and the next one starts without them", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(
      apiClient,
      `@${org.orgSlug}`,
      {
        contrat: {
          type: "string",
          format: "uri",
          contentMediaType: "text/plain",
          title: "Contrat",
        },
        periode: { type: "string", title: "Période" },
      },
      ["periode"],
    );
    const first = await runOnce(apiClient, agent, { message: "Demande un", periode: "T1" });
    await runOnce(apiClient, agent, { message: "Demande deux", periode: "T2" }, first);
    await page.goto(at.chat(org.defaultSpaceId, await conversationOf(apiClient, first)));

    const form = page.getByTestId("exchange-message");
    const period = form.getByRole("textbox", { name: /^Période/ });
    const send = page.getByRole("button", { name: "Envoyer", exact: true });
    await expect(period).toHaveValue("");
    await box(page).fill("Demande trois");
    await expect(send).toBeDisabled();
    await period.fill("T3");
    await form.locator('input[type="file"]').setInputFiles({
      name: "contrat.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Contrat Dupont"),
    });
    await expect(form.getByTestId("message-file")).toContainText("contrat.txt");
    await expect(send).toBeEnabled();
    await send.click();
    await expect(parts(page)).toHaveCount(3);
    await expect(parts(page).last()).toContainText("contrat.txt");
    await expect(parts(page).last()).toContainText("Réponse trois");

    await expect(form.getByTestId("message-file")).toHaveCount(0);
    await expect(period).toHaveValue("");
    await box(page).fill("Demande quatre");
    await expect(send).toBeDisabled();
    await period.fill("T4");
    await expect(send).toBeEnabled();
    await send.click();
    await expect(parts(page).last()).toContainText("Réponse quatre");
    const { data } = await (await apiClient.get(`/runs?conversation_id=${first}`)).json();
    const inputs = (data as { id: string; input: unknown }[]).map(({ input }) => input);
    expect(inputs.slice(0, 2)).toEqual([
      { message: "Demande quatre", periode: "T4" },
      { message: "Demande trois", periode: "T3", contrat: expect.stringMatching(/^appfile:/) },
    ]);
  });
});

test("a long conversation opens at its end in the chat, and stays where its reader is", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withModel(
    apiClient,
    async () => {
      const agent = await createAgent(apiClient, `@${org.orgSlug}`);
      const first = await runOnce(apiClient, agent, { message: "Demande un" });
      let last = first;
      const ids = [first];
      for (const asked of ["deux", "trois", "quatre", "cinq"]) {
        last = await runOnce(apiClient, agent, { message: `Demande ${asked}` }, last);
        ids.push(last);
      }
      // Off its list, so that the page alone says what it is.
      const id = await conversationOf(apiClient, first);
      await apiClient.patch(`/conversations/${id}`, { listed: false });
      const chatReads: string[] = [];
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.includes(`/chat/sessions/${id}`)) chatReads.push(pathname);
      });
      await page.goto(at.chat(org.defaultSpaceId, id));
      await expect(parts(page)).toHaveCount(5);
      await expect(parts(page).last().getByText("Paragraphe 30.")).toBeInViewport();
      await expectAtEnd(page);
      // One read says its kind; nothing of the assistant's is asked for it.
      expect(chatReads.filter((path) => !path.endsWith(id))).toEqual([]);

      // Read from above, the next message leaves the reader where they are until they send it.
      const log = page.getByRole("main").getByRole("log");
      await log.evaluate((el) => el.scrollTo({ top: 200 }));
      const stood = await log.evaluate((el) => el.scrollTop);
      await runOnce(apiClient, agent, { message: "Demande six" }, last);
      await expect(rowOf(page, "Demande un")).toBeVisible();
      expect(await log.evaluate((el) => el.scrollTop)).toBe(stood);

      // On the runs' page, the same exchange opens on the run of the address.
      await page.goto(at.studio(runRest(agent, ids[2]!)));
      await expect(parts(page).nth(2)).toHaveAttribute("aria-current", "true");
      await expect(parts(page).nth(2)).toContainText("Réponse trois");
      await expect(parts(page).nth(2)).toBeInViewport();
    },
    30,
  );
});

test("a thread followed to its end is still there once each answer is written", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  await withModel(
    apiClient,
    async () => {
      const agent = await createAgent(apiClient, `@${org.orgSlug}`);
      const first = await runOnce(apiClient, agent, { message: "Demande un" });
      let last = first;
      for (const asked of ["deux", "trois", "quatre", "cinq", "six"]) {
        last = await runOnce(apiClient, agent, { message: `Demande ${asked}` }, last);
      }
      const id = await conversationOf(apiClient, first);
      await page.setViewportSize({ width: 1211, height: 908 });
      await page.goto(addressesOf(org).chat(ALL_SPACES, id));
      await expect(parts(page).last().getByText("Paragraphe 4.")).toBeVisible();
      await expectAtEnd(page);
      for (const asked of ["sept", "huit", "neuf"]) {
        await say(page, `Demande ${asked} lentement`);
        await expect(parts(page).last()).toContainText(`Réponse ${asked}`);
        // The answer's copy comes with the end of its run.
        await expect(parts(page).last().getByRole("button", { name: "Copier" })).toBeAttached();
        await expect(parts(page).last()).toContainText("Paragraphe 4.");
        await expectAtEnd(page);
      }
    },
    4,
  );
});

test("the header names a long conversation at every width, on its run's page and in the chat", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const at = addressesOf(org);
  const title = "Renégociation du bail commercial des entrepôts de Lyon et de Villeurbanne";
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, { message: "Demande un" });
    const last = await runOnce(apiClient, agent, { message: "Demande deux" }, first);
    const id = await conversationOf(apiClient, first);
    const named = await apiClient.patch(`/conversations/${id}`, { title });
    expect(named.ok(), await named.text()).toBe(true);
    const trail = page.getByRole("navigation", { name: "Fil d'Ariane" });
    for (const address of [at.studio(runRest(agent, last), ALL_SPACES), at.chat(ALL_SPACES, id)]) {
      await page.goto(address);
      const name = trail.getByText(title, { exact: true });
      for (const width of [340, 640, 896, 1024, 1211, 1440]) {
        await page.setViewportSize({ width, height: 908 });
        // Some ten letters.
        await expect
          .poll(async () => (await name.boundingBox())?.width ?? 0, { message: `${width} px` })
          .toBeGreaterThan(80);
      }
    }
  });
});
