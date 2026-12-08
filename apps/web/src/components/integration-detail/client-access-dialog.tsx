// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { FormBody } from "../form-modal";
import { Modal } from "../modal";
import { ReachEditor } from "../reach-editor";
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
 * « Gérer l'accès… » of one OAuth client: the personal spaces (none or all) and the team spaces
 * (every one, or those chosen) it serves, its integration's owner space first in its section,
 * ticked and locked (none for a platform integration), saved as one `PUT .../access` and
 * confirmed first when it narrows. Both axes of the organization are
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
  const { unseen } = useIntegrationHome(packageId);
  return (
    <Modal
      onClose={onClose}
      preventClose={setAccess.isPending}
      title={t("audience.title", { name: clientDisplayName(client) })}
      description={t(
        unseen
          ? "integration.clients.accessDialog.descriptionUnseenHome"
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

/**
 * The integration's home as the dialog draws it: a team row, a personal row, or neither. `unseen`:
 * an organization integration whose home the reader cannot see, which the description names.
 */
function useIntegrationHome(packageId: string) {
  const { data: listing } = useSpaces();
  const integration = libraryRow(useCatalogueLibrary().data, packageId);
  const { targets, isLoading } = useReachSpaceTargets({ teamOnly: true });
  // A platform integration has no home, hence no owner: its clients serve their access alone.
  const noHome = integration?.source === "system";
  const home = integration?.home_space_id ?? null;
  const team = targets.find((space) => space.id === home);
  const listed = listing?.find((space) => space.id === home);
  const personal = listed?.personal ? listed : undefined;
  return {
    home,
    noHome,
    team,
    personal,
    unseen: !!integration && !noHome && !team && !personal,
    targets,
    isLoading,
  };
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

/** The dialog's body, apart from its frame: the editor on the draft and the save. */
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
  const { home, noHome, team, personal, targets, isLoading } = useIntegrationHome(packageId);
  const configuresOrg = can("org-integrations:configure");
  // The home is always served: never in the access, it is the locked row its section opens on.
  const ownerRow = (space: NonNullable<typeof team | typeof personal>) => ({
    space,
    checked: true,
    disabled: true,
    owner: true,
  });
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
          owner: personal && ownerRow(personal),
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
          rows: [
            ...(team ? [ownerRow(team)] : []),
            ...teamSpaces.map((space) => ({ space, checked: draft.space_ids.includes(space.id) })),
          ],
          onToggle: (spaceId, checked) => {
            if (spaceId !== home) onDraftChange(accessAfterToggle(draft, spaceId, checked));
          },
        }}
      />
      {gate.confirm}
    </FormBody>
  );
}
