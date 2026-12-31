// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation with an agent, opened from a run or by writing to the agent, and gone on with in the
 * chat, for real: saved agents, a local model and the platform between them.
 */

import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath, runRest } from "../../helpers/addresses.ts";
import type { ApiClient } from "../../helpers/api-client.ts";
import {
  createAskingAgent,
  FOLDER,
  launchUntilAsked,
  NAME,
  withAskingModel,
} from "../../helpers/asking-agent.ts";
import { withLocalChatModel } from "../../helpers/chat-model.ts";
import { completionFrame } from "../../helpers/completion-stream.ts";
import { menuItem } from "../../helpers/menu.ts";
import { createAgentWithInputSchema } from "../../helpers/seed.ts";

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
 * or as it writes them when asked « lentement ». Asked « sur <file> », it names the file as code.
 */
const withModel = (apiClient: ApiClient, run: () => Promise<void>, lines = 0) =>
  withLocalChatModel(
    apiClient,
    {
      modelId: "local-replies",
      input: ["text"],
      reply: ({ messages }) => {
        const asked = [
          ...JSON.stringify(messages).matchAll(/Demande (\w+)(?: sur ([\w.]+))?( lentement)?/g),
        ];
        const text = Array.from({ length: lines }, (_, i) => `Paragraphe ${i + 1}.`);
        const last = asked[asked.length - 1];
        const named = last?.[2] ? [`Voir \`${last[2]}\`.`] : [];
        const answer = [`Réponse ${last?.[1]}`, ...named, ...text].join("\n\n");
        return last?.[3] ? written(answer) : answer;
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
  await createAgentWithInputSchema(apiClient, scope, "contrats", properties, {
    displayName: "Contrats",
    message: {},
    required,
  });
  return `${scope}/contrats`;
}

/**
 * Says `text` to `agent`, with the parameters of `input` when given, and resolves once its run is
 * over: after the run `previous` when given, as a message of the conversation `chat` when given.
 */
async function runOnce(
  apiClient: ApiClient,
  agent: string,
  text: string,
  {
    input,
    previous,
    chat,
  }: { input?: Record<string, unknown>; previous?: string; chat?: string } = {},
) {
  const launched = await apiClient.post(`/agents/${agent}/run`, {
    message: { text },
    ...(input && { input }),
    ...(previous && { previous_response_id: previous }),
    ...(chat && { agent_conversation_id: chat }),
  });
  expect(launched.ok(), await launched.text()).toBe(true);
  const { id } = (await launched.json()) as { id: string };
  const over = await (await apiClient.get(`/runs/${id}?wait=true`)).json();
  expect(over.status, over.error).toBe("success");
  return id;
}

/**
 * An exchange with `agent` of `count` runs, whose first is « Demande un »: their ids, in order, and
 * the conversation opened from that one, « Demande deux », the others are the messages of.
 */
async function exchange(apiClient: ApiClient, agent: string, count: number) {
  const chat = `chs_${randomUUID().replaceAll("-", "")}`;
  const ids = [await runOnce(apiClient, agent, "Demande un")];
  for (const asked of ["deux", "trois", "quatre", "cinq", "six"].slice(0, count - 1)) {
    const previous = ids.at(-1);
    ids.push(await runOnce(apiClient, agent, `Demande ${asked}`, { previous, chat }));
  }
  return { ids: ids as [string, string, ...string[]], chat };
}

/** A run of `agent` launched by a schedule of the reader's, over, the schedule gone. */
async function scheduledReport(apiClient: ApiClient, agent: string) {
  const created = await apiClient.post(`/agents/${agent}/schedules`, {
    name: "Rapport",
    cron_expression: "* * * * *",
    timezone: "UTC",
    message: { text: "Demande rapport" },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id: schedule } = (await created.json()) as { id: string };
  let report: { id: string; status: string } | undefined;
  await expect
    .poll(
      async () => {
        const { data } = await (await apiClient.get(`/schedules/${schedule}/runs`)).json();
        report = data.at(-1);
        return report?.status;
      },
      { timeout: 120_000, intervals: [1000] },
    )
    .toBe("success");
  await apiClient.delete(`/schedules/${schedule}`);
  return report!.id;
}

const parts = (page: Page) => page.getByRole("main").getByRole("article");
const box = (page: Page, agent = "Contrats") =>
  page.getByRole("textbox", { name: `Message à ${agent}`, exact: true });
/** Sends `text`, once the box takes one: it reads the agent first, and waits for the run to end. */
async function say(page: Page, text: string, message = box(page)) {
  await message.fill(text);
  await expect(page.getByRole("button", { name: "Envoyer", exact: true })).toBeEnabled();
  await page.keyboard.press("Enter");
}
/** From the page of a run, whose box has the same name and stays until the chat is there. */
async function discuss(page: Page) {
  await page.getByRole("link", { name: "Discuter dans le Chat", exact: true }).click();
  await expect(page.getByRole("link", { name: "Ouvrir dans Runs", exact: true })).toBeVisible();
}
const rowOf = (page: Page, name: string) =>
  page.locator('[data-sidebar="menu-item"]', { hasText: name });
const threadOf = (page: Page) => page.getByRole("main").getByRole("log");
/** The thread is at its end. */
const expectAtEnd = (page: Page) =>
  expect
    .poll(() => threadOf(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThanOrEqual(1);

/** Goes up to each run, which is read only once near the screen, then back to the end. */
async function readAll(page: Page) {
  for (const part of (await parts(page).all()).reverse()) {
    await part.scrollIntoViewIfNeeded();
    await expect(part.getByText("Paragraphe 30.", { exact: true })).toBeAttached();
  }
  await threadOf(page).evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expectAtEnd(page);
}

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

test("a scheduled report opens two conversations, each with its own thread", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.setTimeout(240_000);
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const report = await scheduledReport(apiClient, agent);
    const reportPage = at.studio(runRest(agent, report));
    const rows = page.locator('[data-sidebar="menu-item"]', { hasText: "Demande" });

    // Left without a message, it stores nothing.
    await page.goto(reportPage);
    await discuss(page);
    await expect(page).toHaveURL(new RegExp(`/chat\\?run=${report}$`));
    await expect(parts(page)).toHaveCount(1);
    await expect(parts(page).last()).toContainText("Réponse rapport");
    // One types at once.
    await expect(box(page)).toBeFocused();
    await page.keyboard.type("Demande perdue");
    await expect(box(page)).toHaveValue("Demande perdue");
    await page.goto(at.chat(org.defaultSpaceId));
    await expect(page.getByText("Aucune conversation pour l’instant")).toBeVisible();

    // Its first message stores it, under an address of its own.
    await page.goto(reportPage);
    await discuss(page);
    await say(page, "Demande retards");
    await expect(page).toHaveURL(/\/chat\/chs_[0-9a-f]{32}$/);
    const late = page.url();
    await expect(parts(page)).toHaveCount(2);
    await expect(parts(page).last()).toContainText("Réponse retards");
    await expect(threadOf(page)).not.toContainText("Run #");
    await expect(box(page)).toHaveValue("");
    await expect(box(page)).toBeFocused();
    await expect(rowOf(page, "Demande retards")).toBeVisible();

    // The report is no message of it: another one starts there.
    await page.goto(reportPage);
    await discuss(page);
    await expect(parts(page)).toHaveCount(1);
    await say(page, "Demande tresorerie");
    await expect(page).toHaveURL(/\/chat\/chs_[0-9a-f]{32}$/);
    const cash = page.url();
    expect(cash).not.toBe(late);
    await expect(parts(page).last()).toContainText("Réponse tresorerie");
    await expect(rows).toHaveCount(2);

    // Gone on with in the Studio, a conversation follows.
    await page.getByRole("link", { name: "Ouvrir dans Runs", exact: true }).click();
    await expect(page).toHaveURL(/\/runs\//);
    await expect(parts(page).last()).toHaveAttribute("aria-current", "true");
    await say(page, "Demande janvier");
    await expect(parts(page).last()).toContainText("Réponse janvier");
    await page.getByRole("link", { name: "Ouvrir dans le Chat", exact: true }).click();
    await expect(page).toHaveURL(cash);
    await expect(page.getByRole("link", { name: "Ouvrir dans Runs", exact: true })).toBeVisible();
    await expect(parts(page)).toHaveCount(3);
    await expect(parts(page).last()).toContainText("Réponse janvier");
    await expect(threadOf(page)).not.toContainText("Demande retards");

    // The other one is as it was, and goes on by itself at its address.
    await rowOf(page, "Demande retards").getByText("Demande retards").click();
    await expect(page).toHaveURL(late);
    // The address changes before the thread does.
    await expect(threadOf(page)).toContainText("Demande retards");
    await expect(parts(page)).toHaveCount(2);
    await say(page, "Demande relances");
    await expect(parts(page)).toHaveCount(3);
    await expect(parts(page).last()).toContainText("Réponse relances");
    await expect(threadOf(page)).not.toContainText("Demande tresorerie");
    await expect(page).toHaveURL(late);
    await expect(rows).toHaveCount(2);
  });
});

test("an agent chosen in the chat is written to, and the conversation goes on after a reload", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const rows = page.locator('[data-sidebar="menu-item"]', { hasText: "Demande" });
    await page.goto(addressesOf(org).chat(org.defaultSpaceId));

    await page.getByRole("button", { name: "À : Mon assistant", exact: true }).click();
    await page.getByPlaceholder("Rechercher un agent…", { exact: true }).fill("contr");
    await page.getByRole("option", { name: "Contrats" }).click();
    const recipient = page.getByRole("button", { name: "À : Contrats", exact: true });
    await expect(recipient).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/chat\\?agent=${encodeURIComponent(agent)}$`));
    await expect(box(page)).toBeFocused();
    await expect(rows).toHaveCount(0);

    await say(page, "Demande un");
    await expect(page).toHaveURL(/\/chat\/chs_[0-9a-f]{32}$/);
    const conversation = page.url();
    await expect(parts(page)).toHaveCount(1);
    await expect(parts(page).last()).toContainText("Réponse un");
    await expect(recipient).toHaveCount(0);
    await expect(rows).toHaveCount(1);
    await expect(rowOf(page, "Demande un")).toBeVisible();

    await page.reload();
    await expect(parts(page)).toHaveCount(1);
    await expect(parts(page).last()).toContainText("Réponse un");
    await say(page, "Demande deux");
    await expect(parts(page)).toHaveCount(2);
    await expect(parts(page).last()).toContainText("Réponse deux");
    await expect(page).toHaveURL(conversation);
    await expect(rows).toHaveCount(1);
  });
});

test("a question skipped in the chat is followed by the reply, in view", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const message = Array.from({ length: 20 }, (_, i) => `Range la facture ${i + 1}`).join("\n");
  await withAskingModel(apiClient, [FOLDER, NAME], async () => {
    const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement");
    const asking = await launchUntilAsked(apiClient, agent, message);
    await page.goto(addressesOf(org).studio(runRest(agent, asking)));
    await discuss(page);
    await page.getByTestId("run-question").getByRole("button", { name: "Passer" }).click();
    await expect(page).toHaveURL(/\/chat\/chs_[0-9a-f]{32}$/);
    await expect(parts(page)).toHaveCount(2);
    await expect(parts(page).last().getByText("C'est noté.", { exact: true })).toBeInViewport();
    await expectAtEnd(page);
  });
});

test("a message waits for its required parameter, and the answers its agent asks for need none", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  await withAskingModel(
    apiClient,
    [FOLDER],
    async (read) => {
      const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement", {
        input: {
          properties: {
            periode: { type: "string", title: "Période" },
            devise: { type: "string", title: "Devise", default: "EUR" },
          },
          required: ["periode"],
        },
      });
      let launches = 0;
      page.on("request", (request) => {
        if (request.method() === "POST" && request.url().includes(`/${agent}/run`)) launches++;
      });
      await page.goto(addressesOf(org).chat(org.defaultSpaceId));
      await page.getByRole("button", { name: "À : Mon assistant", exact: true }).click();
      await page.getByRole("option", { name: "Rangement" }).click();

      const message = box(page, "Rangement");
      const period = page.getByRole("textbox", { name: /^Période/ });
      const settings = page.getByRole("button", { name: /^Paramètres/ });
      await message.fill("Range les factures");
      await expect(page.getByText("À remplir : Période.", { exact: true })).toBeVisible();
      await message.press("Enter");
      await period.fill("mars");
      await settings.click();
      await page.getByRole("textbox", { name: /^Devise/ }).fill("CAD");
      await page.keyboard.press("Escape");
      await expect(settings).toHaveAccessibleName("Paramètres (1)");
      expect(launches).toBe(0);
      // Nothing left to fill, the tools are in the box, on the line of what sends.
      const send = page.getByRole("button", { name: "Envoyer", exact: true });
      const [frame, tools, sends] = await Promise.all(
        [page.getByTestId("exchange-message"), settings, send].map(
          async (of) => (await of.boundingBox())!,
        ),
      );
      expect(tools!.x + tools!.width).toBeLessThanOrEqual(frame!.x + frame!.width);
      expect(Math.abs(tools!.y - sends!.y)).toBeLessThanOrEqual(1);
      await send.click();
      await expect(page).toHaveURL(/\/chat\/chs_[0-9a-f]{32}$/);
      const conversation = page.url();

      const card = page.getByTestId("run-question").last();
      const expectAsked = async (question: string) => {
        await expect(card).toContainText(question);
        await expect(message).toHaveAttribute("placeholder", "Répondre à la question…");
        await expect(period.or(settings)).toHaveCount(0);
      };
      await expectAsked(FOLDER.question);
      await card.getByText("Clients", { exact: true }).click();
      await expect(parts(page)).toHaveCount(2);
      await expect(parts(page).last()).toContainText(`${FOLDER.question}Clients`);
      await expectAsked(NAME.question);
      await say(page, "factures.pdf", message);
      await expect(parts(page)).toHaveCount(3);
      await expect(parts(page).last()).toContainText("Rangé dans Clients.");
      await expect(page).toHaveURL(conversation);
      // Nothing is asked any more: the next message is another request.
      await expect(period).toHaveValue("");

      const { data } = await (await apiClient.get(`/agents/${agent}/runs`)).json();
      expect(data).toMatchObject([
        { message: { text: "factures.pdf", files: [] }, input: null },
        { message: null, input: null },
        {
          message: { text: "Range les factures", files: [] },
          input: { periode: "mars", devise: "CAD" },
        },
      ]);
      // The model has them at each run all the same.
      expect(read.map((each) => each.includes("mars") && each.includes("CAD"))).toEqual([
        true,
        true,
        true,
      ]);
    },
    [NAME],
  );
});

test("a reply on the page of a run stores nothing in the chat", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, "Demande un");
    await page.goto(at.studio(runRest(agent, first)));
    await say(page, "Demande deux");
    await expect(parts(page).last()).toContainText("Réponse deux");
    await expect(page.getByRole("link", { name: "Discuter dans le Chat" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Ouvrir dans le Chat" })).toHaveCount(0);
    // Beside the open panel, the agent, the run's number and its status are read whole, and the
    // way to the chat in words where they fit; on a phone, the number.
    const trail = page.getByRole("navigation", { name: "Fil d'Ariane" });
    const number = trail.getByRole("heading", { level: 1 });
    const name = trail.getByText("Contrats", { exact: true });
    const status = trail.locator("div", { hasText: /^succès$/ });
    const words = page.getByText("Discuter dans le Chat", { exact: true });
    for (const { width, whole, inWords } of [
      { width: 1280, whole: [name, number, status], inWords: false },
      { width: 390, whole: [number], inWords: false },
      { width: 360, whole: [number], inWords: false },
      { width: 1440, whole: [name, number, status], inWords: true },
    ]) {
      await page.setViewportSize({ width, height: 900 });
      // A phone's page opens with its panel closed.
      await page.reload();
      // Read by a screen reader alone, a label is one pixel wide.
      await expect
        .poll(async () => (await words.boundingBox())!.width > 1, { message: `${width} px` })
        .toBe(inWords);
      for (const read of whole) {
        await expect
          .poll(() => read.evaluate((el) => el.scrollWidth - el.clientWidth))
          .toBeLessThanOrEqual(0);
        await expect(read).toBeInViewport({ ratio: 1 });
      }
    }
    await page.goto(at.chat(ALL_SPACES));
    await expect(page.getByText("Aucune conversation pour l’instant")).toBeVisible();
  });
});

test("the Trace of a reply is read beside the conversation, at the same address", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const { chat } = await exchange(apiClient, agent, 2);
    const here = addressesOf(org).chat(org.defaultSpaceId, chat);
    await page.goto(here);
    await parts(page)
      .last()
      .getByRole("button", { name: /^Trace/ })
      .click();
    const panel = page.getByRole("complementary", { name: "Détails du run" });
    await expect(panel.getByRole("log")).toContainText("Réponse deux");
    // A line of it opens, and is marked on the way back.
    await panel.getByText("Réponse deux", { exact: true }).click();
    await panel.getByRole("button", { name: "Retour : Trace" }).click();
    await expect(panel.locator('[data-item-id][aria-current="true"]')).toContainText(
      "Réponse deux",
    );
    await expect(page).toHaveURL(atPath(here));
  });
});

test("the second message of a run opened alone moves nothing of what is above it", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const first = await runOnce(apiClient, agent, "Demande un");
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
      const first = await runOnce(apiClient, agent, "Demande un");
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

test("a conversation is renamed, then taken out of the chat, its runs staying in Runs", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const { ids, chat } = await exchange(apiClient, agent, 2);
    await page.goto(at.chat(ALL_SPACES, chat));
    const row = rowOf(page, "Demande deux");
    await expect(row).toBeVisible();
    await expect(parts(page)).toHaveCount(2);

    // From its row.
    await row.hover();
    await row.getByRole("button", { name: "Actions de « Demande deux »" }).click();
    await menuItem(page, "Renommer").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill("Contrat Dupont");
    await dialog.getByRole("button", { name: "Enregistrer" }).click();
    const renamed = rowOf(page, "Contrat Dupont");
    await expect(renamed).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Fil d'Ariane" })).toContainText(
      "Contrat Dupont",
    );

    // From its header. It asks first.
    await page.getByTestId("chat-conversation-menu").click();
    await menuItem(page, "Retirer du chat").click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText("Ses runs restent dans Runs.");
    await confirm.getByRole("button", { name: "Retirer du chat", exact: true }).click();
    await expect(page).toHaveURL(atPath(at.chat(ALL_SPACES)));
    await expect(renamed).toHaveCount(0);
    await page.goto(at.chat(ALL_SPACES, chat));
    await expect(page.getByText("Conversation introuvable")).toBeVisible();

    // Its runs are all there, for another conversation to start from.
    await page.goto(at.studio(runRest(agent, ids[1])));
    await expect(parts(page)).toHaveCount(2);
    await expect(parts(page).last()).toContainText("Réponse deux");
    await expect(page.getByRole("link", { name: "Discuter dans le Chat" })).toBeVisible();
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
    await exchange(apiClient, agent, 2);
    const row = rowOf(page, "Demande deux");
    const dot = row.getByLabel("Réponse non lue");
    const badge = rowOf(page, "Runs").getByLabel("1 run non lu");
    await page.goto(at.studio("agents", ALL_SPACES));
    await expect(badge).toBeVisible();
    await page.goto(at.chat(ALL_SPACES));
    await expect(dot).toBeVisible();
    await row.getByText("Demande deux").click();
    await expect(parts(page)).toHaveCount(2);
    await expect(box(page)).toBeVisible();
    await expect(dot).toHaveCount(0);
    await page.goto(at.studio("agents", ALL_SPACES));
    await expect(page.getByRole("link", { name: "Runs", exact: true })).toBeVisible();
    await expect(badge).toHaveCount(0);

    const deleted = await apiClient.delete(`/packages/agents/${agent}`);
    expect(deleted.ok(), await deleted.text()).toBe(true);
    await page.goto(at.chat(ALL_SPACES));
    await row.getByText("Demande deux").click();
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
    const first = await runOnce(apiClient, agent, "Demande un", { input: { periode: "T1" } });
    await page.goto(at.studio(runRest(agent, first)));
    await discuss(page);

    const form = page.getByTestId("exchange-message");
    const period = form.getByRole("textbox", { name: /^Période/ });
    const send = page.getByRole("button", { name: "Envoyer", exact: true });
    await expect(period).toHaveValue("");
    await box(page).fill("Demande deux sur contrat.txt");
    await expect(send).toBeDisabled();
    await period.fill("T2");
    const chooser = page.waitForEvent("filechooser");
    await form.getByRole("button", { name: "Joindre des fichiers" }).click();
    await (
      await chooser
    ).setFiles({
      name: "contrat.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Contrat Dupont"),
    });
    await expect(form.getByTestId("message-file")).toContainText("contrat.txt");
    await expect(send).toBeEnabled();
    await send.click();
    await expect(parts(page)).toHaveCount(2);
    await expect(parts(page).last()).toContainText("contrat.txt");
    await expect(parts(page).last()).toContainText("Réponse deux");

    // The file its answer names opens beside the conversation.
    const name = page.locator("code", { hasText: "contrat.txt" });
    await parts(page).last().getByRole("button").filter({ has: name }).click();
    const panel = page.getByRole("complementary", { name: "Détails du run" });
    await expect(panel.getByText("Contrat Dupont")).toBeVisible();

    await expect(form.getByTestId("message-file")).toHaveCount(0);
    await expect(period).toHaveValue("");
    await box(page).fill("Demande trois");
    await expect(send).toBeDisabled();
    await period.fill("T3");
    await expect(send).toBeEnabled();
    await send.click();
    await expect(parts(page).last()).toContainText("Réponse trois");
    const { data } = await (await apiClient.get(`/runs?exchange_id=${first}`)).json();
    const given = (data as { message: unknown; input: unknown }[]).map(({ message, input }) => ({
      message,
      input,
    }));
    expect(given.slice(0, 2)).toEqual([
      { message: { text: "Demande trois", files: [] }, input: { periode: "T3" } },
      {
        message: { text: "Demande deux sur contrat.txt", files: [] },
        input: { periode: "T2", contrat: expect.stringMatching(/^appfile:/) },
      },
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
      const { ids, chat: id } = await exchange(apiClient, agent, 5);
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
      // Nothing of the assistant's is asked for it.
      expect(chatReads.filter((path) => !path.endsWith(id))).toEqual([]);

      await readAll(page);
      // Read from above, the next message leaves the reader where they are until they send it.
      await threadOf(page).hover();
      await page.mouse.wheel(0, -2000);
      await expect(parts(page).last()).not.toBeInViewport();
      const read = await lineRead(page);
      const previous = ids.at(-1);
      const last = await runOnce(apiClient, agent, "Demande six", { previous, chat: id });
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
        const { ids, chat: id } = await exchange(apiClient, agent, 4);
        const at = addressesOf(org);
        const drawn: number[][] = [];
        for (const address of [
          at.chat(org.defaultSpaceId, id),
          at.studio(runRest(agent, ids.at(-1)!)),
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
      const { ids, chat } = await exchange(apiClient, agent, 4);
      const above = Promise.withResolvers<void>();
      await page.route(
        ({ pathname }) => ids.slice(0, 2).some((id) => pathname === `/api/runs/${id}/transcript`),
        async (route) => {
          await above.promise;
          await route.continue();
        },
      );
      // The last one read, the third is more than a screen away: it is read before.
      const transcriptOf = (id: string) => (url: URL) =>
        url.pathname === `/api/runs/${id}/transcript`;
      const thirdAsked = page.waitForRequest((request) =>
        transcriptOf(ids[2]!)(new URL(request.url())),
      );
      await page.route(transcriptOf(ids[3]!), async (route) => {
        await thirdAsked;
        await route.continue();
      });
      await page.goto(addressesOf(org).chat(ALL_SPACES, chat));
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
      const { chat } = await exchange(apiClient, agent, 2);
      await page.goto(addressesOf(org).chat(ALL_SPACES, chat));
      await expect(parts(page).last().getByText("Paragraphe 30.", { exact: true })).toBeVisible();
      await expectAtEnd(page);
      await readAll(page);
      await say(page, "Demande trois lentement");
      await expect(parts(page)).toHaveCount(3);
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

// The arrow is the gesture the browser glides on.
test("who leaves the end a line at a time while an answer is written leaves it", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  await withModel(
    apiClient,
    async () => {
      const agent = await createAgent(apiClient, `@${org.orgSlug}`);
      const { chat } = await exchange(apiClient, agent, 2);
      await page.goto(addressesOf(org).chat(ALL_SPACES, chat));
      await expect(parts(page).last().getByText("Paragraphe 30.", { exact: true })).toBeVisible();
      await expectAtEnd(page);
      await say(page, "Demande trois lentement");
      await expect(parts(page).last()).toContainText("Paragraphe 2.");
      await threadOf(page).focus();
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press("ArrowUp");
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
      const { chat } = await exchange(apiClient, agent, 6);
      await page.setViewportSize({ width: 1211, height: 908 });
      await page.goto(addressesOf(org).chat(ALL_SPACES, chat));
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

test("the header names a long conversation at every width", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const title = "Renégociation du bail commercial des entrepôts de Lyon et de Villeurbanne";
  await withModel(apiClient, async () => {
    const agent = await createAgent(apiClient, `@${org.orgSlug}`);
    const { chat } = await exchange(apiClient, agent, 2);
    const named = await apiClient.patch(`/orgs/${org.orgId}/chat/sessions/${chat}`, { title });
    expect(named.ok(), await named.text()).toBe(true);
    await page.goto(addressesOf(org).chat(ALL_SPACES, chat));
    const name = page
      .getByRole("navigation", { name: "Fil d'Ariane" })
      .getByText(title, { exact: true });
    for (const width of [360, 640, 896, 1024, 1211, 1440]) {
      await page.setViewportSize({ width, height: 908 });
      // Some ten letters.
      await expect
        .poll(async () => (await name.boundingBox())?.width ?? 0, { message: `${width} px` })
        .toBeGreaterThan(80);
    }
  });
});
