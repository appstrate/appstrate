// SPDX-License-Identifier: Apache-2.0

/**
 * The forms of a configuration itself: « Ajouter une configuration » (a service of the registry;
 * a gateway's endpoint; its label; who provides the connection), a gateway's « Modifier
 * l'endpoint » and « Changer qui fournit la connexion ». A service that already has its
 * configuration is not made twice: the form offers to open it, and so does the server's
 * `409 model_config_exists`.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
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
  existingConfigFor,
  existingConfigIdOf,
  providedByRefusalOf,
  type ModelConfigInfo,
} from "../../lib/model-configs";
import { errorMessage } from "../../lib/mutation-error";
import { getProviderById } from "../../lib/provider-registry-helpers";
import { FormModal } from "../form-modal";
import { EndpointFields } from "../model-form/endpoint-fields";
import { ProviderPicker } from "../model-form/provider-picker";
import { ProvidedByOptions } from "./provided-by-options";

interface AddFields {
  label: string;
  baseUrl: string;
}

export function AddModelConfigDialog({
  registry,
  configs,
  onClose,
  onCreated,
  onOpenExisting,
}: {
  registry: readonly ProviderRegistryEntry[];
  configs: readonly ModelConfigInfo[];
  onClose: () => void;
  /** The new configuration: its models are chosen next. */
  onCreated: (config: ModelConfigInfo) => void;
  /** A service already configured: its row opens instead. */
  onOpenExisting: (configId: string) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const create = useCreateModelConfig({ errorHandledByCaller: true });
  const [providerId, setProviderId] = useState("");
  const [providedBy, setProvidedBy] = useState<ModelConfigInfo["provided_by"]>("organization");
  const provider = getProviderById(providerId, registry);
  const existing = provider ? existingConfigFor(configs, provider) : undefined;
  const gateway = provider?.baseUrlOverridable === true;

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
    if (!provider || existing) return;
    create.mutate(
      {
        body: createConfigBody({
          provider,
          label: data.label,
          baseUrl: data.baseUrl,
          providedBy,
        }),
      },
      {
        onSuccess: (config) => onCreated(config),
        onError: (err) => {
          const id = existingConfigIdOf(err);
          if (id) onOpenExisting(id);
        },
      },
    );
  });

  const baseUrlValidate = (v: string) => {
    if (!gateway) return undefined;
    if (!v.trim()) return t("validation.required", { ns: "common" });
    return parsesAsUrl(v) ? undefined : t("validation.urlFormat", { ns: "common" });
  };

  return (
    <FormModal
      onClose={onClose}
      title={t("modelConfigs.add.title")}
      onSubmit={onSubmit}
      error={create.error && !existingConfigIdOf(create.error) ? errorMessage(create.error) : null}
      isPending={create.isPending}
      submitLabel={t("modelConfigs.add.submit")}
      submitDisabled={!provider || !!existing}
      formProps={{ noValidate: true }}
    >
      <FormItem id="cfg-provider" label={t("modelConfigs.add.service")}>
        <ProviderPicker
          id="cfg-provider"
          registry={registry}
          providerId={providerId}
          disabled={false}
          onChange={pick}
        />
      </FormItem>

      {existing && (
        <Alert
          size="sm"
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenExisting(existing.id)}
            >
              {t("modelConfigs.add.openExisting")}
            </Button>
          }
        >
          <AlertDescription>
            {t("modelConfigs.add.exists", { label: existing.label })}
          </AlertDescription>
        </Alert>
      )}

      {provider && !existing && (
        <>
          <EndpointFields
            idPrefix="cfg"
            providers={registry.filter((p) => p.baseUrlOverridable)}
            provider={provider}
            onApiTypeChange={(entry) => pick(entry.providerId)}
            baseUrlProps={register("baseUrl", { validate: baseUrlValidate })}
            baseUrlError={showError("baseUrl") ? errors.baseUrl?.message : undefined}
          />
          <FormItem
            id="cfg-label"
            label={t("modelConfigs.add.label")}
            hint={t("modelConfigs.add.labelHint")}
          >
            <Input type="text" {...register("label")} placeholder={provider.displayName} />
          </FormItem>
          <ProvidedByOptions idPrefix="cfg" value={providedBy} onValueChange={setProvidedBy} />
        </>
      )}
    </FormModal>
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
        onApiTypeChange={() => {}}
        providerLocked
        baseUrlProps={register("baseUrl", {
          validate: (v) =>
            !v.trim()
              ? t("validation.required", { ns: "common" })
              : parsesAsUrl(v)
                ? undefined
                : t("validation.urlFormat", { ns: "common" }),
        })}
        baseUrlError={showError("baseUrl") ? errors.baseUrl?.message : undefined}
      />
    </FormModal>
  );
}

/**
 * « Changer qui fournit la connexion »: the other side, saved by a `PATCH`. The server refuses it
 * while the side being left still holds connections, or, toward the members, while the
 * configuration backs an alias or the organization default: the refusal stays in the dialog,
 * with its count, until the person fixes it or leaves.
 */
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

/**
 * The fields of « Changer qui fournit la connexion » without the dialog chrome (a dialog renders
 * nothing without a DOM): the two sides, what leaving the organization costs, and the refusal.
 */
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
        idPrefix={`cfg-side-${config.id}`}
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
      />
      {value === "members" && config.provided_by !== "members" && (
        <Alert size="sm" variant="warning">
          <AlertDescription>{t("modelConfigs.side.toMembers")}</AlertDescription>
        </Alert>
      )}
      <FieldError>
        {refusal
          ? "count" in refusal
            ? t(refusal.key, { count: refusal.count })
            : t(refusal.key)
          : error
            ? errorMessage(error)
            : null}
      </FieldError>
    </>
  );
}
