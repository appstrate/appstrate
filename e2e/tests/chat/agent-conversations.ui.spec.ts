// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation with an agent, begun on a run's page and gone on with in the chat, for real: saved
 * agents, a local model and the platform between them.
 */

import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath, packageRest, runRest } from "../../helpers/addresses.ts";
import type { ApiClient } from "../../helpers/api-client.ts";
import { withLocalChatModel } from "../../helpers/chat-model.ts";
import { completionFrame } from "../../helpers/completion-stream.ts";
import { menuItem } from "../../helpers/menu.ts";
import { createApiKey } from "../../helpers/seed.ts";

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
const threadOf = (page: Page) => page.getByRole("main").getByRole("log");
/** The thread is at its end. */
const expectAtEnd = (page: Page) =>
  expect
    .poll(() => threadOf(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThanOrEqual(1);

/** The first line that starts in view: whose it is, its words, and how far down the thread it stands. */
const lineRead = (page: Page) =>
  threadOf(page).evaluate((el) => {
    const { top } = el.getBoundingClientRect();
    const lines = [...el.querySelectorAll("p")].map((line) => ({
      part: line.closest("article")!.id,
      words: line.textContent!,
      at: line.getBoundingClientRect().top - top,
    }));
    return lines.find(({ at }) => at >= 0)!;
  });
/** `line` is where it was under the reader's eyes. */
async function expectUnmoved(
  page: Page,
  { part, words, at }: Awaited<ReturnType<typeof lineRead>>,
) {
  const line = page.locator(`[id="${part}"]`).getByText(words, { exact: true });
  const top = async (of: Locator) => (await of.boundingBox())!.y;
  expect(Math.abs((await top(line)) - (await top(threadOf(page))) - at)).toBeLessThanOrEqual(1);
}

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
    // A line of it opens, and is marked on the way back.
    await panel.getByText("Réponse trois", { exact: true }).click();
    await panel.getByRole("button", { name: "Retour : Trace" }).click();
    await expect(panel.locator('[data-item-id][aria-current="true"]')).toContainText(
      "Réponse trois",
    );
    await expect(page).toHaveURL(atPath(here));

    // The run its person sent last is one press away.
    await page.getByRole("link", { name: "Ouvrir dans Runs", exact: true }).click();
    await expect(page).toHaveURL(/\/runs\//);
    await expect(parts(page).last()).toContainText("Réponse trois");
    await expect(parts(page).last()).toHaveAttribute("aria-current", "true");
  });
});

test("a run relaunched as it was from its form is named by the reply that follows", async ({
  authedPage: page,
  apiClient,
  request,
  browserCtx: { org },
}) => {
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const { key } = await createApiKey(apiClient);
    const launched = await request.post(`/api/agents/${agent}/run`, {
      headers: { Authorization: `Bearer ${key}` },
      data: { input: { message: "Demande automatique" } },
    });
    expect(launched.ok(), await launched.text()).toBe(true);
    const { id } = (await launched.json()) as { id: string };
    await apiClient.get(`/runs/${id}?wait=true`);

    await page.goto(addressesOf(org).studio(runRest(agent, id)));
    await page.getByRole("button", { name: "Relancer", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Lancer", exact: true }).click();
    await expect(page).not.toHaveURL(new RegExp(id));
    await expect(parts(page).last()).toContainText("Réponse automatique");
    await say(page, "Demande mienne");
    await expect(parts(page)).toHaveCount(2);
    await expect(parts(page).last()).toContainText("Réponse mienne");
    await page.getByRole("link", { name: "Ouvrir dans le chat", exact: true }).click();
    await expect(rowOf(page, "Demande mienne")).toBeVisible();
    await expect(rowOf(page, "Demande automatique")).toHaveCount(0);
  });
});

test("the second message of a run opened alone moves nothing of what is above it", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, { message: "Demande un" });
    await page.goto(addressesOf(org).studio(runRest(agent, first)));
    const opening = parts(page).first();
    await expect(box(page)).toBeVisible();
    await expect(opening.getByText("Réponse un", { exact: true })).toBeVisible();
    /** Where the first message, its answer and its run's number stand, at one instant: the last becomes a link. */
    const places = () =>
      opening.evaluate((part) =>
        [/^Demande un$/, /^Réponse un$/, /^Run #\d+$/].map((text) => {
          const leaves = [...part.querySelectorAll("*")].filter((el) => !el.childElementCount);
          return leaves.find((el) => text.test(el.textContent!))!.getBoundingClientRect().y;
        }),
      );
    const stood = await places();
    await say(page, "Demande deux");
    await expect(parts(page)).toHaveCount(2);
    expect(await places()).toEqual(stood);
    await expect(parts(page).last()).toContainText("Réponse deux");
    await expect(parts(page).last()).toHaveAttribute("aria-current", "true");
    expect(await places()).toEqual(stood);
  });
});

test("the number of a run stays in place as the run ends, under that of the run above", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  await withModel(
    apiClient,
    async () => {
      const agent = await createAgent(apiClient, `@${org.orgSlug}`);
      const first = await runOnce(apiClient, agent, { message: "Demande un" });
      await page.goto(addressesOf(org).studio(runRest(agent, first)));
      await say(page, "Demande deux lentement");
      const [above, sent] = [parts(page).first(), parts(page).last()];
      await expect(parts(page)).toHaveCount(2);
      const left = async (of: Locator) =>
        (await of.getByText(/^Run #\d+$/, { exact: true }).boundingBox())!.x;
      await expect(sent.getByText("en cours", { exact: true })).toBeAttached();
      const stood = await left(sent);
      expect(Math.abs(stood - (await left(above)))).toBeLessThanOrEqual(1);
      await expect(sent.getByText("succès", { exact: true })).toBeAttached();
      expect(await left(sent)).toBe(stood);
    },
    10,
  );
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

test("the open conversation taken off the list from its row leaves its place to a new one", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, { message: "Demande un" });
    await runOnce(apiClient, agent, { message: "Demande deux" }, first);
    await page.goto(at.chat(ALL_SPACES, await conversationOf(apiClient, first)));
    await expect(parts(page)).toHaveCount(2);
    const row = rowOf(page, "Demande un");
    await row.hover();
    await row.getByRole("button", { name: "Actions de « Demande un »" }).click();
    await menuItem(page, "Retirer de la liste").click();
    await expect(row).toHaveCount(0);
    await expect(page).toHaveURL(atPath(at.chat(ALL_SPACES)));
  });
});

test("a name being typed from the header stays when the thread comes", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, { message: "Demande un" });
    const last = await runOnce(apiClient, agent, { message: "Demande deux" }, first);
    const read = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname === `/api/runs/${last}`,
      async (route) => {
        await read.promise;
        await route.continue();
      },
    );
    await page.goto(at.chat(ALL_SPACES, await conversationOf(apiClient, first)));
    await page.getByTestId("chat-conversation-menu").click();
    await menuItem(page, "Renommer").click();
    const name = page.getByRole("dialog").getByRole("textbox");
    await name.fill("Contrat Dupont");
    read.resolve();
    // The page behind an open dialog is out of the accessibility tree.
    await expect(page.getByRole("article", { includeHidden: true })).toHaveCount(2);
    await expect(name).toHaveValue("Contrat Dupont");
  });
});

test("one opened in the chat is read in Runs too, and stays there once its agent is deleted", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, { message: "Demande un" });
    await runOnce(apiClient, agent, { message: "Demande deux" }, first);
    const row = rowOf(page, "Demande un");
    const dot = row.getByLabel("Réponse non lue");
    const badge = rowOf(page, "Runs").getByLabel("1 run non lu");
    await page.goto(at.studio("agents", ALL_SPACES));
    await expect(badge).toBeVisible();
    await page.goto(at.chat(ALL_SPACES));
    await expect(dot).toBeVisible();
    await row.getByText("Demande un").click();
    await expect(parts(page)).toHaveCount(2);
    await expect(box(page)).toBeVisible();
    await expect(dot).toHaveCount(0);
    await page.goto(at.studio("agents", ALL_SPACES));
    await expect(page.getByRole("link", { name: "Runs", exact: true })).toBeVisible();
    await expect(badge).toHaveCount(0);

    const deleted = await apiClient.delete(`/packages/agents/${agent}`);
    expect(deleted.ok(), await deleted.text()).toBe(true);
    await page.goto(at.chat(ALL_SPACES));
    await row.getByText("Demande un").click();
    await expect(parts(page).last()).toContainText("Réponse deux");
    // The run is read, which says whether it takes a message.
    await expect(parts(page).last().getByRole("button", { name: "Copier" })).toHaveCount(2);
    await expect(page.getByRole("main").getByRole("textbox")).toHaveCount(0);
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
      await expect(
        parts(page).last().getByText("Paragraphe 30.", { exact: true }),
      ).toBeInViewport();
      await expectAtEnd(page);
      // One read says its kind; nothing of the assistant's is asked for it.
      expect(chatReads.filter((path) => !path.endsWith(id))).toEqual([]);

      // Read from above, the next message leaves the reader where they are until they send it.
      await threadOf(page).hover();
      await page.mouse.wheel(0, -2000);
      await expect(parts(page).last()).not.toBeInViewport();
      const read = await lineRead(page);
      last = await runOnce(apiClient, agent, { message: "Demande six" }, last);
      await expect(rowOf(page, "Demande un")).toBeVisible();
      await expect(parts(page)).toHaveCount(6);
      await expect(parts(page).last()).toContainText("Paragraphe 30.");
      await expectUnmoved(page, read);

      // On the runs' page, the same exchange opens at its end, or on an older run of the address.
      await page.goto(at.studio(runRest(agent, last)));
      await expect(parts(page)).toHaveCount(6);
      await expect(parts(page).last()).toContainText("Paragraphe 30.");
      await expectAtEnd(page);
      await page.goto(at.studio(runRest(agent, ids[2]!)));
      await expect(parts(page).nth(2)).toHaveAttribute("aria-current", "true");
      await expect(parts(page).nth(2)).toContainText("Réponse trois");
      await expect(parts(page).nth(2)).toBeInViewport();
    },
    30,
  );
});

for (const [screen, viewport] of [
  ["desktop", { width: 1280, height: 900 }],
  ["phone", { width: 390, height: 844 }],
] as const) {
  test(`the chat and the page of the last run show the same rows at the same place: ${screen}`, async ({
    authedPage: page,
    apiClient,
    browserCtx: { org },
  }) => {
    test.slow();
    await page.setViewportSize(viewport);
    // How far from its end the thread is once each frame is shown, from the first one that draws it.
    await page.addInitScript(() => {
      const left: number[] = [];
      Object.assign(window, { left });
      const look = () => {
        const log = document.querySelector("main [role=log]");
        if (log?.querySelector("article")) {
          left.push(log.scrollHeight - log.scrollTop - log.clientHeight);
        }
      };
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = look;
      const next = () => {
        port2.postMessage(null);
        requestAnimationFrame(next);
      };
      requestAnimationFrame(next);
    });
    await withModel(
      apiClient,
      async () => {
        const agent = await createAgent(apiClient, `@${org.orgSlug}`);
        const first = await runOnce(apiClient, agent, { message: "Demande un" });
        let last = first;
        for (const asked of ["deux", "trois", "quatre"]) {
          last = await runOnce(apiClient, agent, { message: `Demande ${asked}` }, last);
        }
        const at = addressesOf(org);
        const drawn: number[][] = [];
        for (const address of [
          at.chat(org.defaultSpaceId, await conversationOf(apiClient, first)),
          at.studio(runRest(agent, last)),
        ]) {
          await page.goto(address);
          await expect(parts(page)).toHaveCount(4);
          await expect(box(page)).toBeVisible();
          // Each answer in paragraphs: its Markdown is drawn.
          for (const part of await parts(page).all()) {
            await expect(part.getByText("Paragraphe 6.", { exact: true })).toBeAttached();
          }
          await expectAtEnd(page);
          const [thread, ...rows] = await Promise.all(
            [
              threadOf(page),
              parts(page).last().getByText("Demande quatre", { exact: true }),
              parts(page).last().getByText("Réponse quatre", { exact: true }),
              parts(page).last().getByText("Paragraphe 6.", { exact: true }),
              parts(page).last().locator("a, button").filter({ hasText: "Trace" }),
            ].map(async (of) => (await of.boundingBox())!),
          );
          expect(await threadOf(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
          drawn.push([thread!.y, thread!.height, ...rows.map(({ y }) => y)]);
          const left = await page.evaluate(() => (window as unknown as { left: number[] }).left);
          expect(left.length).toBeGreaterThan(0);
          expect(Math.max(...left)).toBeLessThanOrEqual(1);
        }
        const [chat, run] = drawn;
        for (const [i, y] of chat!.entries()) expect(Math.abs(run![i]! - y)).toBeLessThanOrEqual(1);
      },
      6,
    );
  });
}

test("a line read stays in place as the runs above it are read, however the reader got there", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  await withModel(
    apiClient,
    async () => {
      const agent = await createAgent(apiClient, `@${org.orgSlug}`);
      const ids = [await runOnce(apiClient, agent, { message: "Demande un" })];
      for (const asked of ["deux", "trois", "quatre"]) {
        ids.push(await runOnce(apiClient, agent, { message: `Demande ${asked}` }, ids.at(-1)));
      }
      const above = Promise.withResolvers<void>();
      await page.route(
        ({ pathname }) => ids.slice(0, 2).some((id) => pathname === `/api/runs/${id}/transcript`),
        async (route) => {
          await above.promise;
          await route.continue();
        },
      );
      await page.goto(addressesOf(org).chat(ALL_SPACES, await conversationOf(apiClient, ids[0]!)));
      const third = parts(page).nth(2).getByText("Paragraphe 2.", { exact: true });
      await expect(third).toBeAttached();
      await expectAtEnd(page);
      // As find in page or a screen reader does: no wheel, no key, no pointer. Read once it is shown.
      await third.evaluate(async (el) => {
        el.scrollIntoView();
        for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
      });
      const read = await lineRead(page);
      expect(read.words).toBe("Paragraphe 2.");
      above.resolve();
      for (const part of [0, 1]) {
        await expect(
          parts(page).nth(part).getByText("Paragraphe 30.", { exact: true }),
        ).toBeAttached();
      }
      await expectUnmoved(page, read);
    },
    30,
  );
});

test("who leaves the end while an answer is written is not taken back to it", async ({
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
      await runOnce(apiClient, agent, { message: "Demande deux" }, first);
      await page.goto(addressesOf(org).chat(ALL_SPACES, await conversationOf(apiClient, first)));
      await expect(parts(page).last().getByText("Paragraphe 30.", { exact: true })).toBeVisible();
      await expectAtEnd(page);
      await say(page, "Demande trois lentement");
      await expect(parts(page).last()).toContainText("Paragraphe 2.");
      // Without a gesture, and often enough to fall between a word drawn and its frame.
      const stood = await threadOf(page).evaluate(async (el) => {
        const frames = async (count: number) => {
          for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
        };
        const offsets: number[] = [];
        for (let i = 0; i < 20; i++) {
          el.scrollTo({ top: el.scrollHeight });
          await frames(2);
          await new Promise((resolve) => setTimeout(resolve, i % 16));
          el.scrollTo({ top: 400 });
          await frames(3);
          offsets.push(el.scrollTop);
        }
        return offsets;
      });
      expect(stood).toEqual(stood.map(() => 400));
      const read = await lineRead(page);
      await expect(parts(page).last().getByRole("button", { name: "Copier" })).toHaveCount(2);
      await expectUnmoved(page, read);
    },
    30,
  );
});

for (const [how, leave] of [
  ["the wheel, 2 px at a time", (page: Page) => page.mouse.wheel(0, -2)],
  ["the arrow up", (page: Page) => page.keyboard.press("ArrowUp")],
  ["a drag, 1 px at a time", (page: Page) => threadOf(page).evaluate((el) => el.scrollBy(0, -1))],
] as const) {
  test(`who leaves the end slowly while an answer is written leaves it: ${how}`, async ({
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
        await runOnce(apiClient, agent, { message: "Demande deux" }, first);
        await page.goto(addressesOf(org).chat(ALL_SPACES, await conversationOf(apiClient, first)));
        await expect(parts(page).last().getByText("Paragraphe 30.", { exact: true })).toBeVisible();
        await expectAtEnd(page);
        await say(page, "Demande trois lentement");
        await expect(parts(page).last()).toContainText("Paragraphe 2.");
        await threadOf(page).hover();
        await threadOf(page).focus();
        for (let i = 0; i < 12; i++) {
          await leave(page);
          await page.waitForTimeout(80);
        }
        // The browser may still be gliding to where the last key led.
        await page.waitForTimeout(300);
        const read = await lineRead(page);
        await expect(parts(page).last()).toContainText("Paragraphe 20.");
        await expectUnmoved(page, read);

        // Back at the end, it is followed again, though the browser glides to where that end was.
        await page.keyboard.press("End");
        await expect(parts(page).last().getByRole("button", { name: "Copier" })).toHaveCount(2);
        await expectAtEnd(page);
      },
      30,
    );
  });
}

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
        await expect(parts(page).last().getByRole("button", { name: "Copier" })).toHaveCount(2);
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
