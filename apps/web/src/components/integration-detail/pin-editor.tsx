// SPDX-License-Identifier: Apache-2.0

import { FieldLegend } from "@appstrate/ui/components/field";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FormItem } from "@/components/app-ui/form-item";
import { OptionSelect } from "@/components/app-ui/option-select";
import type { ConsumingAgentSummary, IntegrationPin } from "@appstrate/shared-types";
import { ConfirmModal } from "../confirm-modal";
import { FormModal } from "../form-modal";
import { ConnectionCheckboxList, type PinnableConnection } from "./connection-checkbox-list";
import { useUpsertAdminPin, type ListedIntegrationPin } from "../../hooks/use-integrations";
import type { SettingLevel } from "../../lib/setting-level";
import { useWorkingSpaceWording } from "../../hooks/use-spans-spaces";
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

/** A stored admin pin: a space's (its own, or the organization's it inherits), or the organization's. */
export type EditorPin = Pick<
  IntegrationPin,
  "agent_package_id" | "connection_ids" | "allow_additional_connections" | "level"
> &
  Partial<Pick<ListedIntegrationPin, "agent_active" | "organization">>;

/**
 * The consequence sentences, by the level a pin is written at: the organization's land in the team
 * spaces inheriting its pin, a space with its own pin keeping it. The setting keeps its name.
 */
const LEVEL_KEYS = {
  space: {
    deleteConfirm: "integration.admin.pinManagement.deleteConfirm",
    deleteOpen: "integration.admin.pinManagement.deleteOpenClearsChoices",
    deleteClosed: "integration.admin.pinManagement.deleteClosedDisablesSchedules",
    noPinnable: "integration.admin.pinManagement.noPinnableConnections",
    enforcedDefault: ADDITIONS_REFUSAL_KEYS.enforced_default,
    consequence: PIN_SAVE_CONSEQUENCE_KEYS,
  },
  organization: {
    deleteConfirm: "integration.admin.orgPin.deleteConfirm",
    deleteOpen: "integration.admin.orgPin.deleteOpenClearsChoices",
    deleteClosed: "integration.admin.orgPin.deleteClosedDisablesSchedules",
    noPinnable: "integration.admin.organization.noPinnableConnections",
    enforcedDefault: "integration.admin.orgPin.additionsEnforcedDefault",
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
  pin: EditorPin | null;
  /** A new pin's starting set: the organization's a space replaces with its own. */
  prefill?: EditorPin;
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
  level,
  isPending,
  onClose,
  onConfirm,
}: {
  pin: EditorPin;
  agent: string;
  level: SettingLevel;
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
      title={t("integration.admin.pinManagement.delete")}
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
  level: SettingLevel;
  /** The connections the pin may name: shared into the space, or with every team space. */
  connections: PinnableConnection[];
  enforcedDefault: boolean;
  onClose: () => void;
}

/** Adds or edits one pin: its agent, its set, its mode; one PUT on submit. */
export function PinFormModal({
  packageId,
  level,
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
    inherited: prefill,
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
          ? t("integration.admin.pinManagement.editTitle", {
              agent: agents[0]?.display_name ?? pin.agent_package_id,
            })
          : t("integration.admin.pinManagement.addTitle")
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
  level,
  agentFixed,
  agents,
  connections,
  unavailableIds,
  draft,
  verdict,
  onChange,
}: {
  level: SettingLevel;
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
        <FieldLegend variant="label">
          {t("integration.admin.pinManagement.colConnections")}
        </FieldLegend>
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
              : verdict.refusal === "enforced_default"
                ? t(LEVEL_KEYS[level].enforcedDefault)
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
