// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactNode } from "react";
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

  it("names the spaces up to five, and only counts beyond", () => {
    expect(modal({ narrowing: { teamSpaceIds: ids(5), personal: false } }).children).toBeTruthy();
    expect(modal({ narrowing: { teamSpaceIds: ids(6), personal: false } }).children).toBeFalsy();
  });
});
