// SPDX-License-Identifier: Apache-2.0

/**
 * « Modèle par défaut » of Settings › Models (`defaultModelGroups`). A default no longer served
 * says so under the picker, and so does one each member provides: it serves no call without a
 * member to pay.
 */

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ModelPicker } from "@appstrate/ui/components/model-picker";
import { buildModelPickerLabels } from "@appstrate/ui/components/model-picker-labels";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import type { ProviderRegistryEntry } from "../../hooks/use-model-provider-credentials";
import { useSetDefaultModel, type OrgModelInfo } from "../../hooks/use-models";
import { defaultModelGroups, type ModelConfigInfo } from "../../lib/model-configs";
import { getModelIcon } from "../icons";
import { SaveFeedback } from "../settings/save-feedback";
import { SettingRow } from "../settings/setting-row";

export function DefaultModelSetting({
  models,
  configs,
  registry,
  canWrite,
}: {
  models: readonly OrgModelInfo[];
  configs: readonly ModelConfigInfo[];
  registry: readonly ProviderRegistryEntry[];
  /** `models:write`; otherwise the default is read, not chosen. */
  canWrite: boolean;
}) {
  const { t } = useTranslation("settings");
  const setDefault = useSetDefaultModel();
  const groups = useMemo(() => defaultModelGroups(models, configs), [models, configs]);
  const current = models.find((m) => m.is_default) ?? null;
  const labels = buildModelPickerLabels(t);
  const unserved = groups
    .flatMap((group) => group.entries)
    .find((entry) => entry.model.id === current?.id)?.blocked;
  const membersProvide =
    configs.find((config) => config.id === current?.config_id)?.provided_by === "members";

  return (
    <SettingRow
      label={t("modelConfigs.default.label")}
      description={t("modelConfigs.default.description")}
      status={
        canWrite && (
          <SaveFeedback
            pending={setDefault.isPending}
            success={setDefault.isSuccess}
            error={setDefault.isError}
          />
        )
      }
    >
      {(labelId) =>
        canWrite ? (
          <div
            className="flex w-full max-w-md flex-col gap-2"
            aria-labelledby={labelId}
            role="group"
          >
            <ModelPicker
              groups={groups}
              value={current?.id ?? null}
              onSelect={(modelId) => {
                if (modelId && modelId !== current?.id) setDefault.mutate({ body: { modelId } });
              }}
              labels={labels}
              renderIcon={(model) => {
                const full = models.find((candidate) => candidate.id === model.id);
                const Icon = full && getModelIcon(full, registry);
                return Icon ? <Icon className="size-3.5 shrink-0" /> : null;
              }}
            />
            {current && unserved && (
              <Alert variant="warning" size="sm">
                <AlertTitle>
                  {t("modelConfigs.default.unserved", { model: current.label })}
                </AlertTitle>
                <AlertDescription>{labels.reasons[unserved]}</AlertDescription>
              </Alert>
            )}
            {current && membersProvide && (
              <Alert variant="warning" size="sm" data-testid="default-model-members">
                <AlertTitle>{t("modelConfigs.default.membersProvide")}</AlertTitle>
                <AlertDescription>{t("modelConfigs.default.membersProvideHint")}</AlertDescription>
              </Alert>
            )}
          </div>
        ) : (
          <p className="text-sm">{current?.label ?? t("modelConfigs.default.none")}</p>
        )
      }
    </SettingRow>
  );
}
