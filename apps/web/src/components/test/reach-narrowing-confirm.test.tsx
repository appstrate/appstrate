// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { ConfirmModal } from "../confirm-modal.tsx";
import { ReachNarrowingConfirm } from "../reach-narrowing-confirm.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

type Props = Parameters<typeof ReachNarrowingConfirm>[0];

/** The props of the `ConfirmModal` the component mounts; its portal renders nothing. */
function modal(props: Partial<Props>) {
  let found: Record<string, unknown> | undefined;
  const walk = (node: ReactNode): void => {
    if (!isValidElement<Record<string, unknown>>(node)) return;
    if (node.type === ConfirmModal) found = node.props;
  };
  function Probe() {
    walk(
      ReachNarrowingConfirm({
        open: true,
        narrowing: { teamSpaceIds: [], personal: false },
        consequence: "Les planifications seront désactivées.",
        spaceName: (id) => `Espace ${id}`,
        onConfirm: () => {},
        onCancel: () => {},
        ...props,
      }),
    );
    return null;
  }
  render(<Probe />);
  return found as { description: string; children: ReactNode; onConfirm: () => void };
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);

describe("ReachNarrowingConfirm", () => {
  it("counts the team spaces and the personal spaces in one sentence", () => {
    expect(modal({ narrowing: { teamSpaceIds: ids(3), personal: true } }).description).toBe(
      "L'accès sera retiré de 3 espaces d'équipe et des espaces personnels.",
    );
    expect(modal({ narrowing: { teamSpaceIds: ids(1), personal: false } }).description).toBe(
      "L'accès sera retiré de 1 espace d'équipe.",
    );
    expect(modal({ narrowing: { teamSpaceIds: [], personal: true } }).description).toBe(
      "L'accès sera retiré des espaces personnels.",
    );
  });

  it("says the subject's consequence, then its note when it has one", () => {
    const text = (props: Partial<Props>) =>
      (
        modal({ narrowing: { teamSpaceIds: ids(1), personal: false }, ...props }).children as (
          ReactElement<{ children: string }> | false | undefined
        )[]
      )
        .map((child) => (child ? child.props.children : null))
        .filter((child) => typeof child === "string");
    expect(text({})).toEqual(["Les planifications seront désactivées."]);
    expect(text({ note: "Le client ne sera plus celui par défaut." })).toEqual([
      "Les planifications seront désactivées.",
      "Le client ne sera plus celui par défaut.",
    ]);
  });

  it("names the spaces up to five, and only counts beyond", () => {
    const list = (n: number) =>
      (modal({ narrowing: { teamSpaceIds: ids(n), personal: false } }).children as ReactNode[])[1];
    expect(list(5)).toBeTruthy();
    expect(list(6)).toBeFalsy();
  });
});
