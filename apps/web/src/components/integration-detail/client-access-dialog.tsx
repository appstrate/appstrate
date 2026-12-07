// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { FormBody } from "../form-modal";
import { Modal } from "../modal";
import { ReachEditor } from "../reach-editor";
import { AudienceOwner } from "../package-audience/audience-owner";
import { useSpaces } from "../../hooks/use-spaces";
import { useReachSpaceTargets } from "../../hooks/use-reach-space-targets";
import { usePermissions } from "../../hooks/use-permissions";
import { useNarrowingGate } from "../../hooks/use-narrowing-gate";
import {
  useSetIntegrationOAuthClientAccess,
  type IntegrationClient,
} from "../../hooks/use-integrations";
import { errorMessage } from "../../lib/mutation-error";
import {
  clientDisplayName,
  clientSpaceRow,
  normalizeClientAccess,
  orgUnlocksSpaces,
  reachesEverySpace,
} from "../../lib/integration-clients";
import {
  accessAfterAxis,
  accessAfterToggle,
  sameAccess,
  type ReachAccess,
} from "../../lib/reach-axes";

/**
 * « Gérer l'accès… » of one OAuth client: its owner, then the personal spaces (none or all) and
 * the team spaces (every one, or those chosen) it serves beside its home, saved as one
 * `PUT .../access` and confirmed first when it narrows. Both axes of the organization are
 * `org-integrations:configure`'s; a team space is added only by whoever configures the
 * integration there, or by that organization administrator once an axis is in play. The dialog
 * holds the draft; the form renders it.
 */
export function ClientAccessDialog({
  packageId,
  client,
  orgDefault,
  orgDefaultLocked,
  onClose,
}: Omit<ClientAccessProps, "draft" | "onDraftChange">) {
  const { t } = useTranslation("settings");
  const setAccess = useSetIntegrationOAuthClientAccess();
  const [draft, setDraft] = useState(() => client.access);
  return (
    <Modal
      onClose={onClose}
      preventClose={setAccess.isPending}
      title={t("audience.title", { name: clientDisplayName(client) })}
      description={t("integration.clients.accessDialog.description")}
    >
      <ClientAccessForm
        packageId={packageId}
        client={client}
        orgDefault={orgDefault}
        orgDefaultLocked={orgDefaultLocked}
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
  /**
   * The client is the organization default and another client reaching every space could replace
   * it: narrowing it is refused (`default_client_in_use`).
   */
  orgDefaultLocked: boolean;
  draft: ReachAccess;
  onDraftChange: (next: ReachAccess) => void;
  onClose: () => void;
}

/** The dialog's body, apart from its frame: the owner, the editor on the draft and the save. */
export function ClientAccessForm({
  packageId,
  client,
  orgDefault,
  orgDefaultLocked,
  draft,
  onDraftChange,
  setAccess,
  onClose,
}: ClientAccessProps & { setAccess: ReturnType<typeof useSetIntegrationOAuthClientAccess> }) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const { data: listing } = useSpaces();
  const { targets, isLoading } = useReachSpaceTargets({ teamOnly: true });
  const configuresOrg = can("org-integrations:configure");
  const home = client.home_space_id;
  const teamSpaces = targets.filter((space) => space.id !== home);
  const teamSpaceIds = teamSpaces.map((space) => space.id);
  const stored = client.access;
  const current = normalizeClientAccess(stored, home);
  const next = normalizeClientAccess(draft, home);
  const defaultLocked = orgDefaultLocked && !reachesEverySpace(next);
  const orgUnlocked = orgUnlocksSpaces(configuresOrg, stored, draft);
  const owner = listing?.find((space) => space.id === home) ?? {
    name: t("integration.clients.owner.hidden"),
  };

  const gate = useNarrowingGate(
    current,
    teamSpaces,
    (body: ReachAccess) =>
      setAccess.mutate(
        { params: { path: { packageId, clientId: client.client_ref } }, body },
        { onSuccess: onClose },
      ),
    {
      consequence: t("integration.clients.accessDialog.narrowing"),
      noteOf: (body) =>
        orgDefault && !reachesEverySpace(body)
          ? t("integration.clients.accessDialog.defaultDrops")
          : null,
      pending: setAccess.isPending,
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
      error={setAccess.error ? errorMessage(setAccess.error) : null}
      submitLabel={t("btn.save", { ns: "common" })}
      submitDisabled={sameAccess(current, next) || defaultLocked || isLoading}
      submitTestId={`oauth-client-access-save-${client.client_ref}`}
      formProps={{
        className: "flex flex-col gap-5",
        "data-testid": `oauth-client-access-form-${client.client_ref}`,
      }}
    >
      <AudienceOwner space={owner} />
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
          note: defaultLocked && (
            <Alert
              size="sm"
              variant="destructive"
              data-testid={`oauth-client-access-default-locked-${client.client_ref}`}
            >
              <AlertDescription>
                {t("integration.clients.accessDialog.defaultLocked")}
              </AlertDescription>
            </Alert>
          ),
          testId: `oauth-client-access-team-${client.client_ref}`,
          rows: teamSpaces.map((space) => ({
            space,
            ...clientSpaceRow(
              stored.space_ids,
              draft.space_ids,
              space.id,
              space.governs("integrations:configure"),
              orgUnlocked,
            ),
          })),
          onToggle: (spaceId, checked) => onDraftChange(accessAfterToggle(draft, spaceId, checked)),
        }}
      />
      {gate.confirm}
    </FormBody>
  );
}
