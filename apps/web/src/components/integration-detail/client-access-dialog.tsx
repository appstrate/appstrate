// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { FormBody } from "../form-modal";
import { Modal } from "../modal";
import { ReachEditor } from "../reach-editor";
import { AudienceOwner, AudienceOwnerSkeleton } from "../package-audience/audience-owner";
import { useSpaces } from "../../hooks/use-spaces";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { useReachSpaceTargets } from "../../hooks/use-reach-space-targets";
import { usePermissions } from "../../hooks/use-permissions";
import { useNarrowingGate } from "../../hooks/use-narrowing-gate";
import {
  useSetIntegrationOAuthClientAccess,
  type IntegrationClient,
} from "../../hooks/use-integrations";
import {
  clientDisplayName,
  normalizeClientAccess,
  reachesEverySpace,
} from "../../lib/integration-clients";
import {
  accessAfterAxis,
  accessAfterToggle,
  sameAccess,
  type ReachAccess,
} from "../../lib/reach-axes";

/**
 * « Gérer l'accès… » of one OAuth client: its integration's owner (none for a platform
 * integration), then the personal spaces (none or all) and the team spaces (every one, or those chosen) it serves beside that owner, saved as
 * one `PUT .../access` and confirmed first when it narrows. Both axes of the organization are
 * `org-integrations:configure`'s; the chosen team spaces are the integration's governor's alone.
 * The dialog holds the draft; the form renders it.
 */
export function ClientAccessDialog({
  packageId,
  client,
  orgDefault,
  onClose,
}: Omit<ClientAccessProps, "draft" | "onDraftChange">) {
  const { t } = useTranslation("settings");
  const setAccess = useSetIntegrationOAuthClientAccess();
  const [draft, setDraft] = useState(() => client.access);
  const integration = libraryRow(useCatalogueLibrary().data, packageId);
  return (
    <Modal
      onClose={onClose}
      preventClose={setAccess.isPending}
      title={t("audience.title", { name: clientDisplayName(client) })}
      description={t(
        integration?.source === "system"
          ? "integration.clients.accessDialog.descriptionNoHome"
          : "integration.clients.accessDialog.description",
      )}
    >
      <ClientAccessForm
        packageId={packageId}
        client={client}
        orgDefault={orgDefault}
        draft={draft}
        onDraftChange={setDraft}
        setAccess={setAccess}
        onClose={onClose}
      />
    </Modal>
  );
}

interface ClientAccessProps {
  packageId: string;
  client: IntegrationClient;
  /** The client is the organization default: a save that stops reaching every space drops it. */
  orgDefault: boolean;
  draft: ReachAccess;
  onDraftChange: (next: ReachAccess) => void;
  onClose: () => void;
}

/** The dialog's body, apart from its frame: the integration's owner, the editor on the draft and the save. */
export function ClientAccessForm({
  packageId,
  client,
  orgDefault,
  draft,
  onDraftChange,
  setAccess,
  onClose,
}: ClientAccessProps & { setAccess: ReturnType<typeof useSetIntegrationOAuthClientAccess> }) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const { data: listing } = useSpaces();
  const libraryQuery = useCatalogueLibrary();
  const library = libraryQuery.data;
  const { targets, isLoading } = useReachSpaceTargets({ teamOnly: true });
  const configuresOrg = can("org-integrations:configure");
  const integration = libraryRow(library, packageId);
  // A platform integration has no home, hence no owner: its clients serve their access alone.
  const noHome = integration?.source === "system";
  // The home when the caller sees it (null too for a platform integration): kept off the team rows.
  const home = integration?.home_space_id ?? null;
  const owner =
    listing?.find((space) => space.id === home) ??
    library?.spaces.find((space) => space.id === home);
  const teamSpaces = targets.filter((space) => space.id !== home);
  const teamSpaceIds = teamSpaces.map((space) => space.id);
  const stored = client.access;
  const current = normalizeClientAccess(stored, home);
  const next = normalizeClientAccess(draft, home);
  const defaultLocked = client.default_in_use && !reachesEverySpace(next);
  // No home to fall back on: an access with both axes off and no space chosen serves nothing.
  const reachesNoSpace =
    noHome && !next.all_personal_spaces && !next.all_team_spaces && next.space_ids.length === 0;

  const gate = useNarrowingGate(
    current,
    teamSpaces,
    async (body: ReachAccess) => {
      await setAccess.mutateAsync({
        params: { path: { packageId, clientId: client.client_ref } },
        body,
      });
      onClose();
    },
    {
      consequence: t("integration.clients.accessDialog.narrowing"),
      noteOf: (body) =>
        orgDefault && !reachesEverySpace(body)
          ? t("integration.clients.accessDialog.defaultDrops")
          : null,
      draft,
    },
  );

  return (
    <FormBody
      onCancel={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        gate.request(next);
      }}
      isPending={setAccess.isPending}
      error={gate.error}
      submitLabel={t("btn.save", { ns: "common" })}
      submitDisabled={sameAccess(current, next) || defaultLocked || reachesNoSpace || isLoading}
      submitTestId={`oauth-client-access-save-${client.client_ref}`}
      formProps={{
        className: "flex flex-col gap-5",
        "data-testid": `oauth-client-access-form-${client.client_ref}`,
      }}
    >
      {libraryQuery.isPending ? (
        <AudienceOwnerSkeleton />
      ) : (
        owner && <AudienceOwner space={owner} />
      )}
      <ReachEditor
        personal={{
          title: t("reach.personal.title"),
          value: draft.all_personal_spaces,
          onChange: configuresOrg
            ? (all) => onDraftChange({ ...draft, all_personal_spaces: all })
            : undefined,
          label: t("reach.personal.label"),
          help: t("integration.clients.accessDialog.personal.allHelp"),
          note: !configuresOrg && (
            <Alert size="sm" role="note">
              <AlertDescription>
                {t("integration.clients.accessDialog.orgAxisNote")}
              </AlertDescription>
            </Alert>
          ),
          testId: "oauth-client-access-personal",
        }}
        team={{
          title: t("reach.team.title"),
          all: draft.all_team_spaces,
          onAllChange: configuresOrg
            ? (all) => onDraftChange(accessAfterAxis(draft, stored, all, teamSpaceIds))
            : undefined,
          allHelp: t("integration.clients.accessDialog.allTeamsSummary"),
          loading: isLoading,
          disabled: setAccess.isPending,
          note: (defaultLocked || reachesNoSpace) && (
            <Alert
              size="sm"
              variant="destructive"
              data-testid={
                defaultLocked
                  ? `oauth-client-access-default-locked-${client.client_ref}`
                  : `oauth-client-access-no-space-${client.client_ref}`
              }
            >
              <AlertDescription>
                {t(
                  defaultLocked
                    ? "integration.clients.accessDialog.defaultLocked"
                    : "integration.clients.accessDialog.reachesNoSpace",
                )}
              </AlertDescription>
            </Alert>
          ),
          testId: `oauth-client-access-team-${client.client_ref}`,
          rows: teamSpaces.map((space) => ({ space, checked: draft.space_ids.includes(space.id) })),
          onToggle: (spaceId, checked) => onDraftChange(accessAfterToggle(draft, spaceId, checked)),
        }}
      />
      {gate.confirm}
    </FormBody>
  );
}
