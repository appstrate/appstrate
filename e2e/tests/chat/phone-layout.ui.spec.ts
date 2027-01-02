// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import {
  assistantText,
  mockTranscript,
  toolCallEntry,
  toolResultEntry,
  turnEnd,
  userEntry,
} from "../../helpers/chat-transcript.ts";
import { steady } from "../../helpers/steady.ts";
import type { paths } from "../../../apps/web/src/api/schema.d.ts";

type FileDto =
  paths["/api/files"]["get"]["responses"][200]["content"]["application/json"]["data"][number];

test.use({ hasTouch: true });

test("chat fields stay legible in both orientations and the search sheet fits the visual viewport", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const sessions = `/orgs/${browserCtx.org.orgId}/chat/sessions`;
  const created = await orgOnlyClient.post(sessions, { title: "Mobile layout" });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const other = await orgOnlyClient.post(sessions, { title: "Search destination" });
  expect(other.status()).toBe(201);
  const destination = await other.json();
  // Exercise the real Markdown renderer with a saved answer, without a model call.
  await mockTranscript(page, browserCtx.org.orgId, id, [
    userEntry(1, "Montre le code"),
    assistantText(2, "```ts\n42\n```"),
    turnEnd(3),
  ]);
  await page.setViewportSize({ width: 844, height: 390 });
  const a = addressesOf(browserCtx.org);
  await page.goto(a.chat(ALL_SPACES, id));
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  const search = page.getByRole("searchbox");
  const code = page.locator("pre > code");
  await page.getByTestId("chat-search-toggle").click();
  await expect(composer).toHaveCSS("font-size", "16px");
  await expect(search).toHaveCSS("font-size", "16px");
  // Text size follows the pointer, not the width: on touch a code block is 14 px in both orientations.
  await expect(code).toHaveCSS("font-size", "14px");
  const send = page.getByRole("button", { name: "Envoyer", exact: true });
  const fieldBox = await composer.boundingBox();
  const sendBox = await send.boundingBox();
  if (!fieldBox || !sendBox) throw new Error("Composer controls are missing");
  expect(sendBox.y).toBeGreaterThanOrEqual(fieldBox.y);
  expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(fieldBox.y + fieldBox.height);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(code).toHaveCSS("font-size", "14px");
  await page.getByTestId("sidebar-opener").click();
  const sheet = page.getByRole("dialog");
  await page.getByTestId("chat-search-toggle").click();
  await search.fill("Search destination");
  // Desktop Chromium has no on-screen keyboard. Feed a resize through the mounted hook.
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, {
      height: { configurable: true, value: 377 },
      offsetTop: { configurable: true, value: 32 },
    });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect(sheet).toHaveCSS("top", "32px");
  await expect(sheet).toHaveCSS("height", "377px");
  await expect(search).toHaveCSS("font-size", "16px");
  const result = sheet.getByRole("button", { name: /^Search destination/ });
  // Leave enough of the results scroller visible for a complete row, even with the nav footer.
  const list = sheet.getByRole("list").filter({ hasText: "Search destination" }).last();
  await expect.poll(() => list.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(48);
  await result.click();
  await expect(page).toHaveURL(a.chat(ALL_SPACES, destination.id));
  await expect(sheet).toBeHidden();
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, "height");
    Reflect.deleteProperty(viewport, "offsetTop");
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect
    .poll(() =>
      page
        .locator("html")
        .evaluate((root) => root.style.getPropertyValue("--keyboard-viewport-height")),
    )
    .toBe("");
});

test('a phone composer is one line for good: the "+", the input and send', async ({
  authedPage: page,
  browserCtx,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  const input = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  const plus = page.getByTestId("composer-plus");
  const send = page.getByRole("button", { name: "Envoyer", exact: true });
  await expect(input).toBeVisible();
  await expect(input).not.toBeFocused();
  const line = async () => {
    const [left, field, right] = await Promise.all([
      plus.boundingBox(),
      input.boundingBox(),
      send.boundingBox(),
    ]);
    if (!left || !field || !right) throw new Error("Missing composer controls");
    expect(Math.max(left.y, field.y, right.y)).toBeLessThan(
      Math.min(left.y + left.height, field.y + field.height, right.y + right.height),
    );
    expect(left.x + left.width).toBeLessThanOrEqual(field.x + 1);
    expect(field.x + field.width).toBeLessThanOrEqual(right.x + 1);
  };
  await line();
  // The tools are behind the "+", and the line does not change once the composer is used.
  await plus.tap();
  await expect(page.getByRole("button", { name: /^Joindre des fichiers/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await input.tap();
  await expect(input).toBeFocused();
  await input.fill("Bonjour");
  await expect(send).toBeEnabled();
  await line();
});

test("a new conversation lands on its skeleton, the greeting and the box alike", async ({
  authedPage: page,
  browserCtx,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  let load = () => {};
  const held = new Promise<void>((resolve) => (load = resolve));
  await page.route(/\/chat-page-[^/]*\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  const main = page.locator("main");
  const column = main.locator(".max-w-2xl");
  /** The greeting, its sentence and the box, from top to bottom. */
  const places = () =>
    column.evaluate((within) =>
      [...within.firstElementChild!.children, within.lastElementChild!].map((at) => {
        const { y, height } = at.getBoundingClientRect();
        return [y, height].map(Math.round);
      }),
    );
  // Says whether the box has a line for its recipient.
  const agents = page.waitForResponse((res) => /\/orgs\/[^/]+\/agents$/.test(res.url()));
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  await agents;
  await expect(main.getByRole("heading", { level: 1 })).toHaveCount(0);
  const waiting = await steady(page, places);
  expect(waiting).toHaveLength(3);
  load();
  await expect(main.getByRole("heading", { level: 1 })).toBeVisible();
  await expect.poll(places).toEqual(waiting);
});

test("the desktop's settings button opens the panel the phone's \"+\" opens, with the same rows", async ({
  authedPage: page,
  browserCtx,
}) => {
  const rows = async () => {
    const panel = page.getByRole("dialog", { name: "Outils et réglages" });
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId("composer-panel-skills")).toBeVisible();
    await expect(panel.getByTestId("composer-limit-item")).toBeVisible();
    await expect(panel.getByTestId("composer-assistant-settings")).toBeVisible();
    // Escape closes the top level.
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  };
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  await page.getByTestId("composer-settings-trigger").click();
  await rows();

  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByTestId("composer-plus").tap();
  await rows();
});

test("a file named in a reply wraps in the column and opens in a panel that shows its name", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title: "Fichier" });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const file: FileDto = {
    object: "file",
    id: "file_report_01",
    uri: "appfile://file_report_01",
    name: "audit_service_facturation_2026_12_22_version_finale_relue.md",
    spaceId: defaultSpaceId,
    purpose: "agent_output",
    runId: null,
    chat_session_id: id,
    packageId: null,
    agent_name: null,
    mime: "text/markdown",
    size: 45,
    preview_kind: "text",
    createdAt: "2026-12-22T10:00:00Z",
    expiresAt: null,
    capabilities: { metadata: true, preview: true, download: true, keep: true, delete: true },
  };
  await page.route(/\/api\/(?:orgs\/[^/]+\/)?files(?:[/?]|$)/, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/content")) return route.fulfill({ body: "Contenu du rapport" });
    return route.fulfill({
      json: pathname.endsWith("/files")
        ? { object: "list", data: [file], total: 1, hasMore: false }
        : { ...file, preview_url: "/preview/files/file_report_01" },
    });
  });
  await mockTranscript(page, orgId, id, [
    userEntry(1, "Fais le rapport"),
    assistantText(2, `Voir \`${file.name}\`.`),
    turnEnd(3),
  ]);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));

  // Not `exact`: the backticks the prose style draws around inline code are part of the name.
  const name = page.getByRole("button", { name: file.name });
  const [control, paragraph] = [
    await name.boundingBox(),
    await page.getByRole("paragraph").filter({ has: name }).boundingBox(),
  ];
  if (!control || !paragraph) throw new Error("The reply does not name the file");
  expect(control.x + control.width).toBeLessThanOrEqual(paragraph.x + paragraph.width + 1);

  await name.tap();
  await expect(page.getByText("Contenu du rapport")).toBeVisible();
  const title = await page.getByTitle(file.name, { exact: true }).boundingBox();
  const copy = await page
    .getByRole("button", { name: "Copier le contenu", exact: true })
    .boundingBox();
  if (!title || !copy) throw new Error("The panel's header is missing");
  expect(title.width).toBeGreaterThanOrEqual(120);
  expect(title.y + title.height).toBeLessThanOrEqual(copy.y);
});

test("a table wider than the screen scrolls in its own box, in the chat's answer and in an agent's", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title: "Tableau" });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const row = (cell: string) => `| ${`${cell} | `.repeat(12)}`;
  const table = [row("Une colonne"), row("---"), row("valeur")].join("\n");
  const run = {
    id: "run_table",
    spaceId: defaultSpaceId,
    status: "success",
    done: true,
    result: { message: table },
  };
  await mockTranscript(page, orgId, id, [
    userEntry(1, "Compare"),
    toolCallEntry(2, {
      id: "call_1",
      name: "start_run",
      arguments: { kind: "agent", packageId: "@acme/assistant", space_id: defaultSpaceId },
    }),
    toolResultEntry(3, "call_1", {
      content: [{ type: "text", text: JSON.stringify(run) }],
      shownToUser: true,
    }),
    assistantText(4, table),
    turnEnd(5),
  ]);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));

  const tables = page.getByRole("table");
  await expect(tables).toHaveCount(2);
  await expect(page.getByRole("group", { name: /^Réponse de/ }).getByRole("table")).toHaveCount(1);
  for (const drawn of await tables.all()) {
    const { right, own, text } = await drawn.evaluate((el) => ({
      right: el.getBoundingClientRect().right,
      own: el.scrollWidth - el.clientWidth,
      text: el.parentElement!.getBoundingClientRect().right,
    }));
    expect(right).toBeLessThanOrEqual(text + 0.5);
    expect(own).toBeGreaterThan(0);
  }
  // Nothing around them scrolls sideways.
  const wider = await tables.evaluateAll((all) =>
    all.flatMap((el) => {
      const around: string[] = [];
      for (let box = el.parentElement; box; box = box.parentElement) {
        if (box.scrollWidth > box.clientWidth && box.clientWidth > 0) around.push(box.className);
      }
      return around;
    }),
  );
  expect(wider).toEqual([]);
});
