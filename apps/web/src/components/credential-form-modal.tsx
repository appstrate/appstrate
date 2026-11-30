// SPDX-License-Identifier: Apache-2.0

/**
 * A connection of a model configuration: an API key typed here, or a subscription paired through
 * `PairingModal`. It carries only its secret: the label is renamed inline, the endpoint is the
 * configuration's. Its refusal is shown in the form, never toasted.
 */

import { PendingButton } from "@/components/app-ui/pending-button";
import { useWatch } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { Input } from "@appstrate/ui/components/input";
import type { TestResult } from "@appstrate/shared-types";
import { FormItem } from "@/components/app-ui/form-item";
import { useAppForm } from "../hooks/use-app-form";
import {
  useCreateModelProviderCredential,
  useTestModelProviderCredentialInline,
  useUpdateModelProviderCredential,
  type ModelProviderCredentialInfo,
} from "../hooks/use-model-provider-credentials";
import type { ConnectChoice, ModelConfigInfo } from "../lib/model-configs";
import { connectionBody, connectionTestBody, keyUpdateBody } from "../lib/model-configs";
import { errorMessage } from "../lib/mutation-error";
import { FormModal } from "./form-modal";
import { PairingModal } from "./pairing-modal";
import { TestResultSpan } from "./test-result-span";

/** What the form connects: a new connection of a configuration, or an existing one. */
export type ConnectionFormTarget =
  | { kind: "create"; config: Pick<ModelConfigInfo, "id" | "label">; choice: ConnectChoice }
  | { kind: "edit"; credential: ModelProviderCredentialInfo };

/** Mounted by the caller while open: the typed key starts fresh. */
export function CredentialFormModal({
  target,
  onClose,
}: {
  target: ConnectionFormTarget;
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);

  if (target.kind === "create" && target.choice.provider.authMode === "oauth2") {
    return (
      <PairingModal
        title={t("modelConfigs.connect.title", { label: target.config.label })}
        onClose={onClose}
        providerId={target.choice.provider.providerId}
        target={{ ownerType: target.choice.owner, configId: target.config.id }}
        onConnected={() => onClose()}
      >
        <p className="text-muted-foreground text-sm">
          {payerSentence(t, target.choice.owner, true)}
        </p>
      </PairingModal>
    );
  }
  if (target.kind === "edit" && target.credential.authMode === "oauth2") {
    // The menu opens this only for a caller holding the connection's `reconnect` action.
    return (
      <PairingModal
        title={t("credentials.form.reconnectTitle", { label: target.credential.label })}
        onClose={onClose}
        providerId={target.credential.providerId ?? ""}
        target={{ credentialId: target.credential.id }}
        onConnected={() => onClose()}
      />
    );
  }
  return <ApiKeyForm target={target} onClose={onClose} />;
}

/** Who pays, and what that connection serves: an organization subscription serves less than its key. */
function payerSentence(
  t: (key: string) => string,
  ownerType: "org" | "user",
  subscription: boolean,
): string {
  if (ownerType === "user") return t("modelConfigs.payer.user");
  return t(subscription ? "modelConfigs.payer.orgSubscription" : "modelConfigs.payer.org");
}

function ApiKeyForm({ target, onClose }: { target: ConnectionFormTarget; onClose: () => void }) {
  const { t } = useTranslation(["settings", "common"]);
  const { credential, providerId, configId, title } =
    target.kind === "edit"
      ? {
          credential: target.credential,
          providerId: target.credential.providerId ?? "",
          configId: target.credential.config_id,
          title: t("credentials.form.editTitle", { label: target.credential.label }),
        }
      : {
          credential: null,
          providerId: target.choice.provider.providerId,
          configId: target.config.id,
          title: t("modelConfigs.connect.title", { label: target.config.label }),
        };

  const create = useCreateModelProviderCredential({ errorHandledByCaller: true });
  const update = useUpdateModelProviderCredential({ errorHandledByCaller: true });
  const mutation = credential ? update : create;

  const {
    register,
    handleSubmit,
    control,
    showError,
    formState: { errors },
  } = useAppForm<{ apiKey: string }>({ defaultValues: { apiKey: "" } });
  const apiKey = useWatch({ control, name: "apiKey" });

  const testMutation = useTestModelProviderCredentialInline();
  // A new test clears the last result: the mutation drops its data when it starts.
  const testResult: TestResult | null = testMutation.isError
    ? {
        ok: false,
        latency: 0,
        error: "INTERNAL_ERROR",
        message: t("test.failed", { ns: "common" }),
      }
    : (testMutation.data ?? null);
  const canTest = !!apiKey.trim() || !!credential;

  const handleTest = () =>
    testMutation.mutate({
      body: connectionTestBody({
        providerId,
        configId,
        apiKey,
        credentialId: credential?.id ?? null,
      }),
    });

  const onSubmit = handleSubmit((data) => {
    if (target.kind === "edit") {
      update.mutate(
        { params: { path: { id: target.credential.id } }, body: keyUpdateBody(data.apiKey) },
        { onSuccess: onClose },
      );
    } else {
      create.mutate(
        {
          body: connectionBody({
            providerId,
            configId: target.config.id,
            apiKey: data.apiKey,
            ownerType: target.choice.owner,
          }),
        },
        { onSuccess: onClose },
      );
    }
  });

  return (
    <FormModal
      onClose={onClose}
      title={title}
      onSubmit={onSubmit}
      error={mutation.error ? errorMessage(mutation.error) : null}
      isPending={mutation.isPending}
      formProps={{ noValidate: true }}
      secondaryActions={
        <PendingButton
          type="button"
          variant="outline"
          className="sm:mr-auto"
          onClick={handleTest}
          pending={testMutation.isPending}
          disabled={!canTest}
        >
          {t("credentials.test")}
        </PendingButton>
      }
    >
      {target.kind === "create" && (
        <p className="text-muted-foreground text-sm">
          {payerSentence(t, target.choice.owner, false)}
        </p>
      )}
      <FormItem
        id="pk-apiKey"
        label={t("credentials.form.apiKey")}
        error={showError("apiKey") ? errors.apiKey?.message : undefined}
      >
        <Input
          type="password"
          autoComplete="off"
          {...register("apiKey", {
            validate: (v) => (!v.trim() ? t("validation.required", { ns: "common" }) : undefined),
          })}
          placeholder={t("credentials.form.apiKeyPlaceholder")}
        />
      </FormItem>
      {/* In the body: beside the footer's buttons, a long refusal pushed them out of the dialog. */}
      {testResult && (
        <div role="status">
          <TestResultSpan
            result={testResult}
            successKey="credentials.testSuccess"
            failedKey="credentials.testFailed"
            wrap
          />
        </div>
      )}
    </FormModal>
  );
}
