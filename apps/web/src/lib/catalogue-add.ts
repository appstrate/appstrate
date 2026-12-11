// SPDX-License-Identifier: Apache-2.0

// The state a Découvrir card's « Ajouter » draws (`CatalogueAddButton`), and whether it draws any.

export type AddState =
  /** With a space to add to: it runs there, the reader may add it there, or neither. */
  | { space: "added" | "addable" | null }
  /** With none: whether it runs in at least one space the reader sees, theirs included. */
  | { active: boolean };

/** Whether the button draws anything: a card with nothing to draw has no footer row. */
export function catalogueAddDraws(state: AddState, canOpenAudience: boolean): boolean {
  return "space" in state ? state.space !== null : state.active || canOpenAudience;
}
