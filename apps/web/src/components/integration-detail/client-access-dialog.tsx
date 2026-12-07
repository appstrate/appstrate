// SPDX-License-Identifier: Apache-2.0

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Label } from "@appstrate/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { toggleVariants } from "@appstrate/ui/components/toggle";
import { FormModal } from "../form-modal";
import { TeamSpacesPicker } from "../team-spaces-picker";
import { useSpaces, useSpaceLabelOf } from "../../hooks/use-spaces";
import { usePermissions, useRowSpaceGrants } from "../../hooks/use-permissions";
import {
  useSetIntegrationOAuthClientAccess,
  type IntegrationClient,
} from "../../hooks/use-integrations";
import { errorMessage } from "../../lib/mutation-error";
import {
  accessNarrows,
  clientAccessOf,
  clientAccessRequests,
  clientDisplayName,
  normalizeClientAccess,
  reachesEverySpace,
  type ClientAccess,
} from "../../lib/integration-clients";

const PERSONAL_CHOICES = ["none", "all"] as const;

/**
 * « Gérer l'accès » of one OAuth client: the personal spaces (none or all) and the team spaces
 * (every one, or those ticked) it serves beside its home: `PUT .../access` for the axes, then `PUT`/`DELETE .../shares/{spaceId}` per chosen team space. Both
 * axes of the organization are `org-integrations:configure`'s; a team space is added only by whoever
 * configures the integration there. The org default keeps reaching every space while another client could replace it.
 */
export function ClientAccessDialog({
  packageId,
  client,
  orgDefaultLocked,
  onClose,
}: {
  packageId: string;
  client: IntegrationClient;
  /**
   * The client is the organization default and another client reaching every space could replace
   * it: narrowing it is refused (`default_client_in_use`). Without one, narrowing drops the flag.
   */
  orgDefaultLocked: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const personalLabelId = useId();
  const { can } = usePermissions();
  const grants = useRowSpaceGrants();
  const { data: spaces } = useSpaces();
  const homeLabel = useSpaceLabelOf()(client.home_space_id);
  const setAccess = useSetIntegrationOAuthClientAccess();
  const current = clientAccessOf(client);
  const [draft, setDraft] = useState<ClientAccess>(current);
  const configuresOrg = can("org-integrations:configure");
  const personalLabel = {
    none: t("integration.clients.accessDialog.personal.none"),
    all: t("integration.clients.accessDialog.personal.all"),
  };
  const personalHelp = {
    none: t("integration.clients.accessDialog.personal.noneHelp"),
    all: t("integration.clients.accessDialog.personal.allHelp"),
  };
  const next = normalizeClientAccess(draft, client.home_space_id);
  const narrows = accessNarrows(current, next);
  const defaultLocked = orgDefaultLocked && !reachesEverySpace(next);
  const teamSpaces = (spaces ?? []).filter(
    (space) => !space.personal && space.id !== client.home_space_id,
  );
  const requests = clientAccessRequests(
    current,
    next,
    teamSpaces.map((space) => space.id),
  );
  const rows = teamSpaces.map((space) => {
    const checked = draft.space_ids.includes(space.id);
    return {
      space,
      checked,
      // Adding a team space needs `integrations:configure` there; removing one is the client's governor's.
      disabled: !checked && !grants(space.id, "integrations:configure"),
    };
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setAccess.mutate(
      { params: { path: { packageId, clientId: client.client_ref } }, requests },
      { onSuccess: onClose },
    );
  };

  return (
    <FormModal
      onClose={onClose}
      title={t("integration.clients.accessDialog.title", { client: clientDisplayName(client) })}
      description={t("integration.clients.accessDialog.description", {
        space: homeLabel ?? t("integration.clients.owner.hidden"),
      })}
      onSubmit={submit}
      isPending={setAccess.isPending}
      error={setAccess.error ? errorMessage(setAccess.error) : null}
      submitLabel={t("btn.save", { ns: "common" })}
      submitDisabled={requests.length === 0 || defaultLocked}
      submitTestId={`oauth-client-access-save-${client.client_ref}`}
      formProps={{ className: "flex flex-col gap-5" }}
    >
      <section className="flex flex-col gap-2">
        <h3 id={personalLabelId} className="text-sm font-medium">
          {t("integration.clients.accessDialog.personalTitle")}
        </h3>
        <RadioGroup
          aria-labelledby={personalLabelId}
          className="grid grid-cols-2 gap-1"
          value={draft.personal_spaces}
          onValueChange={(value) =>
            setDraft((d) => ({ ...d, personal_spaces: value as ClientAccess["personal_spaces"] }))
          }
          disabled={!configuresOrg || setAccess.isPending}
        >
          {PERSONAL_CHOICES.map((choice) => (
            <Label key={choice} className="cursor-pointer">
              <RadioGroupItem
                value={choice}
                data-testid={`oauth-client-access-personal-${choice}`}
                className="peer sr-only"
              />
              <span
                className={cn(
                  toggleVariants({ variant: "outline" }),
                  "peer-focus-visible:ring-ring peer-data-checked:bg-accent peer-data-checked:text-accent-foreground w-full peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 peer-disabled:opacity-50",
                )}
              >
                {personalLabel[choice]}
              </span>
            </Label>
          ))}
        </RadioGroup>
        <p className="text-muted-foreground text-xs">{personalHelp[draft.personal_spaces]}</p>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t("integration.clients.accessDialog.teamsTitle")}</h3>
        <TeamSpacesPicker
          rows={rows}
          onToggle={(spaceId, checked) =>
            setDraft((d) => ({
              ...d,
              space_ids: checked
                ? [...d.space_ids, spaceId]
                : d.space_ids.filter((id) => id !== spaceId),
            }))
          }
          all={draft.all_team_spaces}
          onAllChange={
            configuresOrg ? (all) => setDraft((d) => ({ ...d, all_team_spaces: all })) : undefined
          }
          allSummary={t("integration.clients.accessDialog.allTeamsSummary")}
          disabled={setAccess.isPending}
          testId={`oauth-client-access-team-${client.client_ref}`}
        />
      </section>

      {!configuresOrg && (
        <p className="text-muted-foreground text-xs">
          {t("integration.clients.accessDialog.orgAxisNote")}
        </p>
      )}
      {defaultLocked && (
        <p
          className="text-destructive text-sm"
          data-testid={`oauth-client-access-default-locked-${client.client_ref}`}
        >
          {t("integration.clients.accessDialog.defaultLocked")}
        </p>
      )}
      {narrows && !defaultLocked && (
        <p
          className="text-warning text-sm"
          data-testid={`oauth-client-access-narrows-${client.client_ref}`}
        >
          {t("integration.clients.accessDialog.narrowWarning")}
        </p>
      )}
    </FormModal>
  );
}
