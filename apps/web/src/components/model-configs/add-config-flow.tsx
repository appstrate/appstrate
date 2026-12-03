// SPDX-License-Identifier: Apache-2.0

/**
 * « Ajouter une configuration »: the service and who provides it, then a connection on that side,
 * then its models. Connecting first lets a gateway's listing ask with the key just typed, instead
 * of a second key field. Leaving the connect step goes on to the models (« À connecter » is a valid
 * state); leaving the models ends the flow. The created configuration is held here, not read back
 * from the list, so the next step never waits on a refetch.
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
  | { at: "connect"; config: ModelConfigInfo; choices: ConnectChoice[] }
  /** `keyId`: the key the connect step just made, which a listing asks with. */
  | { at: "models"; config: ModelConfigInfo; keyId: string | null };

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
          const choices = connectChoices(
            created,
            registry,
            {
              org: can("model-provider-credentials:write"),
              personal: can("model-provider-credentials:connect"),
            },
            [],
          );
          setStep(
            choices.length > 0
              ? { at: "connect", config: created, choices }
              : { at: "models", config: created, keyId: null },
          );
        }}
      />
    );
  }

  if (step.at === "connect") {
    const { config } = step;
    return (
      <CredentialFormModal
        target={{ kind: "create", config, choices: step.choices }}
        onClose={() => setStep({ at: "models", config, keyId: null })}
        onConnected={(made) =>
          setStep({ at: "models", config, keyId: made.authMode === "api_key" ? made.id : null })
        }
      />
    );
  }

  return <ModelChoiceDialog config={step.config} keyId={step.keyId} tickNew onClose={onClose} />;
}
