// SPDX-License-Identifier: Apache-2.0

/** A run's page takes the place its skeleton held, box for box, its panel still all along. */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, runRest } from "../../helpers/addresses.ts";
import { assistantText, mockRunTranscript, userEntry } from "../../helpers/chat-transcript.ts";
import { exchangeRuns, stubRunTree, textMessage } from "../../helpers/run-tree.ts";
import { createAgentWithInputSchema } from "../../helpers/seed.ts";

/** As long as the platform's own, which the Overview writes on two lines; `stubRunTree` takes letters. */
const RUN_ID = "run".padEnd(40, "abcdefghij");

/** The boxes both draw: the header, a run's message, the panel, its tabs and what leads it. */
const boxes = (page: Page) =>
  page.evaluate(() => {
    const box = (at: Element | null | undefined) => {
      if (!at) return null;
      const { x, y, width, height } = at.getBoundingClientRect();
      return [x, y, width, height].map(Math.round).join(" ");
    };
    const main = document.querySelector("main")!;
    const message = main.querySelector("article > div, [role=status] [class*=max-w] > div");
    const panel = document.getElementById("run-panel");
    const content = panel?.querySelector("[role=tabpanel]");
    return {
      header: box(main.querySelector("header")),
      toggle: box(document.querySelector("#run-panel-toggle")),
      message: box(message),
      panel: box(panel),
      tabs: [...(panel?.querySelectorAll("[role=tab]") ?? [])].map(box),
      content: box(content),
      sections: [...(content?.querySelectorAll("h3") ?? [])].map(box),
      toolbar: [...(content?.querySelector("[class*='@container/bar'] > div")?.children ?? [])].map(
        box,
      ),
    };
  });

/** {@link boxes} once the shell around the page has settled: the same 100 ms apart. */
async function steadyBoxes(page: Page) {
  let last = await boxes(page);
  await expect
    .poll(async () => {
      const before = JSON.stringify(last);
      await page.waitForTimeout(100);
      last = await boxes(page);
      return JSON.stringify(last) === before;
    })
    .toBe(true);
  return last;
}

/** Where the left edge of the panel goes, frame by frame, from now on: null where there is none. */
const watchPanel = (page: Page) =>
  page.evaluate(() => {
    const seen = new Set<number | null>();
    Object.assign(window, { panelEdges: seen });
    const look = () => {
      const panel = document.getElementById("run-panel");
      seen.add(panel && Math.round(panel.getBoundingClientRect().x));
      requestAnimationFrame(look);
    };
    look();
  });
const panelEdges = (page: Page) =>
  page.evaluate(() => [...(window as unknown as { panelEdges: Set<number | null> }).panelEdges]);

for (const { width, hash, closed = false } of [
  { width: 1440, hash: "" },
  { width: 1440, hash: "", closed: true },
  { width: 1280, hash: "#results" },
  { width: 1280, hash: "#trace" },
  { width: 390, hash: "" },
  { width: 390, hash: "#trace" },
]) {
  test(`the page lands on its skeleton, the panel still: ${width} px, ${hash || (closed ? "closed" : "no tab named")}`, async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const packageId = `${scope}/assistant`;
    // Listed as taking a message, whose place the skeleton holds.
    await createAgentWithInputSchema(apiClient, scope, "assistant", {}, { message: {} });
    const spaceId = browserCtx.org.defaultSpaceId;
    const { runs } = await stubRunTree(page, spaceId);
    const shared = {
      spaceId,
      agent_name: "Assistant",
      packageId,
      message: textMessage("Résume"),
      final_message: "Voici le résumé.",
      file_counts: { input: 0, output: 0 },
    };
    await mockRunTranscript(page, RUN_ID, [userEntry(1, "Résume"), assistantText(2, "Voici.")]);
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route(
      (url) => url.pathname === `/api/runs/${RUN_ID}`,
      async (route) => {
        await held;
        await route.fallback();
      },
    );
    await page.setViewportSize({ width, height: 900 });
    if (closed) {
      await page.addInitScript(() => localStorage.setItem("appstrate:web:runPanel", "off"));
    }
    await page.goto(addressesOf(browserCtx.org).studio(runRest(packageId, RUN_ID)) + hash);

    await expect(page.locator("main [data-page-fill] [role=status]").first()).toBeAttached();
    const waiting = await steadyBoxes(page);
    const open = hash !== "" || (width >= 1024 && !closed);
    expect(waiting.toggle === null).toBe(open);
    expect(waiting.message).not.toBeNull();
    await watchPanel(page);

    // Not before: a list of the sidebar that held the run would have the page drawn from its row.
    runs.push(...exchangeRuns(shared, [{ id: RUN_ID, runNumber: 51 }]));
    answer();
    await expect(page.locator("main article")).toBeAttached();
    await expect(page.locator("main article")).toContainText("Voici");
    await expect.poll(() => boxes(page)).toEqual(waiting);
    expect(await panelEdges(page)).toHaveLength(1);
  });
}

for (const { width, act, kept } of [
  {
    width: 1440,
    act: (page: Page) => page.getByRole("button", { name: "Agrandir le panneau" }).click(),
    kept: (page: Page) => expect(page.locator("main")).toHaveAttribute("inert", ""),
  },
  {
    width: 390,
    act: (page: Page) => page.getByRole("button", { name: "Afficher les détails du run" }).click(),
    kept: (page: Page) => expect(page.locator("#run-panel")).toBeVisible(),
  },
]) {
  test(`what is done to the panel while the page's code loads is kept: ${width} px`, async ({
    authedPage: page,
    browserCtx,
  }) => {
    const spaceId = browserCtx.org.defaultSpaceId;
    const { runs } = await stubRunTree(page, spaceId);
    const packageId = `@${browserCtx.org.orgSlug}/assistant`;
    const message = textMessage("Résume");
    const shared = { spaceId, agent_name: "Assistant", packageId, message };
    runs.push(...exchangeRuns(shared, [{ id: RUN_ID, runNumber: 51 }]));
    await mockRunTranscript(page, RUN_ID, [userEntry(1, "Résume"), assistantText(2, "Voici.")]);
    let load = () => {};
    const held = new Promise<void>((resolve) => (load = resolve));
    let asked = 0;
    await page.route(/\/run-detail-[^/]*\.js$/, async (route) => {
      asked += 1;
      await held;
      await route.continue();
    });
    await page.setViewportSize({ width, height: 900 });
    await page.goto(addressesOf(browserCtx.org).studio(runRest(packageId, RUN_ID)));
    await act(page);
    await kept(page);
    expect(asked).toBeGreaterThan(0);
    await steadyBoxes(page);
    await watchPanel(page);

    load();
    await expect(page.locator("main article")).toContainText("Voici");
    await kept(page);
    expect(await panelEdges(page)).toHaveLength(1);
  });
}
