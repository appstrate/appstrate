// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { FormBody } from "../form-modal";
import { Modal } from "../modal";
import { ReachEditor } from "../reach-editor";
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
  accessAfterMode,
  accessAfterToggle,
  chosenSpaceRow,
  reachMode,
  sameAccess,
  type ReachAccess,
} from "../../lib/reach-axes";
import { homeOnlyText } from "../../lib/reach-summary";
import { useIntegrationHome, type IntegrationHome } from "./use-integration-home";

/**
 * « Gérer l'accès… » of one OAuth client: the team spaces (its integration's home alone, the whole
 * organization, or those chosen) it serves, its integration's owner space first, ticked and locked
 * (none for a platform integration), saved as one `PUT .../access` and confirmed first when it
 * narrows. The team axis is `org-integrations:configure`'s; the chosen team spaces are the integration's governor's alone.
 * The dialog holds the draft and reads the integration's home; the form renders them.
 */
export function ClientAccessDialog({
  packageId,
  client,
  orgDefault,
  onClose,
}: Omit<ClientAccessProps, "draft" | "onDraftChange" | "integrationHome">) {
  const { t } = useTranslation("settings");
  const setAccess = useSetIntegrationOAuthClientAccess();
  const [draft, setDraft] = useState<ReachAccess>(() => client.access);
  const integrationHome = useIntegrationHome(packageId);
  return (
    <Modal
      onClose={onClose}
      preventClose={setAccess.isPending}
      title={t("audience.title", { name: clientDisplayName(client) })}
      description={t(
        integrationHome.unseen
          ? "integration.clients.accessDialog.descriptionUnseenHome"
          : "integration.clients.accessDialog.description",
      )}
    >
      <ClientAccessForm
        packageId={packageId}
        client={client}
        orgDefault={orgDefault}
        integrationHome={integrationHome}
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
  integrationHome: IntegrationHome;
  draft: ReachAccess;
  onDraftChange: (next: ReachAccess) => void;
  onClose: () => void;
}

/** The dialog's body, apart from its frame: the editor on the draft and the save. */
export function ClientAccessForm({
  packageId,
  client,
  orgDefault,
  integrationHome,
  draft,
  onDraftChange,
  setAccess,
  onClose,
}: ClientAccessProps & { setAccess: ReturnType<typeof useSetIntegrationOAuthClientAccess> }) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const { home, noHome, team, personal, targets, isLoading } = integrationHome;
  const configuresOrg = can("org-integrations:configure");
  const homeSpace = team ?? personal;
  // The home is always served: never in the access, it is the locked row the list opens on.
  const ownerRow = (space: NonNullable<typeof homeSpace>) => ({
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
  // No home to fall back on: an access with the axis off and no space chosen serves nothing.
  const reachesNoSpace = noHome && !next.all_team_spaces && next.space_ids.length === 0;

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
        team={{
          title: t("reach.team.title"),
          modes: {
            value: reachMode(draft),
            onChange: (mode) => onDraftChange(accessAfterMode(draft, stored, mode, teamSpaceIds)),
            // No home to fall back on: the client serves no space of its own.
            own: noHome ? undefined : { label: homeOnlyText(t, homeSpace ?? null) },
            allHelp: t("integration.clients.accessDialog.allTeamsSummary"),
            // The axis is the organization's.
            allLocked: !configuresOrg,
          },
          loading: isLoading,
          disabled: setAccess.isPending,
          note: (
            <>
              {!configuresOrg && (
                <Alert size="sm" role="note">
                  <AlertDescription>
                    {t("integration.clients.accessDialog.orgAxisNote")}
                  </AlertDescription>
                </Alert>
              )}
              {(defaultLocked || reachesNoSpace) && (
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
              )}
            </>
          ),
          testId: `oauth-client-access-team-${client.client_ref}`,
          rows: [
            ...(homeSpace ? [ownerRow(homeSpace)] : []),
            ...teamSpaces.map((space) => ({ space, ...chosenSpaceRow(draft, space.id) })),
          ],
          onToggle: (spaceId, checked) => onDraftChange(accessAfterToggle(draft, spaceId, checked)),
        }}
      />
      {gate.confirm}
    </FormBody>
  );
}
