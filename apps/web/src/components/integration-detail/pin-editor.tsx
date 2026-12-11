// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FormItem } from "@/components/app-ui/form-item";
import { OptionSelect } from "@/components/app-ui/option-select";
import type { ConsumingAgentSummary, IntegrationPin } from "@appstrate/shared-types";
import { ConfirmModal } from "../confirm-modal";
import { FormModal } from "../form-modal";
import { ConnectionCheckboxList, type PinnableConnection } from "./connection-checkbox-list";
import { useUpsertAdminPin } from "../../hooks/use-integrations";
import type { SettingLevel } from "../../lib/setting-level";
import { useWorkingSpaceWording } from "../../hooks/use-overview-mode";
import { errorMessage } from "../../lib/mutation-error";
import { unavailableConnectionIds } from "../../lib/connection-set";
import {
  ADDITIONS_REFUSAL_KEYS,
  PIN_MODE_HELP_KEYS,
  PIN_MODE_KEYS,
  PIN_MODES,
  PIN_SAVE_CONSEQUENCE_KEYS,
  initialPinDraft,
  pinDraftVerdict,
  type PinDraft,
  type PinMode,
} from "../../lib/admin-pin-payload";

/** A stored admin pin, the space's (with its agent's activity there) or the organization's. */
export type StoredPin = Pick<
  IntegrationPin,
  "agent_package_id" | "connection_ids" | "allow_additional_connections"
> &
  Partial<Pick<IntegrationPin, "agent_active">>;

/**
 * What changes with the level a pin is written at. The organization's consequences land in the team
 * spaces inheriting its pin; a space with its own pin keeps it.
 */
const LEVEL_KEYS = {
  space: {
    addTitle: "integration.admin.pinManagement.addTitle",
    editTitle: "integration.admin.pinManagement.editTitle",
    deleteTitle: "integration.admin.pinManagement.delete",
    deleteConfirm: "integration.admin.pinManagement.deleteConfirm",
    deleteOpen: "integration.admin.pinManagement.deleteOpenClearsChoices",
    deleteClosed: "integration.admin.pinManagement.deleteClosedDisablesSchedules",
    noPinnable: "integration.admin.pinManagement.noPinnableConnections",
    consequence: PIN_SAVE_CONSEQUENCE_KEYS,
  },
  organization: {
    addTitle: "agents:detail.connectionsTable.setOrganization",
    editTitle: "integration.admin.orgPin.editTitle",
    deleteTitle: "agents:detail.connectionsTable.removeOrganization",
    deleteConfirm: "integration.admin.orgPin.deleteConfirm",
    deleteOpen: "integration.admin.orgPin.deleteOpenClearsChoices",
    deleteClosed: "integration.admin.orgPin.deleteClosedDisablesSchedules",
    noPinnable: "integration.admin.orgPin.noPinnableConnections",
    consequence: {
      clears_choices: "integration.admin.orgPin.clearsMemberChoices",
      clears_choices_and_schedules: "integration.admin.orgPin.clearsMemberChoicesAndSchedules",
    },
  },
} as const satisfies Record<
  SettingLevel,
  { consequence: Record<keyof typeof PIN_SAVE_CONSEQUENCE_KEYS, string> } & Record<string, unknown>
>;

export interface PinForm {
  /** The pin edited, `null` for a new one. */
  pin: StoredPin | null;
  /** A new pin's starting set: the organization's a space replaces with its own. */
  prefill?: StoredPin;
  /** The agent of the pin edited, the one a new pin is for, or the agents without a pin. */
  agents: ConsumingAgentSummary[];
  /** A new pin's agent, fixed by the screen that opened the form (the agent's own page). */
  agentId?: string;
}

/**
 * The one way to delete a pin. A closed pin has no member choice to lose (the server purged them
 * when it was closed): only the schedules whose override narrowed its set are disabled. An open
 * one also takes the member choices that only narrowed it (all of them under an enforced default),
 * and may disable schedules.
 */
export function PinDeleteConfirm({
  pin,
  agent,
  level = "space",
  isPending,
  onClose,
  onConfirm,
}: {
  pin: StoredPin;
  agent: string;
  level?: SettingLevel;
  isPending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  return (
    <ConfirmModal
      open
      onClose={onClose}
      onConfirm={onConfirm}
      title={t(LEVEL_KEYS[level].deleteTitle)}
      description={t(LEVEL_KEYS[level].deleteConfirm, { agent })}
      confirmLabel={t("btn.remove", { ns: "common" })}
      isPending={isPending}
    >
      <p className="text-muted-foreground text-sm" data-testid="pin-delete-consequence">
        {t(
          pin.allow_additional_connections
            ? LEVEL_KEYS[level].deleteOpen
            : LEVEL_KEYS[level].deleteClosed,
        )}
      </p>
    </ConfirmModal>
  );
}

interface PinFormProps extends PinForm {
  packageId: string;
  /** Where the pin is written: the working space (default), or the organization. */
  level?: SettingLevel;
  /** The connections the pin may name: shared into the space, or with every team space. */
  connections: PinnableConnection[];
  enforcedDefault: boolean;
  onClose: () => void;
}

/** Adds or edits one pin: its agent, its set, its mode; one PUT on submit. */
export function PinFormModal({
  packageId,
  level = "space",
  pin,
  prefill,
  agents,
  agentId,
  connections,
  enforcedDefault,
  onClose,
}: PinFormProps) {
  const { t } = useTranslation("settings");
  const upsertPin = useUpsertAdminPin(packageId, level);
  const start = pin ?? prefill ?? null;
  const [draft, setDraft] = useState(() => ({
    ...initialPinDraft(start),
    ...(agentId !== undefined && { agent: agentId }),
  }));
  const unavailableIds = start
    ? unavailableConnectionIds(
        start.connection_ids,
        connections.map((c) => c.id),
      )
    : [];
  const verdict = pinDraftVerdict({
    stored: pin,
    connectionIds: draft.connectionIds,
    chosenMode: draft.chosenMode,
    enforcedDefault,
    unavailableIds,
    // The agents offered for a new pin are the active ones.
    agentInactive: pin?.agent_active === false,
  });
  const canSubmit = draft.agent !== "" && verdict.savable;
  return (
    <FormModal
      title={
        pin
          ? t(LEVEL_KEYS[level].editTitle, {
              agent: agents[0]?.display_name ?? pin.agent_package_id,
            })
          : t(LEVEL_KEYS[level].addTitle)
      }
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) return;
        upsertPin.mutate(
          { agentPackageId: draft.agent, body: verdict.body },
          { onSuccess: onClose },
        );
      }}
      isPending={upsertPin.isPending}
      error={upsertPin.error ? errorMessage(upsertPin.error) : null}
      submitLabel={pin ? undefined : t("integration.admin.pinManagement.add")}
      submitDisabled={!canSubmit}
      submitTestId="pin-form-submit"
    >
      <PinFormFields
        level={level}
        agentFixed={pin !== null || agentId !== undefined}
        agents={agents}
        connections={connections}
        unavailableIds={unavailableIds}
        draft={draft}
        verdict={verdict}
        onChange={(patch) => setDraft((previous) => ({ ...previous, ...patch }))}
      />
    </FormModal>
  );
}

/** The fields, without the dialog chrome (a dialog renders nothing without a DOM). */
export function PinFormFields({
  level = "space",
  agentFixed,
  agents,
  connections,
  unavailableIds,
  draft,
  verdict,
  onChange,
}: {
  level?: SettingLevel;
  /** An edited pin keeps its agent (another agent is another pin), and the agent's page pins that agent. */
  agentFixed: boolean;
  agents: PinForm["agents"];
  connections: PinnableConnection[];
  /** Stored members no longer shared: listed, ticked until unticked. */
  unavailableIds: string[];
  draft: PinDraft;
  verdict: ReturnType<typeof pinDraftVerdict>;
  onChange: (patch: Partial<PinDraft>) => void;
}) {
  const { t } = useTranslation("settings");
  const spaceWording = useWorkingSpaceWording("settings");
  return (
    <>
      <FormItem id="pin-form-agent" label={t("integration.admin.pinManagement.colAgent")}>
        <OptionSelect
          value={draft.agent}
          onValueChange={(agent) => onChange({ agent })}
          disabled={agentFixed}
          placeholder={t("integration.admin.pinManagement.chooseAgent")}
          data-testid="pin-form-agent"
          options={agents.map((a) => ({ value: a.agent_package_id, label: a.display_name }))}
        />
      </FormItem>

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-sm font-medium">
          {t("integration.admin.pinManagement.colConnections")}
        </legend>
        {connections.length === 0 && unavailableIds.length === 0 && (
          <p className="text-muted-foreground text-xs italic">{t(LEVEL_KEYS[level].noPinnable)}</p>
        )}
        <ConnectionCheckboxList
          idPrefix="pin-form-connection"
          connections={connections}
          unavailableIds={unavailableIds}
          value={draft.connectionIds}
          onChange={(connectionIds) => onChange({ connectionIds })}
        />
        {draft.connectionIds.length === 0 && (
          <p className="text-muted-foreground text-xs" data-testid="pin-form-none">
            {t("integration.admin.pinManagement.noneChecked")}
          </p>
        )}
      </fieldset>

      <div className="flex flex-col gap-1">
        <FormItem
          id="pin-form-mode"
          label={t("integration.admin.pinManagement.colMode")}
          hint={t(PIN_MODE_HELP_KEYS[verdict.mode])}
        >
          <OptionSelect
            value={verdict.mode}
            onValueChange={(value) => onChange({ chosenMode: value as PinMode })}
            data-testid="pin-form-mode"
            options={PIN_MODES.map((value) => ({
              value,
              label: t(PIN_MODE_KEYS[value]),
              disabled: value === "plus" && verdict.refusal !== null,
            }))}
          />
        </FormItem>
        {verdict.refusal && (
          <p className="text-muted-foreground text-xs" data-testid="pin-form-mode-refusal">
            {verdict.refusal === "inactive_agent"
              ? spaceWording(
                  ADDITIONS_REFUSAL_KEYS.inactive_agent,
                  "integration.admin.pinManagement.additionsInactiveAgentIn",
                )
              : t(ADDITIONS_REFUSAL_KEYS[verdict.refusal])}
          </p>
        )}
      </div>

      {verdict.consequence && (
        <p className="text-muted-foreground text-sm" data-testid="pin-form-consequence">
          {t(LEVEL_KEYS[level].consequence[verdict.consequence])}
        </p>
      )}
    </>
  );
}
