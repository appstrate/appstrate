// SPDX-License-Identifier: Apache-2.0

/**
 * A new conversation changes recipient, on the line « À : » of its box: what is written follows, and
 * a file goes up once per space, by the word of its person. Saved agents, a local model and the
 * platform between them.
 */

import type { Page, Request } from "@playwright/test";
import { expect, test } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, type Addresses } from "../../helpers/addresses.ts";
import type { ApiClient } from "../../helpers/api-client.ts";
import { withLocalChatModel } from "../../helpers/chat-model.ts";
import { createAgentWithInputSchema, createOrg, createSpace } from "../../helpers/seed.ts";

type Org = Awaited<ReturnType<typeof createOrg>>;

const CONTRACT = {
  name: "contrat.txt",
  mimeType: "text/plain",
  buffer: Buffer.from("Contrat Dupont"),
};

/**
 * « Lecteur » takes files, in the personal space alone; « Courrier » a text only and « Juriste »
 * files again, both in the space « Droit » and, as its person may use them there, in the personal one.
 */
async function seed(apiClient: ApiClient, org: Org) {
  const { data } = (await (await apiClient.get("/spaces")).json()) as {
    data: { id: string; personal: boolean; access: string }[];
  };
  const personal = data.find((space) => space.personal && space.access === "member")!.id;
  const law = (await createSpace(apiClient, "Droit")).id;
  const add = (spaceId: string, name: string, attachments: boolean) =>
    createAgentWithInputSchema(
      apiClient.withSpace(spaceId),
      `@${org.orgSlug}`,
      name.toLowerCase(),
      {},
      { displayName: name, message: { attachments } },
    );
  await add(personal, "Lecteur", true);
  await add(law, "Courrier", false);
  await add(law, "Juriste", true);
  return { personal, law };
}

/** Runs `run` with a default model that answers every message. */
const withModel = (apiClient: ApiClient, run: () => Promise<void>) =>
  withLocalChatModel(
    apiClient,
    { modelId: "local-replies", input: ["text"], reply: () => "Bien reçu." },
    async ({ presetId }) => {
      const set = await apiClient.put("/models/default", { modelId: presetId });
      expect(set.ok(), await set.text()).toBe(true);
      await run();
    },
  );

/** The space each upload the page asks for goes to, in order. */
function uploadsOf(page: Page) {
  const spaces: (string | undefined)[] = [];
  page.on("request", (request: Request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/uploads") {
      spaces.push(request.headers()["x-space-id"]);
    }
  });
  return spaces;
}

const line = (page: Page, name = "") =>
  page.getByRole("button", { name: new RegExp(`^À : ${name}`) });
const field = (page: Page) => page.getByRole("main").getByRole("textbox", { name: /^Message/ });
const send = (page: Page) => page.getByRole("button", { name: "Envoyer", exact: true });
const files = (page: Page) => page.getByTestId("message-file");
const add = (page: Page) => page.getByRole("button", { name: /^Ajouter dans / });
const step = (page: Page) => page.getByRole("dialog", { name: /dans quel espace/ });
const discussIn = async (page: Page, space: string) => {
  await step(page).getByRole("radio", { name: space }).click();
  await step(page).getByRole("button", { name: "Discuter", exact: true }).click();
  await expect(step(page)).toHaveCount(0);
};
/** `space`: the one asked for, of an agent offered in several. */
async function choose(page: Page, name: string, space?: string) {
  await line(page).click();
  await page.getByRole("option", { name }).click();
  if (space) await discussIn(page, space);
  await expect(line(page, name)).toBeVisible();
}
async function attach(page: Page) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Joindre des fichiers", exact: true }).click();
  await (await chooser).setFiles(CONTRACT);
}

test("a text and a file go from the assistant to three agents and back, uploaded once per space", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const { personal, law } = await seed(apiClient, org);
  const uploads = uploadsOf(page);
  const text = "Relis ce contrat.\n\nDis-moi ce qui a changé.";
  await withModel(apiClient, async () => {
    await page.goto(addressesOf(org).chat(ALL_SPACES));
    await field(page).fill(text);
    await attach(page);
    await expect(files(page)).toHaveCount(1);
    await expect(send(page)).toBeEnabled();

    // Its space is the assistant's own: the file is there.
    await choose(page, "Lecteur");
    await expect(field(page)).toHaveValue(text);
    await expect(files(page)).toContainText(CONTRACT.name);
    await expect(add(page)).toHaveCount(0);
    await expect(send(page)).toBeEnabled();

    await choose(page, "Courrier", "Droit");
    await expect(field(page)).toHaveValue(text);
    await expect(files(page)).toContainText(CONTRACT.name);
    await expect(page.getByText("Un fichier ne peut pas être joint")).toBeVisible();
    await expect(send(page)).toBeDisabled();

    await choose(page, "Juriste", "Droit");
    await expect(page.getByText("Un fichier n’est pas encore dans Droit")).toBeVisible();
    await expect(send(page)).toBeDisabled();
    await add(page).click();
    await expect(send(page)).toBeEnabled();

    await choose(page, "Mon assistant");
    await expect(add(page)).toHaveCount(0);
    await expect(files(page)).toHaveCount(1);
    await send(page).click();
    await expect(page.getByText("Bien reçu.")).toBeVisible();
    await expect(page.getByText("Dis-moi ce qui a changé.")).toBeVisible();
    await expect(page.getByRole("main").getByText(CONTRACT.name)).toBeVisible();
    await expect(files(page)).toHaveCount(0);
    expect(uploads).toEqual([personal, law]);

    // The next new conversation starts empty.
    await page.goto(addressesOf(org).chat(ALL_SPACES));
    await expect(field(page)).toHaveText("");
  });
});

test("an upload under way ends where it was going, and the agent of another space gets its own", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const { personal, law } = await seed(apiClient, org);
  const uploads = uploadsOf(page);
  const stored = Promise.withResolvers<void>();
  let held = 0;
  await page.route("**/api/uploads/**", async (route) => {
    held += 1;
    if (held === 1) await stored.promise;
    await route.continue();
  });
  await withModel(apiClient, async () => {
    await page.goto(addressesOf(org).chat(ALL_SPACES));
    await field(page).fill("Relis ce contrat.");
    await attach(page);
    await expect.poll(() => held).toBe(1);

    await choose(page, "Juriste", "Droit");
    await expect(add(page)).toBeVisible();
    stored.resolve();
    await expect(send(page)).toBeDisabled();
    expect(uploads).toEqual([personal]);

    // « Nouvelle conversation » is for the assistant, with what is written: the upload serves there.
    await page.getByRole("button", { name: "Nouvelle conversation", exact: true }).click();
    await expect(line(page, "Mon assistant")).toBeVisible();
    await expect(field(page)).toHaveText("Relis ce contrat.");
    await expect(send(page)).toBeEnabled();
    await choose(page, "Juriste", "Droit");
    await add(page).click();
    await expect(send(page)).toBeEnabled();
    await send(page).click();
    await expect(page).toHaveURL(/\/chat\/chs_[0-9a-f]{32}$/);
    await expect(page.getByRole("article")).toContainText("Bien reçu.");
    expect(uploads).toEqual([personal, law]);

    const { data } = await (await apiClient.withSpace(law).get("/runs")).json();
    expect(data.map(({ message }: { message: unknown }) => message)).toEqual([
      { text: "Relis ce contrat.", files: [expect.objectContaining({ name: CONTRACT.name })] },
    ]);
  });
});

test.describe("the focus of who changes recipient", () => {
  async function open(page: Page, apiClient: ApiClient, org: Org) {
    await seed(apiClient, org);
    await page.goto(addressesOf(org).chat(ALL_SPACES));
    await expect(line(page, "Mon assistant")).toBeVisible();
  }

  test("goes to the field, after the text, all by the keyboard", async ({
    authedPage: page,
    apiClient,
    browserCtx: { org },
  }) => {
    await open(page, apiClient, org);
    await expect(field(page)).toBeFocused();
    await page.keyboard.type("Bonjour");

    await line(page).focus();
    await page.keyboard.press("Enter");
    const search = page.getByPlaceholder("Rechercher un agent…", { exact: true });
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(search).toHaveCount(0);
    await expect(line(page)).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(search).toBeFocused();
    // The assistant is marked; « Courrier », then « Juriste », then « Lecteur ».
    for (let row = 0; row < 3; row += 1) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(line(page, "Lecteur")).toBeVisible();
    await expect(field(page)).toBeFocused();
    await page.keyboard.type(" à tous");
    await expect(field(page)).toHaveValue("Bonjour à tous");

    // Through the step that asks for the space, too.
    await line(page).click();
    await expect(search).toBeFocused();
    await page.keyboard.type("courr");
    await page.keyboard.press("Enter");
    await discussIn(page, "Droit");
    await expect(line(page, "Courrier")).toBeVisible();
    await expect(field(page)).toBeFocused();

    await choose(page, "Mon assistant");
    await expect(field(page)).toBeFocused();
    await page.keyboard.type(" !");
    await expect(field(page)).toHaveText("Bonjour à tous !");
  });

  test.describe("on a phone", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 812 } });

    test("stays on the line: no keyboard comes up", async ({
      authedPage: page,
      apiClient,
      browserCtx: { org },
    }) => {
      await open(page, apiClient, org);
      await expect(field(page)).not.toBeFocused();
      await choose(page, "Juriste", "Droit");
      await expect(line(page)).toBeFocused();
      await choose(page, "Mon assistant");
      await expect(line(page)).toBeFocused();
    });
  });
});

test("a request prepared elsewhere is put in the box once, and again after a reload", async ({
  authedPage: page,
  browserCtx: { org },
}) => {
  const at: Addresses = addressesOf(org);
  await page.goto(at.studio());
  await page.getByRole("button", { name: "Demander à l’IA", exact: true }).click();
  await page.getByRole("button", { name: /^Utiliser le Chat Appstrate/ }).click();
  const prepared = /^Aide-moi à créer, exécuter ou superviser mes agents/;
  await expect(field(page)).toHaveText(prepared);
  await field(page).fill("Aide-moi.");

  await page.goBack();
  await expect(field(page)).toHaveCount(0);
  await page.goForward();
  await expect(field(page)).toHaveText("Aide-moi.");

  await page.reload();
  await expect(field(page)).toHaveText(prepared);
});
