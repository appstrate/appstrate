// SPDX-License-Identifier: Apache-2.0

/**
 * The agent page in « Tous les espaces » (`/o/<org>/s/all/agents/@scope/name`) acts in the space
 * the reader picks at the click, never in a remembered one. The case that hid a bug: the reader's
 * last space is a THIRD space where the agent is not placed, so the page reads the package in a
 * space that holds it while the address stays under `all`, then « Lancer » is a plain button that
 * opens a step offering the spaces it runs in (the reader's personal space too), and the space
 * picked is the one both the detail read made before entering it and the launch name in
 * `X-Space-Id`. With a space in the address, « Lancer » runs there at once.
 *
 * The org gets a model so « Lancer » is not held back; the launch is asserted on its request, not
 * on the run, which fails in the background (no provider is reached).
 */

import type { Page, Request } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import {
  activatePackageInSpace,
  createAgent,
  createAgentWithInputSchema,
  createSpace,
} from "../../helpers/seed.ts";
import { addressesOf, atPath, packageRest } from "../../helpers/addresses.ts";
import { seedModel } from "../../helpers/models.ts";

const spaceOf = (request: Request) => request.headers()["x-space-id"];
const pathOf = (request: Request) => decodeURIComponent(new URL(request.url()).pathname);

/** Every request the page sends to `path` with `method`, in order. */
function recordRequests(page: Page, method: string, path: string): Request[] {
  const seen: Request[] = [];
  page.on("request", (request) => {
    if (request.method() === method && pathOf(request) === path) seen.push(request);
  });
  return seen;
}

test("in « Tous les espaces », « Lancer » launches in the space chosen in its step, read from there", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `across-${Date.now().toString(36)}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  // Authored in Alpha (its home, active there), activated in Beta; never placed in Default.
  await createAgent(apiClient.withSpace(alpha.id), scope, name);
  await activatePackageInSpace(orgOnlyClient, beta.id, `${scope}/${name}`);
  await seedModel(apiClient);

  const detailPath = `/api/packages/agents/${scope}/${name}`;
  const launchPath = `/api/agents/${scope}/${name}/run`;

  const at = addressesOf(browserCtx.org);
  const agentPage = at.all(packageRest("agent", `${scope}/${name}`));
  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    // The reader's last single space is Default, where the agent is not placed.
    await page.goto(at.studio());
    await expect(page).toHaveURL(atPath(at.studio()));
    const detailReads = recordRequests(page, "GET", detailPath);
    const launches = recordRequests(page, "POST", launchPath);

    const loaded = page.waitForResponse(
      (response) => response.ok() && pathOf(response.request()) === detailPath,
    );
    await page.goto(agentPage);
    // It reads the package in a space that holds it; the address stays under `all`.
    await expect(page).toHaveURL(atPath(agentPage));
    await expect(page.getByText(`Test Agent ${name}`, { exact: true }).first()).toBeVisible();
    // The header shows the tiles of the spaces it runs in after its name, one image that names them.
    const trail = page.getByRole("navigation", { name: "Fil d'Ariane" });
    await expect(
      trail.getByRole("img", { name: `Actif dans ${alpha.name}, Mon espace, ${beta.name}` }),
    ).toBeVisible();
    // The overview names its home, then behind the count the reader's personal space (it reaches
    // what reaches their team spaces) and Beta.
    await expect(
      page.getByRole("img", { name: `Actif aussi dans Mon espace, ${beta.name}` }),
    ).toBeVisible();

    // « Lancer » is a plain button: no space is chosen beside it, the step asks at the click.
    await expect(page.getByRole("button", { name: /^Espace : / })).toHaveCount(0);
    await page.getByRole("button", { name: "Lancer", exact: true }).click();
    const step = page.getByRole("dialog", { name: /dans quel espace/ });
    await expect(step).toBeVisible();
    const entries = step.getByRole("radiogroup", { name: "Espace" }).getByRole("radio");
    await expect(entries).toHaveCount(3);
    await expect(entries.and(step.getByRole("radio", { name: "Mon espace" }))).toHaveCount(1);
    // On the agent's own page, the preselection is its home, Alpha.
    await expect(step.getByRole("radio", { name: alpha.name })).toBeChecked();
    await expect(step.getByRole("radio", { name: beta.name })).toHaveCount(1);
    expect(launches).toHaveLength(0);

    // The page read it in one of the team spaces; pick the OTHER, so the page must read it there
    // before launching.
    const entered = spaceOf((await loaded).request());
    expect([alpha.id, beta.id]).toContain(entered);
    const target = entered === beta.id ? alpha : beta;
    const readsBefore = detailReads.length;
    await step.getByRole("radio", { name: target.name }).click();
    expect(launches).toHaveLength(0);
    const launched = page.waitForRequest(
      (request) => request.method() === "POST" && pathOf(request) === launchPath,
    );
    await step.getByRole("button", { name: "Lancer", exact: true }).click();
    const launch = await launched;
    expect(spaceOf(launch)).toBe(target.id);
    expect(launches).toHaveLength(1);

    // The detail read made on the way, before entering the target, read the target's agent.
    const readOnTheWay = detailReads.slice(readsBefore);
    expect(readOnTheWay.length).toBeGreaterThan(0);
    expect(spaceOf(readOnTheWay[0]!)).toBe(target.id);
  } finally {
    await context.close();
  }
});

test("on the dashboard in « Tous les espaces », a card's « Lancer » asks which space and launches there", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `card-${Date.now().toString(36)}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  await createAgent(apiClient.withSpace(alpha.id), scope, name);
  await activatePackageInSpace(orgOnlyClient, beta.id, `${scope}/${name}`);
  await seedModel(apiClient);
  const launchPath = `/api/agents/${scope}/${name}/run`;

  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    const launches = recordRequests(page, "POST", launchPath);
    await page.goto(addressesOf(browserCtx.org).all());
    await expect(page.getByText(`Test Agent ${name}`, { exact: true }).first()).toBeVisible();
    // The page has no space of its own: no picker in its header.
    await expect(page.getByRole("button", { name: /^Espace : |^Choisir un espace$/ })).toHaveCount(
      0,
    );

    // The card's run opens a step on the spaces the agent runs in, the reader's personal one first.
    const card = page
      .getByRole("heading", { name: `Test Agent ${name}`, exact: true })
      .locator("xpath=ancestor::*[.//button[@aria-label='Lancer']][1]");
    await card.getByRole("button", { name: "Lancer", exact: true }).click();
    const step = page.getByRole("dialog", { name: /dans quel espace/ });
    const entries = step.getByRole("radiogroup", { name: "Espace" }).getByRole("radio");
    await expect(entries).toHaveCount(3);
    await expect(entries.first()).toHaveAccessibleName(/Mon espace/);
    // From a card the personal space is preselected.
    await expect(entries.first()).toBeChecked();
    expect(launches).toHaveLength(0);

    const launched = page.waitForRequest(
      (request) => request.method() === "POST" && pathOf(request) === launchPath,
    );
    await step.getByRole("radio", { name: beta.name }).click();
    await step.getByRole("button", { name: "Lancer", exact: true }).click();
    expect(spaceOf(await launched)).toBe(beta.id);
    expect(launches).toHaveLength(1);
  } finally {
    await context.close();
  }
});

test("a card's « Lancer » shows the parameters the space chosen gives, and sends none untouched", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `card-form-${Date.now().toString(36)}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  await createAgentWithInputSchema(apiClient.withSpace(alpha.id), scope, name, {
    destinataire: { type: "string", title: "Destinataire" },
  });
  await activatePackageInSpace(orgOnlyClient, beta.id, `${scope}/${name}`);
  for (const [space, destinataire] of [
    [alpha, "compta@acme.test"],
    [beta, "direction@acme.test"],
  ] as const) {
    const settings = { values: { destinataire }, locked_fields: [] };
    const saved = await apiClient
      .withSpace(space.id)
      .put(`/agents/${scope}/${name}/input-settings`, settings);
    expect(saved.status()).toBe(200);
  }
  await seedModel(apiClient);
  const launchPath = `/api/agents/${scope}/${name}/run`;

  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    await page.goto(addressesOf(browserCtx.org).all());
    const card = page
      .getByRole("heading", { name: `Test Agent ${name}`, exact: true })
      .locator("xpath=ancestor::*[.//button[@aria-label='Lancer']][1]");
    await card.getByRole("button", { name: "Lancer", exact: true }).click();
    const step = page.getByRole("dialog", { name: /dans quel espace/ });
    await step.getByRole("radio", { name: beta.name }).click();
    await step.getByRole("button", { name: "Lancer", exact: true }).click();

    const form = page.getByRole("dialog", { name: `Lancer Test Agent ${name}`, exact: true });
    await form.getByRole("button", { name: "Avancé" }).click();
    await expect(form.getByRole("textbox", { name: /^Destinataire/ })).toHaveValue(
      "direction@acme.test",
    );
    const launched = page.waitForRequest(
      (request) => request.method() === "POST" && pathOf(request) === launchPath,
    );
    await form.getByRole("button", { name: "Lancer", exact: true }).click();
    const launch = await launched;
    expect(spaceOf(launch)).toBe(beta.id);
    expect(launch.postDataJSON()).not.toHaveProperty("input");
  } finally {
    await context.close();
  }
});

test("with a space in the address, « Lancer » launches there at once, asking nothing", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `here-${Date.now().toString(36)}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  await createAgent(apiClient.withSpace(alpha.id), scope, name);
  await activatePackageInSpace(orgOnlyClient, beta.id, `${scope}/${name}`);
  await seedModel(apiClient);
  const launchPath = `/api/agents/${scope}/${name}/run`;

  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    await page.goto(
      addressesOf(browserCtx.org).studio(packageRest("agent", `${scope}/${name}`), beta.id),
    );
    await expect(page.getByText(`Test Agent ${name}`, { exact: true }).first()).toBeVisible();
    const launched = page.waitForRequest(
      (request) => request.method() === "POST" && pathOf(request) === launchPath,
    );
    await page.getByRole("button", { name: "Lancer", exact: true }).click();
    expect(spaceOf(await launched)).toBe(beta.id);
    await expect(page.getByRole("menu")).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("a disabled agent opens from its direct URL with its administrator's overview", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const home = await createSpace(orgOnlyClient, "Agent home");
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = "disabled-agent";
  await createAgent(apiClient.withSpace(home.id), scope, name);
  expect((await orgOnlyClient.delete(`/spaces/${home.id}/packages/${scope}/${name}`)).ok()).toBe(
    true,
  );
  const ctx = await createAuthedContext(browser, browserCtx.auth);
  try {
    const page = await ctx.newPage();
    await page.goto(
      `${addressesOf(browserCtx.org).all(packageRest("agent", `${scope}/${name}`))}#overview`,
    );
    await expect(page.getByText(`Test Agent ${name}`, { exact: true }).first()).toBeVisible();
    await page.getByRole("tab", { name: "Aperçu", exact: true }).click();
    await expect(page.getByText("Dernier run", { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/Votre rôle \(.*\).* permet de lancer cet agent/)).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});
