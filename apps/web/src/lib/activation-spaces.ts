// SPDX-License-Identifier: Apache-2.0

// « Activation dans les espaces »: every space that holds a package, with its switch. Access (which
// spaces may use it) is « Accès »'s; whether a space that holds it runs it is that space's switch.

import type { LibraryPackageItem } from "../hooks/use-library";
import { activationGate, runsIn, type ActivationRefusal } from "./catalogue-gates";

/** One space holding the package, and what the reader may do to its switch. */
export interface ActivationSpaceRow<S extends { id: string }> {
  space: S;
  /** The space runs the package. */
  active: boolean;
  /** The reader may flip the switch. */
  allowed: boolean;
  /** Why not, when the server names it. */
  refusal: ActivationRefusal | null;
  /** The package's home: its owner space. */
  home: boolean;
  /** The working space. */
  here: boolean;
}

type ActivationFacts = Pick<LibraryPackageItem, "placements" | "activation" | "home_space_id">;

/**
 * The spaces of `spaces` that hold `pkg`, switched on or off (a placement whose state is not
 * `none`), the home first and the rest in the listing's order.
 */
export function activationSpaces<S extends { id: string }>(
  pkg: ActivationFacts,
  spaces: readonly S[],
  hereSpaceId: string | null | undefined,
): ActivationSpaceRow<S>[] {
  const held = new Set(
    pkg.placements
      .filter((placement) => placement.state !== "none")
      .map((placement) => placement.space_id),
  );
  return spaces
    .filter((space) => held.has(space.id))
    .map((space) => {
      const active = runsIn(pkg, space.id);
      const gate = activationGate(pkg, space.id, !active);
      return {
        space,
        active,
        allowed: gate.allowed,
        refusal: gate.refusal,
        home: space.id === pkg.home_space_id,
        here: space.id === hereSpaceId,
      };
    })
    .sort((a, b) => Number(b.home) - Number(a.home));
}

/** The dialog is the reader's to open: one space holding the package lets them flip its switch. */
export function mayManageActivation(
  pkg: ActivationFacts,
  spaces: readonly { id: string }[],
): boolean {
  return activationSpaces(pkg, spaces, null).some((row) => row.allowed);
}
