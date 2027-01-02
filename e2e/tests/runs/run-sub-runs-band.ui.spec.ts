// SPDX-License-Identifier: Apache-2.0

/**
 * The band of the sub-runs that go, at the foot of a run's Journal: it says the title's own number,
 * and comes, unfolds and leaves without moving a line of the thread, measured in a real browser.
 */

import type { Locator, Page, Route } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, runRest } from "../../helpers/addresses.ts";
import {
  assistantText,
  mockRunTranscript,
  toolCallEntry,
  userEntry,
} from "../../helpers/chat-transcript.ts";
import { stubRunTree, textMessage } from "../../helpers/run-tree.ts";

const LINES = Array.from({ length: 40 }, (_, i) => `Ligne ${i + 1} du compte rendu.`);

/** The organization's stream, held open: `tell` ends it on one frame, and the page opens it again. */
async function holdStream(page: Page) {
  const open: Route[] = [];
  await page.route("**/api/orgs/*/realtime?*", (route) => void open.push(route));
  return async (frame: object) => {
    await expect.poll(() => open.length).toBeGreaterThan(0);
    await open.pop()!.fulfill({
      headers: { "content-type": "text/event-stream" },
      body: `event: run_update\ndata: ${JSON.stringify(frame)}\n\n`,
    });
  };
}

/** The agent of the run, which the message box reads: it takes a text and nothing else. */
const AGENT = {
  id: "@acme/veille",
  display_name: "Veille concurrentielle",
  home_writable: true,
  dependencies: { skills: [], integrations: [] },
  message: { required: false, attachments: false },
  input: {
    schema: { type: "object", properties: {} },
    values: {},
    locked_fields: [],
    in_force: { values: {}, sources: {} },
    organization: { values: {} },
  },
};

const y = async (of: Locator) => (await of.boundingBox())!.y;

// Beside the panel, the title's own pill goes to a second row once it says how many go.
const DESK = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 844 };

for (const { writes, format } of [
  { writes: true, format: DESK },
  { writes: false, format: DESK },
  { writes: true, format: PHONE },
]) {
  const where = writes ? "over the message box" : "alone at the foot";
  test(`the band of the running sub-runs moves nothing, ${where}, ${format.width}px`, async ({
    authedPage: page,
    browserCtx,
  }) => {
    await page.setViewportSize(format);
    const { orgId, defaultSpaceId } = browserCtx.org;
    const { studio } = addressesOf(browserCtx.org);
    const tell = await holdStream(page);
    const { runs, treeReads } = await stubRunTree(page, defaultSpaceId, {
      status: "running",
      started_at: new Date(Date.now() - 300_000).toISOString(),
      completed_at: null,
      duration: null,
      can_message: writes,
      message: textMessage("Compare les fournisseurs"),
    });
    if (writes) {
      await page.route(/\/api\/packages\/agents\/@acme\/veille(?:\?|$)/, (route) =>
        route.fulfill({ json: AGENT }),
      );
    }
    await mockRunTranscript(page, "veille", [
      userEntry(1, "Compare les fournisseurs"),
      assistantText(2, LINES.join("\n\n")),
      toolCallEntry(3, { id: "c1", name: "take_note", arguments: {} }),
    ]);
    /** Changes the status of sub-runs, and says it as the platform does. */
    const move = async (status: "running" | "success", ...ids: string[]) => {
      for (const run of runs) {
        if (!ids.includes(run.id!)) continue;
        Object.assign(run, { status, started_at: new Date(Date.now() - 120_000).toISOString() });
      }
      await tell({
        operation: "UPDATE",
        id: ids[0],
        packageId: `@acme/${ids[0]}`,
        status,
        userId: null,
        endUserId: null,
        orgId,
        spaceId: defaultSpaceId,
        scheduleId: null,
        rootRunId: "veille",
        previousResponseId: null,
        exchangeId: null,
        error: null,
        modelError: null,
        startedAt: null,
        completedAt: null,
        duration: null,
      });
    };

    await page.goto(studio(runRest("@acme/veille", "veille")));
    const thread = page.getByRole("main").getByRole("log");
    const band = page.getByTestId("running-sub-runs");
    const box = page.getByTestId("exchange-message");
    const lastLine = thread.getByText("Ligne 40 du compte rendu.", { exact: true });
    await expect(lastLine).toBeInViewport();
    await expect(box).toHaveCount(writes ? 1 : 0);
    // Its sub-runs are read, and none is running.
    await expect.poll(() => treeReads).toContain("veille");
    await expect(band).toHaveCount(0);

    // At the thread's end, then higher up: a line stays where it is read.
    for (const [read, scrolled] of [
      [lastLine, 0],
      [thread.getByText("Ligne 20 du compte rendu.", { exact: true }), 700],
    ] as const) {
      if (scrolled) {
        await thread.hover();
        await page.mouse.wheel(0, -scrolled);
      }
      await expect(read).toBeInViewport();
      await expect
        .poll(async () => {
          const at = await y(read);
          await page.waitForTimeout(100);
          return (await y(read)) - at;
        })
        .toBe(0);
      const before = await y(read);
      /** Within the fraction of a pixel a scroll offset is rounded by. */
      const stands = async () => expect(Math.abs((await y(read)) - before)).toBeLessThan(1);

      await move("running", "rapport", "fiche");
      await expect(band).toContainText("2 sous-runs en cours");
      await stands();

      const banded = (await band.boundingBox())!;
      const end = writes ? (await box.boundingBox())!.y : page.viewportSize()!.height;
      expect(Math.abs(banded.y + banded.height - end)).toBeLessThanOrEqual(1);
      // Nothing of the last line is under it.
      if (!scrolled) {
        const line = (await lastLine.boundingBox())!;
        expect(line.y + line.height).toBeLessThanOrEqual(banded.y);
      }

      await move("success", "rapport");
      await expect(band).toContainText("1 sous-run en cours");
      await band.getByRole("button", { name: "Détails" }).click();
      await expect(band.getByText("Fiche fournisseur").first()).toBeVisible();
      await stands();

      await move("success", "fiche");
      await expect(band).toHaveCount(0);
      await stands();
    }
  });
}
