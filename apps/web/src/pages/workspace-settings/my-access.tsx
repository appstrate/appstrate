// SPDX-License-Identifier: Apache-2.0

/**
 * « Mon accès »: the reader's own standing, open to every member, in three blocks: the
 * organization role, one table of the role held in every space the reader can enter (the working
 * one marked « ici », except in « Tous les espaces »), then the rights the working space grants:
 * the one the settings' workspace selector shows. Read off what every member already holds:
 * the space listing (role and effective permissions in each space) and the organization listing
 * (org role). The role catalogue and its vocabulary are read only where the org role grants
 * `roles:read` (an org guest does not): a custom role's description and the matrix's full set of
 * rows come from there.
 */
import { useTranslation } from "react-i18next";
import { AppWindow } from "lucide-react";
import type { OrgRole } from "@appstrate/shared-types";
import type { components } from "../../api/client";
import { DataTable, type DataColumn } from "../../components/data-table";
import { MyAccessSkeleton, PermissionMatrixSkeleton } from "../../components/loading-skeletons";
import { EmptyState, ErrorState } from "../../components/page-states";
import { HereBadge } from "../../components/here-badge";
import { usePermissionMatrixGroups } from "../../components/permission-matrix-groups";
import { PermissionMatrix } from "../../components/permission-matrix";
import { SettingsGroup } from "../../components/settings/setting-row";
import { SkeletonLine } from "../../components/skeleton-line";
import { SpaceName } from "../../components/space-name";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { useHereSpaceId } from "../../hooks/use-overview-mode";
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
import { hasFullOrgAccess } from "../../lib/org-role";
import { isSpaceEnterable } from "../../lib/space-lists";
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

export function WorkspaceSettingsMyAccessPage() {
  const { t } = useTranslation(["settings", "common"]);
  // The route asks no permission, so its gate does not wait for a space: the page does.
  const { ready } = usePermissions();
  const spaceId = useCurrentSpaceId();
  const hereSpaceId = useHereSpaceId();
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
  const enterable = spaces.filter(isSpaceEnterable);
  const matrix = { space, roleLabel, orgPermissions: currentOrg?.permissions ?? [] };

  return (
    <>
      {currentOrg && (
        <SettingsGroup title={t("myAccess.orgRoleTitle")}>
          <p className="text-sm font-medium">{t(roleI18nKey(currentOrg.role))}</p>
          <p className="text-muted-foreground mt-1 max-w-2xl text-sm leading-relaxed">
            {t(ORG_ROLE_ADDS[currentOrg.role])}
          </p>
        </SettingsGroup>
      )}
      <SpacesTable
        spaces={enterable}
        hereSpaceId={hereSpaceId}
        catalogueReadable={catalogueReadable}
      />
      <SettingsGroup title={t("myAccess.permissionsTitle", { space: spaceLabel(space, t) })}>
        <GetMore space={space} orgRole={currentOrg?.role ?? null} />
        {catalogueReadable ? (
          <PermissionsWithVocabulary {...matrix} />
        ) : (
          <SpacePermissions {...matrix} />
        )}
      </SettingsGroup>
    </>
  );
}

/**
 * A preset's sentence; a custom role's own description, from the catalogue when it is readable.
 * Drawn under the role's name in a table cell.
 */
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
  const className = "text-muted-foreground text-sm leading-relaxed";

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
 * default or a per-member override), never the owner's; a space administrator holds every grant,
 * so there is nothing more to ask.
 */
function GetMore({ space, orgRole }: { space: Space; orgRole: OrgRole | null }) {
  const { t } = useTranslation("settings");
  const role = space.role;
  const spaceAdmin = role !== null && "preset_role" in role && role.preset_role === "admin";
  const sentence =
    spaceAdmin && hasFullOrgAccess(orgRole)
      ? "myAccess.fromOrgRole"
      : space.personal
        ? spaceAdmin
          ? "myAccess.personalAdminRoleSetByOrg"
          : "myAccess.personalRoleSetByOrg"
        : spaceAdmin
          ? null
          : "myAccess.askSpaceAdmin";
  if (!sentence) return null;
  return (
    <p className="text-muted-foreground mb-4 max-w-2xl text-sm leading-relaxed">{t(sentence)}</p>
  );
}

/**
 * The role held in every space the reader can enter, the working one included and marked « ici »
 * unless « Tous les espaces » hides it.
 */
function SpacesTable({
  spaces,
  hereSpaceId,
  catalogueReadable,
}: {
  spaces: Space[];
  /** The space « ici » names: none in « Tous les espaces » (`useHereSpaceId`). */
  hereSpaceId: string | null;
  catalogueReadable: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const title = t("myAccess.spacesTitle");
  const columns: DataColumn<Space>[] = [
    {
      id: "space",
      header: t("table.column.space", { ns: "common" }),
      width: 220,
      cell: (row) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <SpaceName space={row} />
          {row.id === hereSpaceId && <HereBadge />}
        </span>
      ),
    },
    {
      id: "role",
      header: t("spaceMembers.colRole"),
      width: 320,
      elastic: true,
      cell: (row) => (
        <div className="min-w-0 py-1">
          <p className="text-sm font-medium">
            {spaceRoleLabel(row.role, t) ?? t("spaceMembers.noRole")}
          </p>
          <RoleDescription role={row.role} catalogueReadable={catalogueReadable} />
        </div>
      ),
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

interface MatrixProps {
  space: Space;
  roleLabel: string;
  /** The org half of the reader's permissions (the org listing's), module grants included. */
  orgPermissions: readonly string[];
}

/**
 * Mounted only where the org role reads the vocabulary, so a guest fires no request it would be
 * refused. The matrix waits for it rather than drawing the held rows first.
 */
function PermissionsWithVocabulary(props: MatrixProps) {
  const { data: vocabulary, isPending } = useRoleVocabulary();
  if (isPending) return <PermissionMatrixSkeleton />;
  return <SpacePermissions {...props} vocabulary={vocabulary} />;
}

/**
 * The reader's column of the role matrix (`RoleMatrix`), in its words and groups: every space-level
 * permission of the vocabulary when it is readable, else the ones held. The space's set carries the
 * org half too (the server unions it into every row, module grants included): without the
 * vocabulary, the org listing's set (`orgPermissions`) is taken out, leaving the role's.
 */
function SpacePermissions({
  space,
  roleLabel,
  orgPermissions,
  vocabulary,
}: MatrixProps & { vocabulary?: Vocabulary }) {
  const { t } = useTranslation(["settings", "common"]);
  const held = new Set(space.permissions);
  const permissions = vocabulary
    ? vocabulary.flatMap((group) => group.permissions.map((entry) => entry.permission))
    : space.permissions.filter((permission) => !orgPermissions.includes(permission)).sort();
  const groups = usePermissionMatrixGroups<"self">(
    permissions,
    (permission) => held.has(permission),
    () => space.shows_studio,
  );

  return (
    <PermissionMatrix<"self">
      ariaLabel={t("myAccess.permissionsLabel")}
      firstHeader={t("roles.matrixPermission")}
      columns={[{ key: "self", label: roleLabel }]}
      groups={groups}
    />
  );
}
