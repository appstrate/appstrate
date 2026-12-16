// SPDX-License-Identifier: Apache-2.0

import { NamedTileStack } from "@appstrate/ui/components/named-tile-stack";
import { STACK_TILE } from "@appstrate/ui/components/tile-stack";
import { useSpacesOf } from "../hooks/use-spaces";
import { SpaceTile } from "./space-name";
import { CellEmpty } from "./table-cells";

/** A space an invitation assigns: its name (or that it is unavailable) and the role it gives. */
export interface SpaceAssignment {
  spaceId: string;
  space: string;
  role: string;
}

/**
 * The spaces an invitation assigns, named as the members table names a member's spaces
 * (`SpaceTilesOf`): their tiles, the first one's name with the role it gives (« Studio ·
 * Opérateur »: what the invitation grants is the row's point), the others counted, every space and
 * its role in the hover. A space the reader cannot see is named, without a tile.
 */
export function InvitationSpaces({ assignments }: { assignments: readonly SpaceAssignment[] }) {
  const spaces = useSpacesOf(assignments.map((assignment) => assignment.spaceId));
  const [lead, ...others] = assignments;
  if (!lead) return <CellEmpty />;
  const said = (assignment: SpaceAssignment) => `${assignment.space} · ${assignment.role}`;
  return (
    <NamedTileStack
      items={spaces}
      keyOf={(space) => space.id}
      render={(space, className) => <SpaceTile space={space} className={className} />}
      tileClass={STACK_TILE}
      name={said(lead)}
      nameTitle={said(lead)}
      others={others.length}
      othersLabel={assignments.map(said).join(", ")}
      className="text-xs"
      tilesTestId="space-tile-stack"
    />
  );
}
