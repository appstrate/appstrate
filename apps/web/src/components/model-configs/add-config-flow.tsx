// SPDX-License-Identifier: Apache-2.0

/**
 * « Ajouter une configuration »: the service and who provides it, then its models, then a
 * connection on that side. Every step can be left (« À connecter » is a valid state). The created
 * configuration is held here, not read back from the list, so the next step never waits on a refetch.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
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
  | { at: "models"; config: ModelConfigInfo }
  | { at: "connect"; config: ModelConfigInfo; choices: ConnectChoice[] };

export function AddConfigFlow({
  onClose,
  onFocus,
}: {
  onClose: () => void;
  /** The configuration the flow made: the host may open its row. */
  onFocus?: (configId: string) => void;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const registryQuery = useProvidersRegistry();
  const [step, setStep] = useState<Step>({ at: "service" });
  const registry = registryQuery.data;

  if (step.at === "service") {
    if (!registry) {
      // The registry the first step draws is not there yet (the onboarding opens it cold).
      const error = registryQuery.error;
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
        onClose={onClose}
        onCreated={(created) => {
          onFocus?.(created.id);
          setStep({ at: "models", config: created });
        }}
      />
    );
  }

  if (step.at === "models") {
    const { config } = step;
    return (
      <ModelChoiceDialog
        config={config}
        tickNew
        onClose={onClose}
        onSaved={() => {
          const choices = connectChoices(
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
          if (choices.length > 0 && unconnected) setStep({ at: "connect", config, choices });
          else onClose();
        }}
      />
    );
  }

  return (
    <CredentialFormModal
      target={{ kind: "create", config: step.config, choices: step.choices }}
      onClose={onClose}
    />
  );
}
