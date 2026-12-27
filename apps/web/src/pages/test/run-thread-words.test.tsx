// SPDX-License-Identifier: Apache-2.0

/**
 * A question reaching a page already open replaces nothing that is on screen: the words it is drawn
 * with are loaded with the page's. Alone in its file, and to be run alone: any other test that loads
 * the `chat` words hides the defect.
 */

import { expect, it } from "bun:test";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { message, runPage } = await import("../../test/run-page.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const { view } = runPage(container);

it("draws a question that arrives without taking the page back to its skeleton", async () => {
  const questions = [{ question: "Quel format ?", choices: [{ label: "PDF" }, { label: "Word" }] }];
  const run = message(1, null, { status: "running", message_field: null, input: null });
  // Opened on another tab: the Journal and its words are drawn for the first time with the question.
  const page = await view([run], { transcripts: { run_1: [] }, rest: "" });
  const opening = page.waits();
  await page.moves(() =>
    Object.assign(run, {
      status: "input_required",
      question: {
        asked: { call_id: "c1", questions },
        answer: null,
        awaiting: "user",
        can_answer: true,
        can_abandon: true,
      },
    }),
  );
  await page.press("Répondre");
  await page.settle();
  expect(page.waits()).toBe(opening);
  expect(page.address()).toBe("PUSH run_1#journal");
  expect(page.said()).toContain("Quel format ?");
  expect(page.names()).toContain("Passer");
});
