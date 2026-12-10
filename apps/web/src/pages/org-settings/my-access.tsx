// SPDX-License-Identifier: Apache-2.0

/**
 * « Mon accès »: the reader's own standing in the organization, open to every member: the
 * organization role, then one table of the role held in every space the reader can enter, each row
 * opening the rights that space grants in a modal (`?spaceRights=<id>`, where a refusal links).
 * Read off what every member already holds: the space listing (role and effective permissions in
 * each space) and the organization listing (org role). The role catalogue and its vocabulary are
 * read only where the org role grants `roles:read` (an org guest does not): a custom role's
 * description and the matrix's full set of rows come from there.
 */
import { useTranslation } from "react-i18next";
import { AppWindow } from "lucide-react";
import type { OrgRole } from "@appstrate/shared-types";
import type { components } from "../../api/client";
import { DataTable, type DataColumn } from "../../components/data-table";
import { MyAccessSkeleton, PermissionMatrixSkeleton } from "../../components/loading-skeletons";
import { Modal } from "../../components/modal";
import { EmptyState, ErrorState } from "../../components/page-states";
import { errorMessage } from "../../lib/mutation-error";
import { usePermissionMatrixGroups } from "../../components/permission-matrix-groups";
import { PermissionMatrix } from "../../components/permission-matrix";
import { SettingsGroup } from "../../components/settings/setting-row";
import { SkeletonLine } from "../../components/skeleton-line";
import { SpaceName } from "../../components/space-name";
import { useOrg } from "../../hooks/use-org";
import { roleI18nKey } from "../../hooks/use-permissions";
import {
  spaceRoleDescription,
  spaceRoleLabel,
  useRoles,
  useRoleVocabulary,
  type RoleObject,
} from "../../hooks/use-roles";
import { useSpaces } from "../../hooks/use-spaces";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { hasFullOrgAccess } from "../../lib/org-role";
import { MY_ACCESS_SPACE_PARAM } from "../../lib/role-refusal";
import { isSpaceEnterable } from "../../lib/space-lists";
import { spaceLabel } from "../../lib/space-label";

type Space = components["schemas"]["SpaceObject"];
type Vocabulary = components["schemas"]["RoleVocabularyGroup"][];

export function OrgSettingsMyAccessPage() {
  const { t } = useTranslation(["settings", "common"]);
  const { currentOrg } = useOrg();
  const { data: spaces, error } = useSpaces();
  // Spaces listed without being entered (a closed space not joined) carry no role: left out, and
  // a link naming one opens nothing.
  const enterable = spaces?.filter(isSpaceEnterable);
  const rights = useUrlModalTarget(MY_ACCESS_SPACE_PARAM, enterable);
  const opened = rights.target;

  if (error) return <ErrorState error={error} />;
  if (!currentOrg || !enterable) return <MyAccessSkeleton />;

  const catalogueReadable = currentOrg.permissions.includes("roles:read");

  return (
    <>
      <SettingsGroup title={t("myAccess.orgRoleTitle")}>
        <p className="text-sm font-medium">{t(roleI18nKey(currentOrg.role))}</p>
        <p className="text-muted-foreground mt-1 max-w-2xl text-sm leading-relaxed">
          {t(`orgSettings.roleHint.${currentOrg.role}`)}
        </p>
      </SettingsGroup>
      <SpacesTable
        spaces={enterable}
        catalogueReadable={catalogueReadable}
        onOpen={(space) => rights.open(space.id)}
      />
      {opened && (
        <Modal
          onClose={rights.close}
          title={t("myAccess.permissionsTitle", { space: spaceLabel(opened, t) })}
          className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-2xl"
        >
          <div className="min-h-0 overflow-y-auto">
            <SpaceRights
              space={opened}
              orgRole={currentOrg.role}
              orgPermissions={currentOrg.permissions}
              catalogueReadable={catalogueReadable}
            />
          </div>
        </Modal>
      )}
    </>
  );
}

/**
 * The rights one space grants the reader: the role (name and description), whom to ask for more,
 * then the reader's column of the role matrix.
 */
export function SpaceRights({
  space,
  orgRole,
  orgPermissions,
  catalogueReadable,
}: {
  space: Space;
  orgRole: OrgRole;
  /** The org half of the reader's permissions (the org listing's), module grants included. */
  orgPermissions: readonly string[];
  catalogueReadable: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const matrix = { space, roleLabel: roleLabelOf(space, t), orgPermissions };
  return (
    <>
      <div className="mb-4">
        <RoleCell space={space} catalogueReadable={catalogueReadable} />
      </div>
      <GetMore space={space} orgRole={orgRole} />
      {catalogueReadable ? (
        <PermissionsWithVocabulary {...matrix} />
      ) : (
        <SpacePermissions {...matrix} />
      )}
    </>
  );
}

function roleLabelOf(space: Space, t: (key: string) => string): string {
  return spaceRoleLabel(space.role, t) ?? t("spaceMembers.noRole");
}

/** The role's name over its description, as a table row and the rights modal draw it. */
function RoleCell({ space, catalogueReadable }: { space: Space; catalogueReadable: boolean }) {
  const { t } = useTranslation(["settings", "common"]);
  return (
    <div className="min-w-0 py-1">
      <p className="text-sm font-medium">{roleLabelOf(space, t)}</p>
      <RoleDescription role={space.role} catalogueReadable={catalogueReadable} />
    </div>
  );
}

/**
 * A preset's sentence; a custom role's own description, from the catalogue when it is readable.
 * Drawn under the role's name.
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
  const { data: catalogue, isLoading, error } = useRoles(catalogueReadable && customId !== null);
  const className = "text-muted-foreground text-sm leading-relaxed";

  if (!role) return null;
  if ("preset_role" in role)
    return <p className={className}>{t(`roles.presetDesc.${role.preset_role}`)}</p>;
  // A disabled query still answers from the cache: an org role without `roles:read` reads none.
  if (!catalogueReadable) return null;
  // Inline: the description sits in a table cell and a modal line.
  if (error) return <p className="text-destructive text-sm">{errorMessage(error)}</p>;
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
function GetMore({ space, orgRole }: { space: Space; orgRole: OrgRole }) {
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

/** The role held in every space the reader can enter, in listing order; a row opens its rights. */
function SpacesTable({
  spaces,
  catalogueReadable,
  onOpen,
}: {
  spaces: Space[];
  catalogueReadable: boolean;
  onOpen: (space: Space) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const title = t("myAccess.spacesTitle");
  const columns: DataColumn<Space>[] = [
    {
      id: "space",
      header: t("table.column.space", { ns: "common" }),
      width: 220,
      // On a phone the role, what the page is read for, stays on screen beside the space.
      narrowWidth: 120,
      cell: (row) => <SpaceName space={row} />,
    },
    {
      id: "role",
      header: t("spaceMembers.colRole"),
      width: 320,
      narrowWidth: 220,
      elastic: true,
      cell: (row) => <RoleCell space={row} catalogueReadable={catalogueReadable} />,
    },
  ];
  return (
    <SettingsGroup
      title={title}
      // A row's click is its only action; the sentence says what it opens.
      description={spaces.length > 0 ? t("myAccess.spacesHint") : undefined}
    >
      <DataTable
        tableId="my-access-spaces"
        label={title}
        columns={columns}
        rows={spaces}
        rowKey={(row) => row.id}
        rowAction={onOpen}
        rowLabel={(row) => t("myAccess.openRights", { space: spaceLabel(row, t) })}
        empty={<EmptyState message={t("myAccess.noSpaces")} icon={AppWindow} compact />}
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
  const { data: vocabulary, isPending, error } = useRoleVocabulary();
  if (error) return <ErrorState error={error} compact />;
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
