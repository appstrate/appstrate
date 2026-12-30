// SPDX-License-Identifier: Apache-2.0

/**
 * The runs list as roots that unfold, the way from a filter to the sub-runs it also matches, and one
 * line per run of an exchange, which says the run it continues;
 * then the sub-runs on the page of the run that launched them, in its tree and in its Journal.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, runRest } from "../../helpers/addresses.ts";
import {
  assistantText,
  mockRunTranscript,
  toolCallEntry,
  userEntry,
  type TranscriptEntry,
} from "../../helpers/chat-transcript.ts";
import { exchangeRuns, stubRunTree, textMessage } from "../../helpers/run-tree.ts";

/**
 * Nothing of a text is cut by the box holding it, `within` included. Tried again while the page
 * settles: two boxes are read one after the other.
 */
async function expectWhole(text: Locator, within: Locator) {
  await expect(text).toBeVisible();
  await expect(async () => {
    const outer = (await within.boundingBox())!;
    const inner = (await text.boundingBox())!;
    expect(inner.x).toBeGreaterThanOrEqual(outer.x);
    expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
    // An inline text has no box to be cut by: it reads 0 for both.
    const hidden = await text.evaluate((el) => [
      el.clientWidth && el.scrollWidth - el.clientWidth,
      el.clientHeight && el.scrollHeight - el.clientHeight,
    ]);
    expect(Math.max(...hidden)).toBeLessThanOrEqual(0);
  }).toPass({ timeout: 5_000 });
}

test("roots unfold with the keyboard, and a filter leads to the sub-runs it matches", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { treeReads } = await stubRunTree(page, browserCtx.org.defaultSpaceId);
  await page.goto(addressesOf(browserCtx.org).studio("runs"));

  const table = page.getByRole("table", { name: "Liste des runs" });
  const run = (name: string) => table.getByRole("link", { name, exact: true });
  await expect(run("Run #42 (Veille concurrentielle), 3 sous-runs, 1 échec")).toBeVisible();
  await expect(run("Run #64 (Brouillon de réponse)")).toBeVisible();
  await expect(table.getByText("Rapport comparatif")).toHaveCount(0);
  expect(treeReads).toEqual([]);

  const root = page.getByRole("button", { name: "Sous-runs de Veille concurrentielle #42" });
  await root.focus();
  await page.keyboard.press("Enter");
  await expect(root).toHaveAttribute("aria-expanded", "true");
  await expect(run("Run #16 (Rapport comparatif), sous-run de niveau 1, 1 sous-run")).toBeVisible();
  await expect(run("Run #119 (Recherche web), sous-run de niveau 1")).toBeVisible();

  // From the root's button, Tab crosses the row's link to the next row's button.
  const middle = page.getByRole("button", { name: "Sous-runs de Rapport comparatif #16" });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(middle).toBeFocused();
  await page.keyboard.press("Space");
  await expect(run("Fiche fournisseur, sous-run de niveau 2")).toBeVisible();
  expect(treeReads).toEqual(["veille"]);

  await page.getByRole("button", { name: /^Filtres/ }).click();
  await page.getByRole("button", { name: /^Statut/ }).click();
  await page.getByRole("option", { name: "échoué", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(run("Run #64 (Brouillon de réponse)")).toBeVisible();
  await expect(run("Run #42 (Veille concurrentielle), 3 sous-runs, 1 échec")).toHaveCount(0);
  await expect(page.getByText("1 sous-run correspond aussi.")).toBeVisible();

  await page.getByRole("button", { name: "Les afficher", exact: true }).click();
  const parent = table.getByRole("link", { name: /^Veille concurrentielle #42/ });
  const everyFailure = async () => {
    await expect(run("Run #64 (Brouillon de réponse)")).toBeVisible();
    await expect(run("Run #119 (Recherche web)")).toBeVisible();
    await expect(parent).toHaveAttribute("href", /\/agents\/@acme\/veille\/runs\/veille$/);
    await expect(page.getByRole("button", { name: /^Sous-runs de/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Les afficher", exact: true })).toHaveCount(0);
  };
  await everyFailure();
  await expect(page).toHaveURL(/[?&]level=all(&|$)/);

  await page.reload();
  await everyFailure();
});

test("the filter on what waits for the reader is read whole, in both languages", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  for (const [language, filter, option] of [
    ["fr", "À faire", "En attente de ma réponse"],
    ["en", "To do", "Waiting for my answer"],
  ] as const) {
    expect((await apiClient.patch("/profile", { language })).ok()).toBe(true);
    await page.goto(addressesOf(browserCtx.org).studio("runs"));
    await page.getByRole("button", { name: /^(Filtres|Filters)/ }).click();
    await page.getByRole("button", { name: new RegExp(`^${filter}`) }).click();
    const label = page.getByRole("option", { name: option, exact: true }).getByText(option);
    await expect(label).toBeVisible();
    expect(await label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  }
});

const WRITER = "Assistant de rédaction des comptes rendus de réunion internes";
/** A run and two replies: the first failed, the second launched runs of its own. */
const REPLIED = [
  { id: "premier", runNumber: 51 },
  { id: "deuxieme", runNumber: 52, status: "failed" as const },
  { id: "troisieme", runNumber: 53 },
];

/** {@link REPLIED} beside the runs of `stubRunTree`, each `shared` more. */
async function stubReplies(
  page: Page,
  spaceId: string,
  shared: { metadata?: Record<string, unknown> } = {},
) {
  const { runs } = await stubRunTree(page, spaceId);
  const { sub_runs } = runs.find(({ id }) => id === "veille")!;
  const message = textMessage("Résume");
  const agent = { agent_name: WRITER, packageId: "@acme/assistant", message };
  runs.push(
    ...exchangeRuns(
      { spaceId, ...agent, ...shared },
      REPLIED.map((run) => (run.id === "troisieme" ? { ...run, sub_runs } : run)),
    ),
  );
  for (const { id } of REPLIED) {
    await mockRunTranscript(page, id, [userEntry(1, "Résume"), assistantText(2, "Voici.")]);
  }
}

test("a run and two replies are three lines, each of its own run, and the first opens on the three", async ({
  authedPage: page,
  browserCtx,
}) => {
  await stubReplies(page, browserCtx.org.defaultSpaceId);
  const { studio } = addressesOf(browserCtx.org);
  await page.goto(studio("runs"));

  const table = page.getByRole("table", { name: "Liste des runs" });
  const run = (name: string) => table.getByRole("link", { name, exact: true });
  const first = run(`Run #51 (${WRITER})`);
  await expect(first).toBeVisible();
  await expect(run(`Run #52 (${WRITER})`)).toBeVisible();
  await expect(run(`Run #53 (${WRITER}), 3 sous-runs, 1 échec`)).toBeVisible();
  await expect(table.getByRole("button", { name: `Sous-runs de ${WRITER} #53` })).toBeVisible();

  // A click on what a reply continues opens that run, not the line's.
  await expect(table.getByRole("link", { name: /^Poursuit/ })).toHaveCount(2);
  await run("Poursuit le run #52").click();
  await expect(page).toHaveURL(new RegExp(`${studio(runRest("@acme/assistant", "deuxieme"))}$`));
  await page.goBack();

  await first.click();
  await expect(page).toHaveURL(new RegExp(`${studio(runRest("@acme/assistant", "premier"))}$`));
  const journal = page.getByRole("main").getByRole("log");
  await expect(journal.getByRole("article")).toHaveCount(3);
  await expect(journal.getByRole("article", { name: "Run #51" })).toHaveAttribute(
    "aria-current",
    "true",
  );
});

test("on a phone, a line with a mark, a pill and a badge stays on two lines", async ({
  authedPage: page,
  browserCtx,
}) => {
  await stubReplies(page, browserCtx.org.defaultSpaceId, {
    metadata: { degraded_integrations: ["@acme/gmail"] },
  });
  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto(addressesOf(browserCtx.org).studio("runs"));

  const table = page.getByRole("table", { name: "Liste des runs" });
  const row = table.getByRole("row").filter({ hasText: "Poursuit" }).first();
  const cell = row.getByRole("cell").filter({ hasText: WRITER });
  const name = cell.getByText(WRITER, { exact: true });
  await expect(name).toBeVisible();
  const [line, edge] = [(await name.boundingBox())!, (await cell.boundingBox())!];
  const mark = cell.getByRole("link", { name: /^Poursuit/ });
  // Beside the name, on its line: the icon and the number of the mark, the figures of the pill.
  const badge = cell.getByText("dégradé", { exact: true });
  const pill = cell.getByText("3 sous-runs, 1 échec", { exact: true }).locator("..");
  await expect(mark.getByText("#52", { exact: true })).toBeVisible();
  for (const part of [mark, badge, pill]) {
    const { x, y, width, height } = (await part.boundingBox())!;
    expect(x + width).toBeLessThanOrEqual(edge.x + edge.width);
    expect(Math.abs(y + height / 2 - (line.y + line.height / 2))).toBeLessThanOrEqual(2);
  }
  expect(line.width).toBeGreaterThan(24);
  // As tall as a line with none of them.
  const heightOf = async (of: Locator) => Math.round((await of.boundingBox())!.height);
  const plain = table.getByRole("row").filter({ hasText: "Brouillon de réponse" });
  expect(await heightOf(row)).toBe(await heightOf(plain));
});

test("the runs list keeps its names whole down to level 2, and every row on two lines inside its column", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { runs } = await stubRunTree(page, browserCtx.org.defaultSpaceId);
  // Under « Fiche fournisseur » (level 2), a chain down to level 7.
  const deepest = runs.find(({ id }) => id === "fiche")!;
  const { sub_runs } = runs.find(({ id }) => id === "rapport")!;
  deepest.sub_runs = sub_runs;
  const names = ["Analyse de conformité", "Niveau 4", "Niveau 5", "Niveau 6", "Niveau 7"];
  names.forEach((agent_name, index) =>
    runs.push({
      ...deepest,
      id: `deep${index}`,
      agent_name,
      origin_run_id: index === 0 ? "fiche" : `deep${index - 1}`,
      sub_runs: index === names.length - 1 ? null : sub_runs,
    }),
  );
  const table = page.getByRole("table", { name: "Liste des runs" });
  for (const width of [900, 1100, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(addressesOf(browserCtx.org).studio("runs"));
    const folded = page.locator('button[aria-label^="Sous-runs de"][aria-expanded="false"]');
    const deepestName = table.getByText("Niveau 7", { exact: true });
    await expect(async () => {
      if (await folded.count()) await folded.first().click();
      await expect(deepestName).toBeAttached({ timeout: 100 });
    }).toPass({ intervals: [50] });

    for (const text of ["Veille concurrentielle", "Rapport comparatif", "Fiche fournisseur"]) {
      const name = page.getByText(text, { exact: true });
      await expectWhole(table.locator(name), table.getByRole("cell").filter({ has: name }));
    }
    // What a truncated line cuts is not drawn past it.
    const spilling = await table.getByRole("cell").evaluateAll((cells) =>
      cells.flatMap((cell) => {
        const { right } = cell.getBoundingClientRect();
        return [...cell.querySelectorAll("span, p, button")]
          .filter(
            (el) =>
              !el.parentElement!.closest(".truncate") &&
              !el.closest(".sr-only") &&
              el.getBoundingClientRect().right > right + 0.5,
          )
          .map((el) => el.textContent);
      }),
    );
    expect(spilling).toEqual([]);
  }

  // A phone's column is narrower than most runs: their lines are cut, their duration is not.
  await page.setViewportSize({ width: 390, height: 844 });
  const row = table.getByRole("row").filter({ hasText: "Veille concurrentielle" }).first();
  const duration = page.getByText(/^\d.*s$/);
  await expectWhole(row.locator(duration), row.getByRole("cell").filter({ has: duration }));
  const heights = await table
    .getByRole("row")
    .evaluateAll((rows) => rows.slice(1).map((tr) => Math.round(tr.clientHeight)));
  expect(new Set(heights).size).toBe(1);
});

test("the execution tree tells apart two deep sub-runs whose names differ by their last letter", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { runs } = await stubRunTree(page, browserCtx.org.defaultSpaceId);
  const deep = runs.find(({ id }) => id === "fiche")!;
  runs.push(
    { ...deep, id: "pagea", agent_name: "Extraction page A" },
    { ...deep, id: "pageb", agent_name: "Extraction page B" },
  );
  await mockRunTranscript(page, "veille", []);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(addressesOf(browserCtx.org).studio(runRest("@acme/veille", "veille")));
    // A phone's panel waits for its reader.
    if (width < 1024) {
      const toggle = page.getByRole("button", { name: "Afficher les détails du run" });
      const [button, title] = await Promise.all([
        toggle.boundingBox(),
        page.getByRole("heading", { level: 1 }).boundingBox(),
      ]);
      // At the end of the title's row, the header's only one.
      expect(button!.x + button!.width).toBeGreaterThan(width - 32);
      expect(button!.y).toBeLessThan(title!.y + title!.height);
      await toggle.click();
    }
    const tree = page.getByRole("table", { name: "Arbre d’exécution" });
    for (const letter of ["A", "B"]) {
      const name = page.getByTitle(`Extraction page ${letter}`, { exact: true });
      await expectWhole(tree.locator(name), tree.getByRole("cell").filter({ has: name }));
    }
    // Its figures are in view without scrolling sideways.
    const hidden = await tree.evaluate(
      ({ parentElement: box }) => box!.scrollWidth - box!.clientWidth,
    );
    expect(hidden).toBe(0);
  }
});

test("a run's header is one row, as tall as the sidebar's organization row, whatever its width", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { runs } = await stubRunTree(page, browserCtx.org.defaultSpaceId);
  for (const run of runs) run.agent_name = `${run.agent_name} ${"au nom très long ".repeat(6)}`;
  await mockRunTranscript(page, "veille", []);
  const at = addressesOf(browserCtx.org);
  const header = page.getByRole("main").locator("header").first();
  const heightOf = async (box: Locator) => (await box.boundingBox())!.height;
  // At 1920 and 1280 the panel is docked, open; under them its button is in the header.
  for (const width of [1920, 1280, 1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    // A root, then a run three levels under it.
    for (const id of ["veille", "fiche"]) {
      await page.goto(at.studio(runRest("@acme/veille", id)));
      await expect(header.getByRole("heading", { level: 1 })).toBeVisible();
      const toggle = header.getByRole("button", { name: "Afficher les détails du run" });
      if (width <= 1024) await expect(toggle).toBeInViewport({ ratio: 1 });
      expect(await heightOf(header)).toBe(56);
      // The tile is the agent's: on its crumb, which keeps it alone where there is no room for its
      // name, and before the title of a sub-run, which names it.
      const agent = header.getByRole("link", { name: "@acme/veille", exact: true });
      if (id === "veille") {
        await expect(agent).toBeInViewport({ ratio: 1 });
        if (width === 390) expect((await agent.boundingBox())!.width).toBe(28);
      } else await expect(agent).toHaveCount(0);
      const title = header.getByRole("heading", { level: 1 }).locator("..");
      await expect(title.locator(":scope > [aria-hidden]")).toHaveCount(id === "veille" ? 0 : 1);
      if (width >= 768)
        expect(await heightOf(page.locator('[data-sidebar="header"]').first())).toBe(56);
      // Nothing of it runs past its box.
      expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    }
  }
});

test("a run's panel keeps its text on one left edge and its sections edge to edge, docked, widened or enlarged", async ({
  authedPage: page,
  browserCtx,
}) => {
  await page.setViewportSize({ width: 1920, height: 1000 });
  await stubRunTree(page, browserCtx.org.defaultSpaceId);
  await mockRunTranscript(page, "veille", []);
  await page.goto(addressesOf(browserCtx.org).studio(runRest("@acme/veille", "veille")));
  // Only the page names the run: its skeleton draws a panel too, which goes as the page replaces it.
  await expect(page.getByRole("heading", { level: 1, name: "Run #42" })).toBeVisible();
  const panel = page.getByRole("complementary", { name: "Détails du run" });
  const tab = (name: string) => panel.getByRole("tab", { name, exact: true });
  const tree = panel.getByRole("region", { name: "Arbre d’exécution" });
  /** How far from the panel's left edge the text of `of` starts, or its box when it has none. */
  const indent = async (of: Locator) => {
    const left = await of.evaluate((el) => {
      const text = document.createRange();
      text.selectNodeContents(el);
      return (el.textContent ? text : el).getBoundingClientRect().left;
    });
    return Math.round(left - (await panel.boundingBox())!.x);
  };
  const expectAligned = async (label: Locator) => {
    await tab("Vue d’ensemble").click();
    const edge = await indent(label);
    await expect
      .poll(() => indent(panel.getByRole("heading", { name: "Exécution", exact: true })))
      .toBe(edge);
    expect(await indent(tree.getByRole("heading", { name: "Arbre d’exécution" }))).toBe(edge);
    expect(await indent(tree.getByRole("columnheader").first())).toBe(edge);
    // Under the panel's own edge, one pixel wide.
    const [outer, inner] = [(await panel.boundingBox())!, (await tree.boundingBox())!];
    expect(Math.round(outer.width - inner.width)).toBeLessThanOrEqual(1);
    await tab("Trace").click();
    expect(await indent(panel.getByRole("textbox", { name: "Rechercher dans la Trace" }))).toBe(
      edge,
    );
  };

  await expectAligned(tab("Vue d’ensemble"));
  const handle = page.getByRole("separator", { name: "Redimensionner le panneau" });
  await handle.focus();
  await page.keyboard.press("End");
  // Past the width its text stops at.
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeGreaterThan(960);
  await expectAligned(tab("Vue d’ensemble"));
  await panel.getByRole("button", { name: "Agrandir le panneau" }).click();
  await expectAligned(panel.getByTitle("@acme/veille", { exact: true }));
});

test("a launched run's line keeps its name and what it did in view, on a phone and in a wide column", async ({
  authedPage: page,
  browserCtx,
}) => {
  const spaceId = browserCtx.org.defaultSpaceId;
  const { runs } = await stubRunTree(page, spaceId);
  // Whole on a wide column's own line in any system font, too long for it beside its figures.
  const long = "Rapport comparatif des fournisseurs, de leurs tarifs et délais";
  runs.find(({ id }) => id === "rapport")!.agent_name = long;
  /** One message that launches `children`, its entries numbered from `first`. */
  const launching = (first: number, children: string[]): TranscriptEntry[] => [
    {
      id: String(first),
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      parts: children.map((name) => ({
        type: "tool_call",
        id: `call_${name}`,
        name: "appstrate_platform__start_run",
        arguments: { scope: "@acme", name },
      })),
    },
    ...children.map((runId, index): TranscriptEntry => ({
      id: String(first + index + 1),
      turn_id: "trn_1",
      kind: "step",
      type: "run_launched",
      level: "info",
      data: { tool_call_id: `call_${runId}`, runId, spaceId, packageId: `@acme/${runId}` },
    })),
  ];
  await mockRunTranscript(page, "veille", [
    ...launching(1, ["rapport", "recherche"]),
    ...launching(4, ["fiche"]),
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(addressesOf(browserCtx.org).studio(runRest("@acme/veille", "veille")));

  const together = page.getByRole("group", { name: "2 runs en parallèle" });
  await expectWhole(together.getByText("2 runs en parallèle", { exact: true }), together);
  const line = together.getByRole("button", { name: /^Recherche web/ });
  const name = line.getByText("Recherche web", { exact: true });
  const duration = line.getByText("1 min 0 s ·", { exact: true });
  for (const text of [name, duration, line.getByText("2 outils", { exact: true })]) {
    await expectWhole(text, line);
  }
  const under = async (figure: Locator, text: Locator) => {
    const above = (await text.boundingBox())!;
    return (await figure.boundingBox())!.y >= above.y + above.height;
  };
  await expect.poll(() => under(duration, name)).toBe(true);
  // A name longer than the phone is cut at its line's end, never drawn past it.
  const longLine = together.getByRole("button", { name: /^Rapport comparatif/ });
  const longName = longLine.getByText(long, { exact: true });
  const right = async (box: Locator) => {
    const { x, width } = (await box.boundingBox())!;
    return x + width;
  };
  await expect
    .poll(async () => (await right(longName)) - (await right(longLine)))
    .toBeLessThanOrEqual(0);

  // A wide column has room beside a name, and under one too long for both.
  await page.setViewportSize({ width: 1024, height: 844 });
  const alone = page.getByRole("button", { name: /^Fiche fournisseur/ });
  await expect
    .poll(() =>
      under(alone.getByText("1 min 0 s ·", { exact: true }), alone.getByText("Fiche fournisseur")),
    )
    .toBe(false);
  const subRuns = longLine.getByText("1 sous-run", { exact: true });
  for (const text of [longName, subRuns]) {
    await expectWhole(text, longLine);
  }
  await expect.poll(() => under(subRuns, longName)).toBe(true);
});

test("the launch record of a run is drawn in its Trace, neither in its Journal nor in a sub-run opened there", async ({
  authedPage: page,
  browserCtx,
}) => {
  const spaceId = browserCtx.org.defaultSpaceId;
  await stubRunTree(page, spaceId);
  const step = (id: number, type: string, data: Record<string, unknown>): TranscriptEntry => ({
    id: String(id),
    turn_id: "trn_1",
    kind: "step",
    type,
    level: "info",
    data,
  });
  const call = { scope: "@acme", name: "recherche" };
  await mockRunTranscript(page, "recherche", [step(1, "runtime_ready", {})]);
  await mockRunTranscript(page, "veille", [
    userEntry(1, "Compare les offres"),
    step(2, "runtime_ready", { total_to_ready_ms: 120 }),
    toolCallEntry(3, { id: "c1", name: "appstrate_platform__start_run", arguments: call }),
    step(4, "run_launched", {
      tool_call_id: "c1",
      runId: "recherche",
      spaceId,
      packageId: "@acme/recherche",
    }),
  ]);
  await page.goto(addressesOf(browserCtx.org).studio(runRest("@acme/veille", "veille")));

  const record = page.getByText("Environnement prêt", { exact: true });
  await page.getByRole("button", { name: /^Recherche web/ }).click();
  await expect(
    page.getByText("Aucun transcript n’est conservé pour ce run.", { exact: true }),
  ).toBeVisible();
  await expect(record).toHaveCount(0);

  await page.getByRole("tab", { name: "Trace" }).click();
  await expect(page.getByRole("button", { name: "Message reçu par l’agent" })).toBeVisible();
  await expect(record).toBeVisible();
});

/** « veille » launches `runId`, in two entries from `first`. */
const launchOf = (runId: string, first: number, spaceId: string): TranscriptEntry[] => [
  toolCallEntry(first, {
    id: "c1",
    name: "appstrate_platform__start_run",
    arguments: { scope: "@acme", name: runId },
  }),
  {
    id: String(first + 1),
    turn_id: "trn_1",
    kind: "step",
    type: "run_launched",
    level: "info",
    data: { tool_call_id: "c1", runId, spaceId, packageId: `@acme/${runId}` },
  },
];

test("a line of the Trace opens its page wherever it is pressed, but for what answers in it", async ({
  authedPage: page,
  browserCtx,
}) => {
  const spaceId = browserCtx.org.defaultSpaceId;
  await stubRunTree(page, spaceId);
  await mockRunTranscript(page, "recherche", [assistantText(1, "Trois offres trouvées.")]);
  await mockRunTranscript(page, "veille", [
    userEntry(1, "Compare les offres"),
    {
      ...assistantText(2, ""),
      parts: [{ type: "reasoning", content: "Je cherche\n\nD’abord les prix." }],
    },
    ...launchOf("recherche", 3, spaceId),
    assistantText(5, "Voici la comparaison, avec [la source](https://example.com/offres)."),
  ]);
  const { studio } = addressesOf(browserCtx.org);
  await page.goto(`${studio(runRest("@acme/veille", "veille"))}#trace`);
  const trace = page.getByRole("tabpanel", { name: "Trace" });
  const line = (id: string) => trace.locator(`[data-item-id="${id}"]`);
  const back = page.getByRole("button", { name: "Retour : Trace" });

  // Past the words of a reasoning, on the empty end of its line.
  const reasoning = line("2:0");
  const { width, height } = (await reasoning.boundingBox())!;
  await reasoning.click({ position: { x: width - 8, y: height / 2 } });
  await expect(back).toBeFocused();
  await expect(page.getByText("D’abord les prix.")).toBeVisible();
  await expect(page.getByRole("group", { name: "Ligne 2 sur 4" })).toBeVisible();
  await back.click();
  await expect(reasoning).toHaveAttribute("aria-current", "true");

  // On a text: dragged over, it is only selected; its link leads where it says; pressed, it opens.
  const text = line("5:0");
  const words = text.getByText("Voici la comparaison");
  const from = (await words.boundingBox())!;
  await page.mouse.move(from.x + 1, from.y + 8);
  await page.mouse.down();
  await page.mouse.move(from.x + 90, from.y + 8, { steps: 4 });
  await page.mouse.up();
  expect(await page.evaluate(() => getSelection()!.toString())).toMatch(/^Voici/);
  await expect(back).toHaveCount(0);
  await page.evaluate(() => getSelection()!.removeAllRanges());
  await page.context().route("https://example.com/**", (route) => route.fulfill({ body: "ok" }));
  const [opened] = await Promise.all([
    page.context().waitForEvent("page"),
    text.getByRole("link", { name: "la source" }).click(),
  ]);
  await opened.close();
  await expect(back).toHaveCount(0);
  await words.click({ position: { x: 12, y: 8 } });
  await expect(back).toBeFocused();
  await back.click();

  // From the keyboard, by the one button it holds.
  await line("1").getByRole("button").press("Enter");
  await expect(page.getByText("Compare les offres").last()).toBeVisible();
  await back.click();

  // A launched run: its chevron unfolds it there, a line of its own work opens nothing over it.
  const launched = line("3:0");
  await launched.getByRole("button", { name: /^Afficher ce qu’a fait/ }).click();
  await launched.getByText("Trois offres trouvées.").click();
  await expect(back).toHaveCount(0);
  await launched.getByRole("button", { name: /^Recherche web/ }).click();
  await expect(back).toBeFocused();
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 640 } });

  test("in the Trace, the chevron of a launched run is wide enough to touch beside its name", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const spaceId = browserCtx.org.defaultSpaceId;
    await stubRunTree(page, spaceId);
    await mockRunTranscript(page, "recherche", [assistantText(1, "Trois offres trouvées.")]);
    await mockRunTranscript(page, "veille", launchOf("recherche", 1, spaceId));
    const { studio } = addressesOf(browserCtx.org);
    await page.goto(`${studio(runRest("@acme/veille", "veille"))}#trace`);

    const launched = page.locator('[data-item-id="1:0"]');
    const chevron = launched.getByRole("button", { name: /^Afficher ce qu’a fait/ });
    await expect(chevron).toBeVisible();
    // As high as any line of a transcript.
    expect((await chevron.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    await chevron.tap();
    await expect(launched.getByText("Trois offres trouvées.")).toBeVisible();
    await launched.getByRole("button", { name: /^Recherche web/ }).tap();
    await expect(page.getByRole("button", { name: "Retour : Trace" })).toBeVisible();
  });
});
