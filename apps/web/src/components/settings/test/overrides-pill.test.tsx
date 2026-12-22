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
import { IntegrationOverridesPill } from "../../integration-detail/integration-overrides-pill.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const VENTES = { id: "spc_v", name: "Ventes", value: "m_gpt", can_reset: true };
const MARKETING = { id: "spc_m", name: "Marketing", value: "m_claude", can_reset: true };
const RH = { id: "spc_r", name: "RH", value: "m_mistral", can_reset: false };
const NAMES: Record<string, string> = { m_gpt: "GPT", m_claude: "Claude", m_mistral: "Mistral" };

const JURIDIQUE = {
  id: "spc_l",
  name: "Juridique",
  value: "m_gpt",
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
      organization="Claude"
      rows={overrideRows(overrides, "m_claude", (value) => NAMES[String(value)] ?? String(value))}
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
    expect(body([VENTES])).toContain("Organisation : Claude");
  });

  it("names each space's value, « même valeur » when it equals the organization's", () => {
    const html = body([VENTES, MARKETING]);
    expect(row(html, "spc_v")).toContain("Ventes");
    expect(row(html, "spc_v")).toContain("GPT");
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
    // Not natively disabled: the clicked button keeps the focus.
    expect(row(html, "spc_v")).toContain('aria-disabled="true"');
    expect(row(html, "spc_v")).not.toContain(' disabled=""');
    expect(row(html, "spc_m")).toContain(' disabled=""');
    expect(row(html, "spc_m")).not.toContain("aria-busy");
    expect(html.match(/<button[^>]*data-testid="overrides-reset-all"[^>]*>/)?.[0]).toContain(
      ' disabled=""',
    );
  });
});

const SUD = { id: "spc_s", name: "Sud", value: "m_gpt", can_reset: true };
const NORD = { id: "spc_n", name: "Nord", value: "m_mistral", can_reset: true };
/** A reset's consequence by the space's own value, under the organization's « Claude ». */
const SENTENCES: Record<string, string> = {
  m_gpt: "Les choix seront supprimés.",
  m_mistral: "Des planifications pourront être désactivées.",
};
const consequenceOf = (organization: string | null, own: string) =>
  organization === "m_claude" ? (SENTENCES[own] ?? null) : "Mauvaise valeur d’organisation.";

/**
 * The pill over Ventes, Marketing, Sud and Nord after one click in its popover (a space's
 * « Rétablir », or « Rétablir partout »): the spaces reset at once, and the confirmation opened
 * instead, if any.
 */
function pillAfter(
  click: string,
  consequence?: typeof consequenceOf,
  /** The list on the renders after the click, as a refetch leaves it. */
  then = [VENTES, MARKETING, SUD, NORD],
) {
  const resets: (readonly string[])[] = [];
  let tree: ReactNode = null;
  let clicked = false;
  function Probe(): null {
    tree = OverridesPill({
      type: "integration",
      overrides: clicked ? then : [VENTES, MARKETING, SUD, NORD],
      organization: { value: "m_claude", label: "Claude" },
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
      if (click === "all") popover.onResetAll();
      else popover.onReset(click);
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
  const ALL =
    "Ventes, Marketing, Sud et Nord reprendront la valeur de l’organisation (Claude) et perdront la leur.";

  it("resets one space at once when its reset has no consequence", () => {
    for (const consequence of [undefined, consequenceOf]) {
      const { resets, confirm } = pillAfter(MARKETING.id, consequence);
      expect(resets).toEqual([[MARKETING.id]]);
      expect(confirm).toBeUndefined();
    }
  });

  it("asks first for one space whose reset has a consequence, naming it, and states it", () => {
    const { resets, confirm } = pillAfter(VENTES.id, consequenceOf);
    expect(resets).toEqual([]);
    expect(confirm).toMatchObject({
      title: "Rétablir la valeur de l’organisation dans Ventes ?",
      description:
        "Ventes reprendra la valeur de l’organisation (Claude) et perdra la sienne. Les choix seront supprimés.",
    });
    confirm!.onConfirm();
    expect(resets).toEqual([[VENTES.id]]);
  });

  it("closes a space's confirmation when the space leaves the list, never confirming the others", () => {
    expect(pillAfter(VENTES.id, consequenceOf, [MARKETING, SUD, NORD]).confirm).toBeUndefined();
  });

  it("states, when resetting every space, each distinct consequence once, and none without", () => {
    const all = pillAfter("all", consequenceOf).confirm;
    expect(all?.title).toBe("Rétablir la valeur de l’organisation dans 4 espaces ?");
    expect(all?.description).toBe(
      `${ALL} Les choix seront supprimés. Des planifications pourront être désactivées.`,
    );
    expect(pillAfter("all").confirm?.description).toBe(ALL);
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

  /** The note after a click on its « Rétablir »: the resets it ran, and its confirmation's props. */
  function noteAfterClick(consequence?: string) {
    const resets: string[] = [];
    let tree: ReactNode = null;
    let clicked = false;
    function Probe(): null {
      tree = OrganizationValueNote({
        text: "Organisation : Lyon",
        onReset: (done) => {
          resets.push("reset");
          done();
        },
        consequence,
      });
      if (!clicked) {
        clicked = true;
        const reset = findElement(
          tree,
          (el) => el.props["data-testid"] === "organization-value-reset",
        );
        (reset!.props.onClick as () => void)();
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

  it("resets at once when the reset does nothing beyond the value", () => {
    const { resets, confirm } = noteAfterClick();
    expect(resets).toEqual(["reset"]);
    expect(confirm).toBeUndefined();
  });

  it("asks first, stating what else the reset does, and resets from the confirmation alone", () => {
    const { resets, confirm } = noteAfterClick("Les choix seront supprimés.");
    expect(resets).toEqual([]);
    expect(confirm).toMatchObject({
      title: "Rétablir la valeur de l’organisation dans cet espace ?",
      description: "Les choix seront supprimés.",
      confirmLabel: "Rétablir",
    });
    confirm!.onConfirm();
    expect(resets).toEqual(["reset"]);
  });
});

describe("an integration's governance pill (its default, an agent's pin)", () => {
  type Pill = Parameters<typeof OverridesPill<string>>[0];
  const OWN = { ...VENTES, value: "conn_gpt" };
  function pillProps(value: string | null): Pill {
    let props: Pill | undefined;
    function Probe(): null {
      const tree = IntegrationOverridesPill<string>({
        overrides: [OWN],
        value,
        none: "Aucune",
        describe: (own, missing) => `${own} (${missing})`,
        same: (a, b) => a === b,
        reset: { pendingIds: null, reset: () => {} },
        consequence: (organization) => (organization ? null : "levelOverrides.reset"),
      });
      props = findElement<Pill>(tree, (el) => el.type === OverridesPill)?.props;
      return null;
    }
    render(<Probe />);
    return props!;
  }

  it("names the organization's value, or what a space following none gets", () => {
    expect(pillProps("conn_claude").organization.label).toBe(
      "conn_claude (Connexion indisponible)",
    );
    expect(pillProps(null).organization.label).toBe("Aucune");
  });

  it("names a space's own connection the organization's cannot, and states a consequence by its key", () => {
    const pill = pillProps(null);
    expect(pill.format("conn_gpt")).toBe("conn_gpt (Connexion de l’espace)");
    expect(pill.consequence?.(null, "conn_gpt")).toBe("Rétablir");
    expect(pillProps("conn_claude").consequence?.("conn_claude", "conn_gpt")).toBeNull();
  });
});
