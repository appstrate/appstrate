// SPDX-License-Identifier: Apache-2.0

/**
 * « Choisir les modèles » of a configuration. The list is `ModelChoiceList`; this owns the footer,
 * the write (`useApplyModelChoice`) and the refusals it can name. A listing that asks the endpoint
 * (`discover`) goes through the key the caller just connected (`keyId`), else the configuration's
 * organization key, or, with neither, a key typed here for the one request.
 *
 * The dialog opens once: its body alone changes (waiting, then the list). Swapping the `Modal`
 * itself would replay its backdrop and zoom.
 */

import { PendingButton } from "@/components/app-ui/pending-button";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DialogFooter } from "@appstrate/ui/components/dialog";
import { FieldError } from "@appstrate/ui/components/field";
import { Input } from "@appstrate/ui/components/input";
import { FormItem } from "@/components/app-ui/form-item";
import { DismissButton, type DismissLabel } from "./form-modal";
import { Modal } from "./modal";
import { ErrorState } from "./page-states";
import { TextSkeleton } from "./loading-skeletons";
import { ModelChoiceList } from "./model-choice";
import { useModelChoice } from "../hooks/use-model-choice";
import { choiceRefusal, useApplyModelChoice } from "../hooks/use-apply-model-choice";
import {
  useModelProviderCredentials,
  useProvidersRegistry,
  type ProviderRegistryEntry,
} from "../hooks/use-model-provider-credentials";
import { useModels, type OrgModelInfo } from "../hooks/use-models";
import { connectionsOfConfig, modelsOfConfig, type ModelConfigInfo } from "../lib/model-configs";
import type { DiscoverWith } from "../lib/model-discovery";
import { modelSource } from "../lib/model-source";
import { errorMessage } from "../lib/mutation-error";

interface ChoiceBodyProps {
  config: ModelConfigInfo;
  provider: ProviderRegistryEntry;
  existing: OrgModelInfo[];
  /** The key a detection asks with: the one just connected, else the organization's usable key. */
  discoverKeyId: string | null;
  tickNew: boolean;
  onClose: () => void;
  dismissLabel: DismissLabel;
  /** After a save; without it a save closes the dialog. */
  onSaved?: () => void;
  onAdvanced?: (modelId: string) => void;
  /** The save is in flight: the frame must not close. */
  onPendingChange?: (pending: boolean) => void;
}

function ChoiceBody({
  config,
  provider,
  existing,
  discoverKeyId,
  tickNew,
  onClose,
  dismissLabel,
  onSaved,
  onAdvanced,
  onPendingChange,
}: ChoiceBodyProps) {
  const { t } = useTranslation(["settings", "common"]);
  const [inlineKey, setInlineKey] = useState("");
  const asksKey = modelSource(provider) === "discover" && discoverKeyId === null;
  const discoverWith: DiscoverWith | null = discoverKeyId
    ? { credentialId: discoverKeyId }
    : inlineKey.trim()
      ? { inlineApiKey: inlineKey, configId: config.id }
      : null;
  const choice = useModelChoice({ provider, existing, discoverWith, tickNew });
  const { apply, isPending } = useApplyModelChoice();
  // `ids` empty: the choice was refused as a whole.
  const [failed, setFailed] = useState<{ ids: string[]; refusal: string | null } | null>(null);

  const save = async () => {
    setFailed(null);
    // The frame refuses to close from the start of the save to its end, however it ends.
    onPendingChange?.(true);
    try {
      await apply({ plan: choice.plan, configId: config.id });
      (onSaved ?? onClose)();
    } catch (err) {
      // Refused as a whole or entry by entry: either way nothing was written.
      const refused = choiceRefusal(err, choice.plan);
      setFailed(
        refused
          ? { ids: refused.failedModelIds, refusal: refused.refusal }
          : { ids: [], refusal: errorMessage(err) },
      );
    } finally {
      onPendingChange?.(false);
    }
  };

  const savedIds = new Map(
    existing.flatMap((m) => (m.modelId ? [[m.modelId, m.id] as const] : [])),
  );

  return (
    <>
      <fieldset disabled={isPending} className="flex min-w-0 flex-col gap-3">
        <p className="text-muted-foreground text-sm">{t("modelConfigs.choice.intro")}</p>
        {asksKey && (
          <FormItem
            id="model-choice-key"
            label={t("credentials.form.apiKey")}
            hint={t("modelConfigs.choice.keyHint")}
          >
            <Input
              type="password"
              autoComplete="off"
              value={inlineKey}
              onChange={(e) => setInlineKey(e.target.value)}
              placeholder={t("credentials.form.apiKeyPlaceholder")}
            />
          </FormItem>
        )}
        <ModelChoiceList
          choice={choice}
          advanced={
            onAdvanced
              ? {
                  ids: new Set(savedIds.keys()),
                  onOpen: (modelId) => {
                    const id = savedIds.get(modelId);
                    if (id) onAdvanced(id);
                  },
                }
              : undefined
          }
        />
        {failed && (
          <FieldError>
            {failed.ids.length > 0 && (
              <span className="block">
                {t("models.choice.failed", { ids: failed.ids.join(", ") })}
              </span>
            )}
            {failed.refusal && <span className="mt-1 block first:mt-0">{failed.refusal}</span>}
          </FieldError>
        )}
      </fieldset>
      <ChoiceFooter
        onClose={onClose}
        dismissLabel={dismissLabel}
        onSubmit={() => void save()}
        pending={isPending}
        submitDisabled={!choice.canSave}
      />
    </>
  );
}

/** The footer, the same while the list waits (its submit off) and once it is there. */
function ChoiceFooter({
  onClose,
  dismissLabel,
  onSubmit,
  pending = false,
  submitDisabled,
}: {
  onClose: () => void;
  dismissLabel: DismissLabel;
  onSubmit?: () => void;
  pending?: boolean;
  submitDisabled: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  return (
    <DialogFooter>
      <DismissButton label={dismissLabel} onClick={onClose} disabled={pending} />
      <PendingButton type="button" onClick={onSubmit} pending={pending} disabled={submitDisabled}>
        {t("btn.save")}
      </PendingButton>
    </DialogFooter>
  );
}

interface ModelChoiceBodyProps {
  config: ModelConfigInfo;
  /**
   * A key just connected to this configuration (the add flow's connect step): the listing asks
   * with it, whoever owns it, without waiting for the connections list to show it.
   */
  keyId?: string | null;
  tickNew?: boolean;
  /** The dismiss button: nothing was saved. */
  onClose: () => void;
  /** « Annuler » (the default) or « Fermer »: the add flow's configuration already exists. */
  dismissLabel?: DismissLabel;
  /** A save went through; absent, `onClose` runs. */
  onSaved?: () => void;
  /** Where a saved model's finer settings open (the model form), by the model's id. */
  onAdvanced?: (modelId: string) => void;
  /** A save is in flight: the frame must not close. */
  onPendingChange?: (pending: boolean) => void;
}

/**
 * The models of a configuration and their footer, frameless: waiting, refused or listed, so a
 * host that owns the `Modal` needs only the configuration. `tickNew`: the configuration was just
 * made, its recommended models start ticked.
 */
export function ModelChoiceBody({
  config,
  keyId = null,
  tickNew = false,
  onClose,
  dismissLabel = "cancel",
  onSaved,
  onAdvanced,
  onPendingChange,
}: ModelChoiceBodyProps) {
  const { t } = useTranslation(["settings", "common"]);
  const registryQuery = useProvidersRegistry();
  const modelsQuery = useModels();
  const credentialsQuery = useModelProviderCredentials();
  const registry = registryQuery.data;
  const models = modelsQuery.data;
  const provider = registry?.find((p) => p.providerId === config.provider_id);
  // The organization's key decides whether the key field shows: the body waits for the connections.
  const error = registryQuery.error ?? modelsQuery.error ?? credentialsQuery.error;
  const orgKey = connectionsOfConfig(credentialsQuery.data ?? [], config.id).org.find(
    (c) => c.authMode === "api_key" && !c.needs_reconnection,
  );

  if (error || !registry || !models || !provider || credentialsQuery.isLoading) {
    return (
      <>
        {error ? (
          <ErrorState error={error} compact />
        ) : registry && models && !credentialsQuery.isLoading ? (
          <ErrorState message={t("models.form.providerUnavailable")} compact />
        ) : (
          <TextSkeleton lines={4} className="py-2" />
        )}
        <ChoiceFooter onClose={onClose} dismissLabel={dismissLabel} submitDisabled />
      </>
    );
  }
  return (
    <ChoiceBody
      config={config}
      provider={provider}
      existing={modelsOfConfig(models, config.id)}
      discoverKeyId={keyId ?? orgKey?.id ?? null}
      tickNew={tickNew}
      onClose={onClose}
      dismissLabel={dismissLabel}
      onSaved={onSaved}
      onAdvanced={onAdvanced}
      onPendingChange={onPendingChange}
    />
  );
}

/** The models of a configuration. Mounted only while open. */
export function ModelChoiceDialog({
  config,
  onClose,
  onAdvanced,
}: {
  config: ModelConfigInfo;
  onClose: () => void;
  onAdvanced?: (modelId: string) => void;
}) {
  const { t } = useTranslation("settings");
  const [pending, setPending] = useState(false);
  return (
    // The configuration's label is known before the lists: the title does not change when they arrive.
    <Modal
      onClose={onClose}
      preventClose={pending}
      title={t("modelConfigs.choice.title", { label: config.label })}
    >
      <ModelChoiceBody
        config={config}
        onClose={onClose}
        onAdvanced={onAdvanced}
        onPendingChange={setPending}
      />
    </Modal>
  );
}
