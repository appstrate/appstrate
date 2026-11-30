// SPDX-License-Identifier: Apache-2.0

import type { Translate } from "./ui-labels.ts";
import type { PickerReasonKind } from "./model-picker-groups.ts";
import type { ModelPickerLabels } from "./model-picker.tsx";

/**
 * Wire every label of the model picker from one i18n key family, so the dashboard's pickers and
 * the chat's cannot drift apart (same pattern as `buildGenerationLabels`). `t` is bound to a
 * namespace that resolves `modelPicker.*` (`settings`, a boot namespace).
 */
export function buildModelPickerLabels(t: Translate<Record<string, string>>): ModelPickerLabels {
  const reasons: Record<PickerReasonKind, string> = {
    disabled: t("providers.state.disabled"),
    orgUnavailable: t("modelPicker.reason.orgUnavailable"),
    orgConnectionMissing: t("modelPicker.reason.orgConnectionMissing"),
    orgSuspended: t("modelPicker.reason.orgSuspended"),
    personalRequired: t("modelPicker.reason.personalRequired"),
    personalReconnect: t("modelPicker.reason.personalReconnect"),
    personalSuspended: t("modelPicker.reason.personalSuspended"),
    membersProvide: t("modelPicker.reason.membersProvide"),
  };
  return {
    kinds: {
      org: t("modelPicker.kind.org"),
      personalKey: t("providers.type.personalKey"),
      personalSubscription: t("providers.type.subscription"),
      system: t("providers.type.system"),
    },
    reasons,
    isDefault: t("models.default"),
    search: t("modelPicker.search"),
    empty: t("modelPicker.empty"),
    placeholder: t("modelPicker.placeholder"),
    gone: t("modelPicker.gone"),
    fix: (fix, service) => {
      if (fix === "add") {
        return service ? t("modelPicker.addKey", { service }) : t("modelPicker.addKeyAny");
      }
      return service
        ? t("modelPicker.reconnectKey", { service })
        : t("modelPicker.reconnectKeyAny");
    },
  };
}
