// SPDX-License-Identifier: Apache-2.0

/**
 * The forms of a configuration itself: « Ajouter une configuration », a gateway's « Modifier
 * l'endpoint » and « Changer qui fournit la connexion ».
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Input } from "@appstrate/ui/components/input";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { FieldError } from "@appstrate/ui/components/field";
import { FormItem } from "@/components/app-ui/form-item";
import { useAppForm } from "../../hooks/use-app-form";
import { useCreateModelConfig, useUpdateModelConfig } from "../../hooks/use-model-configs";
import type { ProviderRegistryEntry } from "../../hooks/use-model-provider-credentials";
import { parsesAsUrl } from "../../lib/model-discovery";
import {
  configUpdateBody,
  createConfigBody,
  providedByRefusalOf,
  type ModelConfigInfo,
} from "../../lib/model-configs";
import { errorMessage } from "../../lib/mutation-error";
import { getProviderById } from "../../lib/provider-registry-helpers";
import { FormBody, FormModal } from "../form-modal";
import { Modal } from "../modal";
import { EndpointFields } from "../model-form/endpoint-fields";
import { ProviderPicker } from "../model-form/provider-picker";
import { ProvidedByOptions } from "./provided-by-options";

interface AddFields {
  label: string;
  baseUrl: string;
}

const validateBaseUrl = (t: TFunction, v: string) =>
  !v.trim()
    ? t("validation.required", { ns: "common" })
    : parsesAsUrl(v)
      ? undefined
      : t("validation.urlFormat", { ns: "common" });

export function AddModelConfigDialog({
  registry,
  onClose,
  onCreated,
}: {
  registry: readonly ProviderRegistryEntry[];
  onClose: () => void;
  /** The new configuration: its models are chosen next. */
  onCreated: (config: ModelConfigInfo) => void;
}) {
  const { t } = useTranslation("settings");
  const [pending, setPending] = useState(false);
  return (
    <Modal onClose={onClose} preventClose={pending} title={t("modelConfigs.add.title")}>
      <AddModelConfigBody
        registry={registry}
        onClose={onClose}
        onCreated={onCreated}
        onPendingChange={setPending}
      />
    </Modal>
  );
}

/** The add form and its footer, frameless: the host owns the `Modal` and its close guard. */
export function AddModelConfigBody({
  registry,
  onClose,
  onCreated,
  onPendingChange,
}: {
  registry: readonly ProviderRegistryEntry[];
  /** Cancel. */
  onClose: () => void;
  /** The new configuration: its models are chosen next. */
  onCreated: (config: ModelConfigInfo) => void;
  /** The creation is in flight: the frame must not close. */
  onPendingChange?: (pending: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const create = useCreateModelConfig({ errorHandledByCaller: true });
  const [providerId, setProviderId] = useState("");
  const [providedBy, setProvidedBy] = useState<ModelConfigInfo["provided_by"]>("organization");
  const provider = getProviderById(providerId, registry);
  const gateway = provider?.baseUrlOverridable === true;
  const isPending = create.isPending;
  useEffect(() => onPendingChange?.(isPending), [isPending, onPendingChange]);

  const {
    register,
    handleSubmit,
    setValue,
    showError,
    formState: { errors },
  } = useAppForm<AddFields>({ defaultValues: { label: "", baseUrl: "" } });

  const pick = (id: string) => {
    const next = getProviderById(id, registry);
    setProviderId(id);
    create.reset();
    setValue("baseUrl", next?.baseUrlOverridable ? next.defaultBaseUrl : "");
  };

  const onSubmit = handleSubmit((data) => {
    if (!provider) return;
    create.mutate(
      {
        body: createConfigBody({
          provider,
          label: data.label,
          baseUrl: data.baseUrl,
          providedBy,
        }),
      },
      { onSuccess: (config) => onCreated(config) },
    );
  });

  return (
    <FormBody
      onClose={onClose}
      onSubmit={onSubmit}
      error={create.error ? errorMessage(create.error) : null}
      isPending={create.isPending}
      submitLabel={t("modelConfigs.add.submit")}
      submitDisabled={!provider}
      formProps={{ noValidate: true }}
    >
      <FormItem id="cfg-provider" label={t("modelConfigs.add.service")}>
        <ProviderPicker
          id="cfg-provider"
          registry={registry}
          providerId={providerId}
          onChange={pick}
        />
      </FormItem>

      {provider && (
        <>
          <EndpointFields
            idPrefix="cfg"
            providers={registry.filter((p) => p.baseUrlOverridable)}
            provider={provider}
            onApiTypeChange={(entry) => pick(entry.providerId)}
            baseUrlProps={register("baseUrl", {
              validate: (v) => (gateway ? validateBaseUrl(t, v) : undefined),
            })}
            baseUrlError={showError("baseUrl") ? errors.baseUrl?.message : undefined}
          />
          <FormItem
            id="cfg-label"
            label={t("modelConfigs.add.label")}
            hint={t("modelConfigs.add.labelHint")}
          >
            <Input type="text" {...register("label")} placeholder={provider.displayName} />
          </FormItem>
          <ProvidedByOptions value={providedBy} onValueChange={setProvidedBy} />
        </>
      )}
    </FormBody>
  );
}

/** « Modifier l'endpoint » of a gateway configuration: its URL; its API type stays. */
export function ModelConfigEndpointDialog({
  config,
  registry,
  onClose,
}: {
  config: ModelConfigInfo;
  registry: readonly ProviderRegistryEntry[];
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const update = useUpdateModelConfig({ errorHandledByCaller: true });
  const provider = getProviderById(config.provider_id, registry);
  const {
    register,
    handleSubmit,
    showError,
    formState: { errors },
  } = useAppForm<{ baseUrl: string }>({ defaultValues: { baseUrl: config.base_url ?? "" } });

  const onSubmit = handleSubmit((data) =>
    update.mutate(
      { params: { path: { id: config.id } }, body: configUpdateBody({ baseUrl: data.baseUrl }) },
      { onSuccess: onClose },
    ),
  );

  return (
    <FormModal
      onClose={onClose}
      title={t("modelConfigs.endpoint.title", { label: config.label })}
      onSubmit={onSubmit}
      error={update.error ? errorMessage(update.error) : null}
      isPending={update.isPending}
      formProps={{ noValidate: true }}
    >
      <EndpointFields
        idPrefix="cfg-endpoint"
        providers={provider ? [provider] : []}
        provider={provider}
        baseUrlProps={register("baseUrl", { validate: (v) => validateBaseUrl(t, v) })}
        baseUrlError={showError("baseUrl") ? errors.baseUrl?.message : undefined}
      />
    </FormModal>
  );
}

/** « Changer qui fournit la connexion »: a refusal (`providedByRefusalOf`) stays in the dialog. */
export function ModelConfigProvidedByDialog({
  config,
  onClose,
}: {
  config: ModelConfigInfo;
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const update = useUpdateModelConfig({ errorHandledByCaller: true });
  const [providedBy, setProvidedBy] = useState(config.provided_by);

  return (
    <FormModal
      onClose={onClose}
      title={t("modelConfigs.side.title", { label: config.label })}
      onSubmit={(event) => {
        event.preventDefault();
        update.mutate(
          { params: { path: { id: config.id } }, body: configUpdateBody({ providedBy }) },
          { onSuccess: onClose },
        );
      }}
      isPending={update.isPending}
      submitLabel={t("btn.save", { ns: "common" })}
      submitDisabled={providedBy === config.provided_by}
    >
      <ModelConfigProvidedByBody
        config={config}
        value={providedBy}
        onValueChange={(next) => {
          update.reset();
          setProvidedBy(next);
        }}
        disabled={update.isPending}
        error={update.error}
      />
    </FormModal>
  );
}

/** The dialog's fields without its chrome, which renders nothing without a DOM (tests). */
export function ModelConfigProvidedByBody({
  config,
  value,
  onValueChange,
  disabled,
  error,
}: {
  config: ModelConfigInfo;
  value: ModelConfigInfo["provided_by"];
  onValueChange: (value: ModelConfigInfo["provided_by"]) => void;
  disabled: boolean;
  /** The last save's failure, `null` when none. */
  error: unknown;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const refusal = error ? providedByRefusalOf(error, value) : null;
  return (
    <>
      <ProvidedByOptions
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        legendHidden
      />
      {value === "members" && config.provided_by !== "members" && (
        <Alert size="sm" variant="warning">
          <AlertDescription>
            {t("modelConfigs.side.toMembers")}
            {config.pinned_agent_count || config.pinned_schedule_count ? (
              <ul className="mt-1 list-disc pl-4">
                {config.pinned_agent_count ? (
                  <li>
                    {t("modelConfigs.side.pinnedAgents", { count: config.pinned_agent_count })}
                  </li>
                ) : null}
                {config.pinned_schedule_count ? (
                  <li>
                    {t("modelConfigs.side.pinnedSchedules", {
                      count: config.pinned_schedule_count,
                    })}
                  </li>
                ) : null}
              </ul>
            ) : null}
          </AlertDescription>
        </Alert>
      )}
      <FieldError>
        {refusal ? t(refusal.key, { count: refusal.count }) : error ? errorMessage(error) : null}
      </FieldError>
    </>
  );
}
