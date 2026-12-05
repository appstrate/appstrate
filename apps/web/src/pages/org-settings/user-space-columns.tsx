// SPDX-License-Identifier: Apache-2.0

/**
 * One person's spaces, inside their detail: the space, how they reach it, and
 * as what. The role is the CONTROL when it is the caller's to change, which is
 * what makes this modal the place to manage someone's access rather than a
 * report about it.
 */
import { useTranslation } from "react-i18next";
import type { DataColumn } from "../../components/data-table";
import { CellText } from "../../components/table-cells";
import { SpaceNameOf } from "../../components/space-name";
import { useSpaceSeatColumns } from "../../components/space-seat-columns";
import type { SpaceRoleOption } from "../../hooks/use-roles";
import type { components } from "../../api/client";

type OrgMember = components["schemas"]["OrgMember"];
type OrgMemberSpace = components["schemas"]["OrgMemberSpace"];

export function useUserSpaceColumns({
  member,
  editable,
  roleOptions,
  isChangingRole,
  onChangeRole,
}: {
  /** The person whose spaces these are; their org role is what an `org_role` seat reads as. */
  member: Pick<OrgMember, "userId" | "role">;
  editable: (space: OrgMemberSpace) => boolean;
  roleOptions: SpaceRoleOption[];
  isChangingRole: boolean;
  onChangeRole: (space: OrgMemberSpace, value: string) => void;
}): DataColumn<OrgMemberSpace>[] {
  const { t } = useTranslation(["settings", "common"]);
  const seatColumns = useSpaceSeatColumns<OrgMemberSpace>({
    seat: (space) => ({
      userId: member.userId,
      org_role: member.role,
      source: space.source,
      role: space.role,
    }),
    seatName: (space) => space.name,
    editable,
    roleOptions,
    isChangingRole,
    onChangeRole,
  });

  return [
    {
      id: "space",
      header: t("source.space"),
      width: 120,
      elastic: true,
      cell: (space) => (
        <SpaceNameOf
          spaceId={space.id}
          className="font-medium"
          fallback={
            <CellText strong title={space.name}>
              {space.name}
            </CellText>
          }
        />
      ),
    },
    ...seatColumns,
  ];
}
