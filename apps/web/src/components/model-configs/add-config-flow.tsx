// SPDX-License-Identifier: Apache-2.0

/**
 * « Ajouter une configuration »: the service and who provides it, then its models, then a
 * connection on that side. Every step can be left (« À connecter » is a valid state). The created
 * configuration is held here, not read back from the list, so the next step never waits on a refetch.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useModelConfigs } from "../../hooks/use-model-configs";
import { useProvidersRegistry } from "../../hooks/use-model-provider-credentials";
import { usePermissions } from "../../hooks/use-permissions";
import { connectChoices, type ConnectChoice, type ModelConfigInfo } from "../../lib/model-configs";
import { CredentialFormModal } from "../credential-form-modal";
import { TextSkeleton } from "../loading-skeletons";
import { Modal } from "../modal";
import { ModelChoiceDialog } from "../model-choice-dialog";
import { ErrorState } from "../page-states";
import { AddModelConfigDialog } from "./model-config-dialogs";

type Step =
  | { at: "service" }
  | { at: "models"; config: ModelConfigInfo; tickNew: boolean }
  | { at: "connect"; config: ModelConfigInfo; choice: ConnectChoice };

export function AddConfigFlow({
  onClose,
  onFocus,
}: {
  onClose: () => void;
  /** The configuration the flow made or found: the host may open its row. */
  onFocus?: (configId: string) => void;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const registryQuery = useProvidersRegistry();
  const configsQuery = useModelConfigs();
  const [step, setStep] = useState<Step>({ at: "service" });
  const registry = registryQuery.data;
  const configs = configsQuery.data;

  if (step.at === "service") {
    if (!registry || !configs) {
      // The lists the first step draws are not there yet (the onboarding opens it cold).
      const error = registryQuery.error ?? configsQuery.error;
      return (
        <Modal onClose={onClose} title={t("modelConfigs.add.title")}>
          {error ? (
            <ErrorState error={error} compact />
          ) : (
            <TextSkeleton lines={3} className="py-2" />
          )}
        </Modal>
      );
    }
    return (
      <AddModelConfigDialog
        registry={registry}
        configs={configs}
        onClose={onClose}
        onCreated={(created) => {
          onFocus?.(created.id);
          setStep({ at: "models", config: created, tickNew: true });
        }}
        onOpenExisting={(id) => {
          onFocus?.(id);
          onClose();
        }}
      />
    );
  }

  if (step.at === "models") {
    const { config } = step;
    return (
      <ModelChoiceDialog
        config={config}
        tickNew={step.tickNew}
        onClose={onClose}
        onSaved={() => {
          const [choice] = connectChoices(
            config,
            registry ?? [],
            {
              org: can("model-provider-credentials:write"),
              personal: can("model-provider-credentials:connect"),
            },
            [],
          );
          const unconnected =
            config.provided_by === "organization"
              ? config.org_connection === "none"
              : config.own_connection === "none";
          if (choice && unconnected) setStep({ at: "connect", config, choice });
          else onClose();
        }}
      />
    );
  }

  return (
    <CredentialFormModal
      target={{
        kind: "create",
        config: step.config,
        provider: step.choice.provider,
        ownerType: step.choice.owner,
      }}
      onClose={onClose}
    />
  );
}
