// SPDX-License-Identifier: Apache-2.0

/**
 * « Mon accès »: the reader's own standing in the space at hand, open to every member. Read off
 * what every member already holds: the space listing (role and effective permissions in each
 * space) and the organization listing (org role). The role catalogue and its vocabulary are read
 * only where the org role grants `roles:read` (an org guest does not): a custom role's
 * description and the matrix's full set of rows come from there.
 */
import { useTranslation } from "react-i18next";
import { AppWindow } from "lucide-react";
import { ORG_LEVEL_PERMISSIONS } from "@appstrate/core/permissions";
import type { OrgRole } from "@appstrate/shared-types";
import type { components } from "../../api/client";
import { DataTable, type DataColumn } from "../../components/data-table";
import { MyAccessSkeleton } from "../../components/loading-skeletons";
import { EmptyState, ErrorState } from "../../components/page-states";
import { PermissionMark } from "../../components/permission-mark";
import { PermissionMatrix } from "../../components/permission-matrix";
import { SettingsGroup } from "../../components/settings/setting-row";
import { SkeletonLine } from "../../components/skeleton-line";
import { SpaceName } from "../../components/space-name";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { useOrg } from "../../hooks/use-org";
import { roleI18nKey, usePermissions } from "../../hooks/use-permissions";
import {
  spaceRoleDescription,
  spaceRoleLabel,
  useRoles,
  useRoleVocabulary,
  type RoleObject,
} from "../../hooks/use-roles";
import { useSpaces } from "../../hooks/use-spaces";
import {
  groupPermissionsByResource,
  permissionLabel,
  permissionResourceLabel,
} from "../../lib/permission-labels";
import { hasFullOrgAccess } from "../../lib/org-role";
import { spaceLabel } from "../../lib/space-label";

type Space = components["schemas"]["SpaceObject"];
type Vocabulary = components["schemas"]["RoleVocabularyGroup"][];

/** What each org role adds outside the spaces (`*_ORG_PERMISSIONS`, apps/api/src/lib/permissions.ts). */
const ORG_ROLE_ADDS: Record<OrgRole, string> = {
  owner: "myAccess.orgRoleAdds.owner",
  admin: "myAccess.orgRoleAdds.admin",
  member: "myAccess.orgRoleAdds.member",
  guest: "myAccess.orgRoleAdds.guest",
};

const ORG_LEVEL: ReadonlySet<string> = ORG_LEVEL_PERMISSIONS;

export function WorkspaceSettingsMyAccessPage() {
  const { t } = useTranslation(["settings", "common"]);
  // The route asks no permission, so its gate does not wait for a space: the page does.
  const { ready } = usePermissions();
  const spaceId = useCurrentSpaceId();
  const { data: spaces, error } = useSpaces();
  const { currentOrg } = useOrg();
  const space = spaces?.find((row) => row.id === spaceId);

  if (error) return <ErrorState error={error} />;
  if (!ready) return <MyAccessSkeleton />;
  if (!space || !spaces) {
    return <EmptyState message={t("spaces.noSpaceSelected")} icon={AppWindow} />;
  }

  const catalogueReadable = currentOrg?.permissions.includes("roles:read") ?? false;
  const roleLabel = spaceRoleLabel(space.role, t) ?? t("spaceMembers.noRole");
  // Spaces listed without being entered (a closed space not joined) carry no role: left out.
  const otherSpaces = spaces.filter(
    (row) => row.id !== space.id && row.access === "member" && row.role !== null,
  );

  return (
    <>
      <SettingsGroup title={t("myAccess.roleTitle", { space: spaceLabel(space, t) })}>
        <p className="text-sm font-medium">{roleLabel}</p>
        <RoleDescription role={space.role} catalogueReadable={catalogueReadable} />
        <GetMore space={space} orgRole={currentOrg?.role ?? null} />
      </SettingsGroup>
      {currentOrg && (
        <SettingsGroup title={t("myAccess.orgRoleTitle")}>
          <p className="text-sm font-medium">{t(roleI18nKey(currentOrg.role))}</p>
          <p className="text-muted-foreground mt-1 max-w-2xl text-sm leading-relaxed">
            {t(ORG_ROLE_ADDS[currentOrg.role])}
          </p>
        </SettingsGroup>
      )}
      {otherSpaces.length > 0 && <OtherSpaces spaces={otherSpaces} />}
      <SettingsGroup title={t("myAccess.permissionsTitle")}>
        {catalogueReadable ? (
          <PermissionsWithVocabulary space={space} roleLabel={roleLabel} />
        ) : (
          <SpacePermissions space={space} roleLabel={roleLabel} />
        )}
      </SettingsGroup>
    </>
  );
}

/** A preset's sentence; a custom role's own description, from the catalogue when it is readable. */
function RoleDescription({
  role,
  catalogueReadable,
}: {
  role: Space["role"];
  catalogueReadable: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const customId = role && "custom_role_id" in role ? role.custom_role_id : null;
  const { data: catalogue, isLoading } = useRoles(catalogueReadable && customId !== null);
  const className = "text-muted-foreground mt-1 max-w-2xl text-sm leading-relaxed";

  if (!role) return null;
  if ("preset_role" in role)
    return <p className={className}>{t(`roles.presetDesc.${role.preset_role}`)}</p>;
  // A disabled query still answers from the cache: an org role without `roles:read` reads none.
  if (!catalogueReadable) return null;
  if (isLoading) return <SkeletonLine className={`${className} w-72 max-w-full`} />;
  const entry = catalogue?.find((r: RoleObject) => r.kind === "custom" && r.id === customId);
  const description = entry ? spaceRoleDescription(entry, t) : null;
  return description ? <p className={className}>{description}</p> : null;
}

/**
 * Who to ask for more. An org owner or admin holds `admin` in every team space and in their own
 * personal space by that org role alone (`resolveSpaceRole`, apps/api/src/lib/space-role.ts): the
 * role comes from there. Otherwise a personal space's role is the organization's setting (its
 * default or a per-member override), never the owner's; a space administrator holds every grant.
 */
function GetMore({ space, orgRole }: { space: Space; orgRole: OrgRole | null }) {
  const { t } = useTranslation("settings");
  const role = space.role;
  const spaceAdmin = role !== null && "preset_role" in role && role.preset_role === "admin";
  const sentence =
    spaceAdmin && hasFullOrgAccess(orgRole)
      ? "myAccess.fromOrgRole"
      : space.personal
        ? "myAccess.personalRoleSetByOrg"
        : spaceAdmin
          ? null
          : "myAccess.askSpaceAdmin";
  if (!sentence) return null;
  return (
    <p className="text-muted-foreground mt-3 max-w-2xl text-sm leading-relaxed">{t(sentence)}</p>
  );
}

function OtherSpaces({ spaces }: { spaces: Space[] }) {
  const { t } = useTranslation(["settings", "common"]);
  const title = t("myAccess.otherSpacesTitle");
  const columns: DataColumn<Space>[] = [
    {
      id: "space",
      header: t("table.column.space", { ns: "common" }),
      width: 160,
      elastic: true,
      cell: (row) => <SpaceName space={row} />,
    },
    {
      id: "role",
      header: t("spaceMembers.colRole"),
      width: 200,
      cell: (row) => spaceRoleLabel(row.role, t),
    },
  ];
  return (
    <SettingsGroup title={title}>
      <DataTable
        tableId="my-access-spaces"
        label={title}
        columns={columns}
        rows={spaces}
        rowKey={(row) => row.id}
      />
    </SettingsGroup>
  );
}

/** Mounted only where the org role reads the vocabulary, so a guest fires no request it would be refused. */
function PermissionsWithVocabulary(props: { space: Space; roleLabel: string }) {
  const { data: vocabulary } = useRoleVocabulary();
  return <SpacePermissions {...props} vocabulary={vocabulary} />;
}

/**
 * The reader's column of the role matrix (`RoleMatrix`), in its words and groups: every space-level
 * permission of the vocabulary when it is readable, else the ones held. The space's set carries the
 * org half too (the server unions it into every row): only the space-level ones are the role's.
 */
function SpacePermissions({
  space,
  roleLabel,
  vocabulary,
}: {
  space: Space;
  roleLabel: string;
  vocabulary?: Vocabulary;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const held = new Set(space.permissions);
  const permissions = vocabulary
    ? vocabulary.flatMap((group) => group.permissions.map((entry) => entry.permission))
    : space.permissions.filter((permission) => !ORG_LEVEL.has(permission)).sort();

  return (
    <PermissionMatrix<"self">
      ariaLabel={t("myAccess.permissionsLabel")}
      firstHeader={t("roles.matrixPermission")}
      columns={[{ key: "self", label: roleLabel }]}
      groups={[
        ...groupPermissionsByResource(permissions).map(([resource, group]) => ({
          label: permissionResourceLabel(resource, t),
          rows: group.map((permission) => ({
            key: permission,
            label: permissionLabel(permission, t),
            title: permission,
            cell: () => <PermissionMark granted={held.has(permission)} />,
          })),
        })),
        {
          label: t("products.studio", { ns: "common" }),
          rows: [
            {
              key: "shows_studio",
              label: t("roles.showsStudio"),
              cell: () => <PermissionMark granted={space.shows_studio} />,
            },
          ],
        },
      ]}
    />
  );
}
