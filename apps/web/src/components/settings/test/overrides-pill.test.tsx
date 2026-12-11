// SPDX-License-Identifier: Apache-2.0

/**
 * The overrides popover's body (the popover itself is a portal, which renders nothing here): the
 * organization's value, each space with its own value or « même valeur », « Rétablir », « Verrouillé
 * dans cet espace » or a quiet « Lecture seule » with its reason, and « Rétablir partout » only when
 * one space can be reset.
 */

import { describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { findElement } from "../../../test/testid-walker.tsx";
import { overrideRows } from "../../../lib/setting-level.ts";
import { OverridesPill, OverridesPopoverBody } from "../overrides-pill.tsx";
import { OrganizationValueNote } from "../organization-value-note.tsx";
import { ConfirmModal } from "../../confirm-modal.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const VENTES = { id: "spc_v", name: "Ventes", value: "prx_us", can_reset: true };
const MARKETING = { id: "spc_m", name: "Marketing", value: "prx_eu", can_reset: true };
const RH = { id: "spc_r", name: "RH", value: "none", can_reset: false };
const NAMES: Record<string, string> = { prx_us: "Proxy US", prx_eu: "Proxy EU", none: "Aucun" };

const JURIDIQUE = {
  id: "spc_l",
  name: "Juridique",
  value: "prx_us",
  can_reset: false,
  locked: true,
};

function body(
  overrides: (typeof VENTES & { locked?: boolean })[],
  {
    pending = null,
    type = "agent",
  }: { pending?: string[] | null; type?: "agent" | "integration" } = {},
) {
  return render(
    <OverridesPopoverBody
      type={type}
      organization="Proxy EU"
      rows={overrideRows(overrides, "prx_eu", (value) => NAMES[String(value)] ?? String(value))}
      pending={pending}
      onReset={() => {}}
      onResetAll={() => {}}
    />,
  );
}

/** The markup of one space's row. */
const row = (html: string, id: string) =>
  html.match(new RegExp(`<li[^>]*data-testid="override-row-${id}".*?</li>`))?.[0] ?? "";

describe("the overrides popover", () => {
  it("opens on the organization's value", () => {
    expect(body([VENTES])).toContain("Organisation : Proxy EU");
  });

  it("names each space's value, « même valeur » when it equals the organization's", () => {
    const html = body([VENTES, MARKETING]);
    expect(row(html, "spc_v")).toContain("Ventes");
    expect(row(html, "spc_v")).toContain("Proxy US");
    expect(row(html, "spc_m")).toContain("Même valeur que l’organisation");
  });

  it("offers « Rétablir » where the caller configures, « Lecture seule » with its reason elsewhere", () => {
    const html = body([VENTES, RH]);
    expect(row(html, "spc_v")).toContain(
      'aria-label="Rétablir la valeur de l’organisation dans Ventes"',
    );
    expect(row(html, "spc_r")).not.toContain("Rétablir");
    expect(row(html, "spc_r")).toContain("Lecture seule");
    expect(row(html, "spc_r")).toContain(
      '<span class="sr-only">Vous n’avez pas le droit de configurer les agents de cet espace.</span>',
    );
    expect(body([RH], { type: "integration" })).toContain(
      "Vous n’avez pas le droit de configurer les intégrations de cet espace.",
    );
  });

  it("says a space locking the field keeps it, with no « Rétablir » and no reason to read", () => {
    const html = row(body([VENTES, JURIDIQUE]), "spc_l");
    expect(html).toContain("Verrouillé dans cet espace");
    expect(html).not.toContain("Rétablir");
    expect(html).not.toContain("Lecture seule");
    expect(body([JURIDIQUE])).not.toContain('data-testid="overrides-reset-all"');
  });

  it("offers « Rétablir partout » only when one space at least can be reset", () => {
    expect(body([VENTES, RH])).toContain('data-testid="overrides-reset-all"');
    expect(body([RH])).not.toContain('data-testid="overrides-reset-all"');
  });

  it("disables every reset while one is in flight, the clicked one busy", () => {
    const html = body([VENTES, MARKETING], { pending: ["spc_v"] });
    expect(row(html, "spc_v")).toContain('aria-busy="true"');
    expect(row(html, "spc_v")).toContain(' disabled=""');
    expect(row(html, "spc_m")).toContain(' disabled=""');
    expect(row(html, "spc_m")).not.toContain("aria-busy");
    expect(html.match(/<button[^>]*data-testid="overrides-reset-all"[^>]*>/)?.[0]).toContain(
      ' disabled=""',
    );
  });
});

/**
 * The pill after one click in its popover (`spc_v`'s « Rétablir », or « Rétablir partout »): the
 * spaces reset at once, and the confirmation opened instead, if any.
 */
function pillAfter(click: "one" | "all", consequence?: string) {
  const resets: (readonly string[])[] = [];
  let tree: ReactNode = null;
  let clicked = false;
  function Probe(): null {
    tree = OverridesPill({
      type: "integration",
      overrides: [VENTES, MARKETING],
      organization: { value: "prx_eu", label: "Proxy EU" },
      format: (value) => NAMES[value] ?? value,
      reset: { pendingIds: null, reset: (ids) => void resets.push(ids) },
      consequence,
    });
    if (!clicked) {
      clicked = true;
      const popover = findElement<Parameters<typeof OverridesPopoverBody>[0]>(
        tree,
        (el) => el.type === OverridesPopoverBody,
      )!.props;
      if (click === "one") popover.onReset(VENTES.id);
      else popover.onResetAll();
    }
    return null;
  }
  render(<Probe />);
  const confirm = findElement<Parameters<typeof ConfirmModal>[0]>(
    tree,
    (el) => el.type === ConfirmModal,
  )?.props;
  return { resets, confirm };
}

describe("returning spaces to the organization's value", () => {
  const CONSEQUENCE = "Des planifications pourront être désactivées.";

  it("resets one space at once, without a consequence to state", () => {
    const { resets, confirm } = pillAfter("one");
    expect(resets).toEqual([[VENTES.id]]);
    expect(confirm).toBeUndefined();
  });

  it("asks first for one space when resetting it has a consequence, and states it", () => {
    const { resets, confirm } = pillAfter("one", CONSEQUENCE);
    expect(resets).toEqual([]);
    expect(confirm).toMatchObject({
      title: "Rétablir la valeur de l’organisation dans 1 espace ?",
      description: `Ventes reprendra la valeur de l’organisation (Proxy EU) et perdra la sienne. ${CONSEQUENCE}`,
    });
    confirm!.onConfirm();
    expect(resets).toEqual([[VENTES.id]]);
  });

  it("states the consequence when resetting every space, and only then", () => {
    const names = "Ventes et Marketing reprendront la valeur de l’organisation (Proxy EU)";
    expect(pillAfter("all").confirm?.description).toBe(`${names} et perdront la leur.`);
    expect(pillAfter("all", CONSEQUENCE).confirm?.description).toBe(
      `${names} et perdront la leur. ${CONSEQUENCE}`,
    );
  });
});

describe("the organization's value under a space's own", () => {
  it("offers « Rétablir » to whoever may write, nothing more to whoever may not", () => {
    const RESET = 'data-testid="organization-value-reset"';
    expect(
      render(<OrganizationValueNote text="Organisation : Lyon" onReset={() => {}} />),
    ).toContain(RESET);
    const readOnly = render(<OrganizationValueNote text="Organisation : Lyon" />);
    expect(readOnly).toContain("Organisation : Lyon");
    expect(readOnly).not.toContain(RESET);
  });
});
