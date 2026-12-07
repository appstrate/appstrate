// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { FormBody } from "../form-modal";
import { Modal } from "../modal";
import { ReachEditor } from "../reach-editor";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { useReachSpaceTargets } from "../../hooks/use-reach-space-targets";
import { usePermissions } from "../../hooks/use-permissions";
import {
  useSetIntegrationOAuthClientAccess,
  type IntegrationClient,
} from "../../hooks/use-integrations";
import { errorMessage } from "../../lib/mutation-error";
import {
  accessNarrows,
  clientAccessRequests,
  clientDisplayName,
  clientSpaceRow,
  normalizeClientAccess,
  orgUnlocksSpaces,
  reachesEverySpace,
  storedClientSpaceIds,
  type ClientAccess,
} from "../../lib/integration-clients";

const PERSONAL_CHOICES = ["none", "all"] as const;

/**
 * « Gérer l'accès » of one OAuth client: the personal spaces (none or all) and the team spaces
 * (every one, or those chosen) it serves beside its home: `PUT .../access` for the axes, then
 * `PUT`/`DELETE .../shares/{spaceId}` per chosen team space. Both axes of the organization are
 * `org-integrations:configure`'s; a team space is added only by whoever configures the
 * integration there, or by that organization administrator once an axis is in play. The org
 * default keeps reaching every space while another client could replace it.
 */
export function ClientAccessDialog({
  packageId,
  client,
  orgDefaultLocked,
  onClose,
}: ClientAccessProps) {
  const { t } = useTranslation("settings");
  const homeLabel = useSpaceLabelOf()(client.home_space_id);
  const setAccess = useSetIntegrationOAuthClientAccess();
  return (
    <Modal
      onClose={onClose}
      preventClose={setAccess.isPending}
      title={t("integration.clients.accessDialog.title", { client: clientDisplayName(client) })}
      description={t("integration.clients.accessDialog.description", {
        space: homeLabel ?? t("integration.clients.owner.hidden"),
      })}
    >
      <ClientAccessForm
        packageId={packageId}
        client={client}
        orgDefaultLocked={orgDefaultLocked}
        setAccess={setAccess}
        onClose={onClose}
      />
    </Modal>
  );
}

interface ClientAccessProps {
  packageId: string;
  client: IntegrationClient;
  /**
   * The client is the organization default and another client reaching every space could replace
   * it: narrowing it is refused (`default_client_in_use`). Without one, narrowing drops the flag.
   */
  orgDefaultLocked: boolean;
  onClose: () => void;
}

/** The dialog's body, apart from its frame: the draft, the editor and the save. */
export function ClientAccessForm({
  packageId,
  client,
  orgDefaultLocked,
  setAccess,
  onClose,
}: ClientAccessProps & { setAccess: ReturnType<typeof useSetIntegrationOAuthClientAccess> }) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const { targets, isLoading } = useReachSpaceTargets({ teamOnly: true });
  const [axes, setAxes] = useState({
    personal_spaces: client.personal_spaces,
    all_team_spaces: client.all_team_spaces,
  });
  /** The team spaces ticked once the reader touched one; until then, those the client serves. */
  const [picked, setPicked] = useState<string[] | null>(null);
  const configuresOrg = can("org-integrations:configure");
  const teamSpaces = targets.filter((space) => space.id !== client.home_space_id);
  const teamSpaceIds = teamSpaces.map((space) => space.id);
  const stored = storedClientSpaceIds(client, teamSpaceIds);
  const chosen = picked ?? stored;
  const draft: ClientAccess = { ...axes, space_ids: [...chosen] };
  const next = normalizeClientAccess(draft, client.home_space_id);
  const requests = clientAccessRequests(client, next, stored);
  const narrows = accessNarrows(client, next, requests);
  const defaultLocked = orgDefaultLocked && !reachesEverySpace(next);
  const orgUnlocked = orgUnlocksSpaces(configuresOrg, client, axes);
  const personalLabel = {
    none: t("integration.clients.accessDialog.personal.none"),
    all: t("integration.clients.accessDialog.personal.all"),
  };
  const personalHelp = {
    none: t("integration.clients.accessDialog.personal.noneHelp"),
    all: t("integration.clients.accessDialog.personal.allHelp"),
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setAccess.mutate(
      { params: { path: { packageId, clientId: client.client_ref } }, requests },
      { onSuccess: onClose },
    );
  };

  return (
    <FormBody
      onCancel={onClose}
      onSubmit={submit}
      isPending={setAccess.isPending}
      error={setAccess.error ? errorMessage(setAccess.error) : null}
      submitLabel={t("btn.save", { ns: "common" })}
      submitDisabled={requests.length === 0 || defaultLocked || isLoading}
      submitTestId={`oauth-client-access-save-${client.client_ref}`}
      formProps={{ className: "flex flex-col gap-5" }}
    >
      <ReachEditor
        personal={{
          title: t("reach.personal.title"),
          choices: PERSONAL_CHOICES.map((value) => ({ value, label: personalLabel[value] })),
          value: axes.personal_spaces,
          onChange: (value) => setAxes((a) => ({ ...a, personal_spaces: value })),
          help: personalHelp[axes.personal_spaces],
          disabled: !configuresOrg || setAccess.isPending,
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
          all: axes.all_team_spaces,
          onAllChange: configuresOrg
            ? (all) => setAxes((a) => ({ ...a, all_team_spaces: all }))
            : undefined,
          allHelp: t("integration.clients.accessDialog.allTeamsSummary"),
          loading: isLoading,
          disabled: setAccess.isPending,
          note: (
            <>
              {defaultLocked && (
                <Alert
                  size="sm"
                  variant="destructive"
                  data-testid={`oauth-client-access-default-locked-${client.client_ref}`}
                >
                  <AlertDescription>
                    {t("integration.clients.accessDialog.defaultLocked")}
                  </AlertDescription>
                </Alert>
              )}
              {narrows && !defaultLocked && (
                <Alert
                  size="sm"
                  variant="warning"
                  data-testid={`oauth-client-access-narrows-${client.client_ref}`}
                >
                  <AlertDescription>
                    {t("integration.clients.accessDialog.narrowWarning")}
                  </AlertDescription>
                </Alert>
              )}
            </>
          ),
          testId: `oauth-client-access-team-${client.client_ref}`,
          rows: teamSpaces.map((space) => ({
            space,
            ...clientSpaceRow(
              stored,
              chosen,
              space.id,
              space.governs("integrations:configure"),
              orgUnlocked,
            ),
          })),
          onToggle: (spaceId, checked) =>
            setPicked(checked ? [...chosen, spaceId] : chosen.filter((id) => id !== spaceId)),
        }}
      />
    </FormBody>
  );
}
