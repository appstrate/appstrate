// SPDX-License-Identifier: Apache-2.0

/**
 * The message of a launch, in the dialogs that ask for one: written and sent as everywhere, kept until
 * a launch is accepted, and given back by « Relancer ». The files of its fields, in its box too.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, atPath, packageRest, runRest } from "../../helpers/addresses.ts";
import type { ApiClient } from "../../helpers/api-client.ts";
import { mockRunTranscript, userEntry } from "../../helpers/chat-transcript.ts";
import { seedModel } from "../../helpers/models.ts";
import { exchangeRuns, stubRunTree } from "../../helpers/run-tree.ts";
import { createAgentWithInputSchema } from "../../helpers/seed.ts";
import { steady } from "../../helpers/steady.ts";

type Org = Parameters<typeof addressesOf>[0];

const LAUNCHED = "run_launched";
const note = {
  name: "contrat.txt",
  mimeType: "text/plain",
  buffer: Buffer.from("Contrat Dupont"),
};

/** A field that needs two files, and what a launch gives it. */
const PIECES = {
  pieces: {
    type: "array",
    title: "Pièces",
    minItems: 2,
    items: { type: "string", format: "uri", contentMediaType: "text/plain" },
  },
};
const TWO_FILES = { pieces: Array(2).fill(expect.stringMatching(/^upload:\/\//)) };

/** An agent that needs `fields` and a message, the dialog it is launched from, and what that sends. */
async function launchable(
  page: Page,
  apiClient: ApiClient,
  org: Org,
  fields: Record<string, object> = { sujet: { type: "string", title: "Sujet" } },
  takesMessage = true,
) {
  await seedModel(apiClient);
  const { id } = await createAgentWithInputSchema(
    apiClient,
    `@${org.orgSlug}`,
    "contrats",
    fields,
    {
      displayName: "Contrats",
      required: Object.keys(fields),
      ...(takesMessage && { message: { required: true, attachments: true } }),
    },
  );
  const sent: { message?: { text?: string; files?: string[] }; input?: object }[] = [];
  let refusals = 0;
  await page.route(
    (url) => url.pathname === `/api/agents/${id}/run`,
    (route) => {
      sent.push(route.request().postDataJSON());
      return refusals-- > 0
        ? route.fulfill({
            status: 429,
            contentType: "application/problem+json",
            json: { type: "about:blank", title: "Too many", status: 429, code: "rate_limited" },
          })
        : route.fulfill({ status: 201, json: { id: LAUNCHED, warnings: [] } });
    },
  );
  const dialog = page.getByRole("dialog");
  return {
    id,
    sent,
    refuseOnce: () => (refusals = 1),
    dialog,
    message: dialog.getByRole("textbox", { name: "Message à Contrats", exact: true }),
    subject: dialog.getByRole("textbox", { name: /^Sujet/ }),
    file: dialog.getByTestId("message-file"),
    launch: dialog.getByRole("button", { name: "Lancer", exact: true }),
    open: () => page.getByRole("button", { name: "Lancer", exact: true }).first().click(),
    attach: async () => {
      const chooser = page.waitForEvent("filechooser");
      await dialog.getByRole("button", { name: "Joindre des fichiers" }).click();
      await (await chooser).setFiles(note);
    },
  };
}

test("a launch leaves with a text and a file, and keeps everything when it is refused", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const at = addressesOf(org);
  const agent = await launchable(page, apiClient, org);
  const { dialog, message, subject, file, launch } = agent;
  await page.goto(at.studio(packageRest("agent", agent.id)));
  await agent.open();
  await expect(message).toBeFocused();
  await expect(launch).toBeDisabled();
  await page.keyboard.type("Compare avec le contrat joint");
  await agent.attach();
  await expect(file).toContainText("contrat.txt");
  await expect(launch).toBeEnabled();

  // What its fields lack is said on them, whichever way it is launched.
  await message.press("Enter");
  await expect(subject).toBeFocused();
  await expect(dialog.getByText("Ce champ est requis.")).toBeVisible();
  expect(agent.sent).toEqual([]);

  agent.refuseOnce();
  await subject.fill("Échéances");
  await launch.click();
  await expect(page.getByText(/Trop de requêtes/).first()).toBeVisible();
  await expect(message).toHaveValue("Compare avec le contrat joint");
  await expect(subject).toHaveValue("Échéances");
  await expect(file).toContainText("contrat.txt");

  await subject.press("ControlOrMeta+Enter");
  await expect(page).toHaveURL(atPath(at.studio(runRest(agent.id, LAUNCHED))));
  await expect(dialog).toHaveCount(0);
  expect(agent.sent).toHaveLength(2);
  expect(agent.sent[1]).toEqual({
    message: {
      text: "Compare avec le contrat joint",
      files: [expect.stringMatching(/^upload:\/\//)],
    },
    input: { sujet: "Échéances" },
  });
  expect(agent.sent[0]).toEqual(agent.sent[1]);

  await page.goBack();
  await agent.open();
  await expect(message).toHaveValue("");
  await expect(file).toHaveCount(0);
});

test("what is written for a launch is there again, in « Lancer avec options… » too", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const agent = await launchable(page, apiClient, org);
  const { dialog, message, file } = agent;
  await page.goto(addressesOf(org).studio(packageRest("agent", agent.id)));
  await agent.open();
  await message.fill("Compare");
  await agent.attach();
  await expect(file).toContainText("contrat.txt");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "Actions", exact: true }).first().click();
  await page.getByRole("menuitem", { name: "Lancer avec options…" }).click();
  await expect(message).toBeFocused();
  await expect(message).toHaveValue("Compare");
  await expect(file).toContainText("contrat.txt");
  await message.fill("Compare les deux");
  await dialog.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await agent.open();
  await expect(message).toHaveValue("Compare les deux");
  await expect(file).toContainText("contrat.txt");
});

test("« Relancer » opens on the message of its run, its file with it, and sends what changed", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const agent = await launchable(page, apiClient, org);
  const { dialog, message, file, launch } = agent;
  const stored = { uri: "appfile://file_contrat", name: "contrat.txt", mime_type: "text/plain" };
  const { runs } = await stubRunTree(page, org.defaultSpaceId);
  runs.push(
    ...exchangeRuns({ spaceId: org.defaultSpaceId, agent_name: "Contrats", packageId: agent.id }, [
      {
        id: "premier",
        message: { text: "Compare", files: [{ ...stored, size: 2048 }] },
        input: { sujet: "Échéances" },
        version_ref: "0.1.0",
      },
    ]),
  );
  await mockRunTranscript(page, "premier", [userEntry(1, "Compare")]);
  await page.goto(addressesOf(org).studio(runRest(agent.id, "premier")));
  const again = page.getByRole("button", { name: "Relancer", exact: true });
  await again.click();
  await expect(message).toHaveValue("Compare");
  await expect(message).toBeFocused();
  await expect(file).toContainText("contrat.txt");
  await expect(file).toContainText("2,0 Ko");
  await message.fill("Autre chose");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Closed, it keeps what was written; emptied, it is the run's again.
  await again.click();
  await expect(message).toHaveValue("Autre chose");
  await expect(file).toContainText("contrat.txt");
  await message.fill("");
  await dialog.getByRole("button", { name: /^Retirer contrat\.txt/ }).click();
  await dialog.getByRole("button", { name: "Annuler", exact: true }).click();
  await again.click();
  await expect(message).toHaveValue("Compare");
  await message.fill("Compare de nouveau");
  await launch.click();
  await expect.poll(() => agent.sent).toHaveLength(1);
  expect(agent.sent[0]).toEqual({
    rerun_from: "premier",
    message: { text: "Compare de nouveau", files: [stored.uri] },
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test("the dialog opens without its keyboard, and Enter sends", async ({
    authedPage: page,
    apiClient,
    browserCtx: { org },
  }) => {
    const at = addressesOf(org);
    const agent = await launchable(page, apiClient, org);
    await page.goto(at.studio(packageRest("agent", agent.id)));
    await agent.open();
    await expect(agent.message).toBeVisible();
    await expect(agent.dialog).toBeFocused();
    await agent.subject.fill("Échéances");
    await agent.message.fill("Compare");
    await agent.message.press("Enter");
    await expect(page).toHaveURL(atPath(at.studio(runRest(agent.id, LAUNCHED))));
    expect(agent.sent).toEqual([{ message: { text: "Compare" }, input: { sujet: "Échéances" } }]);
  });
});

test("a file its fields lack takes the focus, and says which field it is", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const agent = await launchable(page, apiClient, org, PIECES, false);
  const { dialog, launch } = agent;
  await page.goto(addressesOf(org).studio(packageRest("agent", agent.id)));
  await agent.open();
  await launch.click();

  const pieces = dialog.getByRole("button", { name: "Pièces * + Ajouter un fichier", exact: true });
  await expect(pieces).toBeFocused();
  await expect(pieces).toHaveAccessibleDescription(/Ce champ est requis\./);

  let chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await chooser).setFiles(note);
  await expect(dialog.getByText("contrat.txt", { exact: true })).toBeVisible();
  // It is there from its choice, and holds the launch until it is up.
  await expect(pieces).toBeEnabled();
  // The button that adds one stands for the field once it holds some.
  await launch.click();
  await expect(pieces).toBeFocused();
  await expect(pieces).toHaveText("+ Ajouter un fichier");
  await expect(pieces).toHaveAccessibleDescription("Ajoutez au moins 2 éléments.");

  chooser = page.waitForEvent("filechooser");
  await dialog.getByText("Pièces *", { exact: true }).click();
  await (await chooser).setFiles({ ...note, name: "avenant.txt" });
  await expect(dialog.getByText("avenant.txt", { exact: true })).toBeVisible();
  await expect(pieces).toBeEnabled();
  await launch.click();
  await expect(page).toHaveURL(atPath(addressesOf(org).studio(runRest(agent.id, LAUNCHED))));
  expect(agent.sent).toEqual([{ input: TWO_FILES }]);
});

test("with a message, its box says the files a field lacks, and takes them under its name", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const agent = await launchable(page, apiClient, org, PIECES);
  const { dialog, message, launch } = agent;
  const lacks = dialog.getByText("À remplir : Pièces (2 fichiers minimum).", { exact: true });
  const pieces = dialog.getByRole("group", { name: "Pièces", exact: true });
  const choose = async (name: string) => {
    await dialog.getByRole("button", { name: "Joindre des fichiers" }).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: /^Pièces/ }).click();
    await (await chooser).setFiles({ ...note, name });
    await expect(pieces).toContainText(name);
  };
  await page.goto(addressesOf(org).studio(packageRest("agent", agent.id)));
  await agent.open();
  await message.fill("Compare");
  await expect(lacks).toBeVisible();

  await choose("contrat.txt");
  await expect(lacks).toBeVisible();
  await expect(launch).toBeDisabled();
  await choose("avenant.txt");
  await expect(lacks).toHaveCount(0);
  await expect(launch).toBeEnabled();
  await message.press("Enter");
  await expect(page).toHaveURL(atPath(addressesOf(org).studio(runRest(agent.id, LAUNCHED))));
  expect(agent.sent).toEqual([{ message: { text: "Compare" }, input: TWO_FILES }]);
});

test("the box stays in its place when the code of the form arrives", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  const code = Promise.withResolvers<void>();
  await page.route(/assets\/schema-form-.*\.js/, async (route) => {
    await code.promise;
    await route.continue();
  });
  const agent = await launchable(page, apiClient, org);
  const attach = agent.dialog.getByRole("button", { name: "Joindre des fichiers" });
  const place = async () => (await attach.boundingBox())!;
  await page.goto(addressesOf(org).studio(packageRest("agent", agent.id)));
  await agent.open();
  const before = await steady(page, place);
  await expect(agent.subject).toHaveCount(0);

  code.resolve();
  await agent.subject.fill("Échéances");
  const after = await place();
  expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThanOrEqual(1);
});
