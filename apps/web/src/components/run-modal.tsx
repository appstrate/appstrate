// SPDX-License-Identifier: Apache-2.0

import { useMemo, useReducer, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { LaunchMessage } from "@appstrate/core/agent-message";
import { fileUri } from "@appstrate/core/file-uri";
import { asRecord } from "@appstrate/core/safe-json";
import { FormModal } from "./form-modal";
import { AgentInputForm, type AgentInputFormHandle } from "./agent-input-form";
import { LaunchMessageControl } from "./launch-message-control";
import { initialInputValues, launchInput } from "../lib/agent-input";
import {
  changedFromRun,
  launchFromForm,
  saidAgain,
  takenMessage,
  type LaunchContent,
} from "../lib/run-launch";
import { useFiles } from "../hooks/use-files";
import { useModels, useAgentModel } from "../hooks/use-models";
import { useModelConfigs } from "../hooks/use-model-configs";
import { isModelSelectable } from "@appstrate/core/model-selectable";
import { isModelPinUnavailable } from "../lib/model-selectability";
import { ModelBillingHint } from "./model-billing-hint";
import type { AgentDetail, EnrichedRun } from "@appstrate/shared-types";

interface RunModalProps {
  open: boolean;
  onClose: () => void;
  /** At the version launched, which says what the form asks. */
  agent: AgentDetail;
  /** The run launched again: the form opens on what it was given, and answers what changed of it. */
  replayed?: EnrichedRun;
  onSubmit: (content: LaunchContent) => void;
  isPending?: boolean;
}

/** Mounted afresh at each opening, so the fields seed from the agent again. */
export function RunModal({ open, ...props }: RunModalProps) {
  return open ? <RunModalForm {...props} /> : null;
}

function RunModalForm({
  onClose,
  agent,
  replayed,
  onSubmit,
  isPending,
}: Omit<RunModalProps, "open">) {
  const { t } = useTranslation(["agents"]);
  const inputRef = useRef<AgentInputFormHandle>(null);
  // The agent's input carries both halves: the AFPS wrapper and the stored values (the
  // space's, else the organization's) + the space's locks.
  const input = launchInput(agent.input);
  const name = agent.display_name ?? agent.id;
  const takes = agent.message;
  const [message, setMessage] = useState<LaunchMessage>(() =>
    replayed ? saidAgain(replayed) : {},
  );
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    initialInputValues(input, input, asRecord(replayed?.input)),
  );
  const [edited, setEdited] = useState(false);
  const [uploads, countUpload] = useReducer((count: number, by: number) => count + by, 0);
  const { data: files } = useFiles({
    runId: replayed?.id,
    limit: 100,
    enabled: !!replayed && replayed.file_counts.input > 0,
  });
  const fileNames = useMemo(
    () =>
      Object.fromEntries([
        ...(replayed?.message?.files ?? []).map(({ uri, name }) => [uri, name]),
        ...(files?.data ?? []).map(({ id, name }) => [fileUri(id), name]),
      ]),
    [replayed, files],
  );

  const said = takenMessage(takes, message);
  // Without another, the run launched again gives its own.
  const emptied = !!takes && !said && !!replayed?.message;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!(inputRef.current?.validate() ?? true)) return;
    onSubmit(
      replayed
        ? changedFromRun(replayed, takes, { message, ...(edited ? { values } : {}) })
        : launchFromForm({ takes, wrapper: input, settings: input }, { message, values }),
    );
  };

  return (
    <FormModal
      inSpace
      onClose={onClose}
      title={t("input.title", { name })}
      onSubmit={submit}
      isPending={isPending}
      submitLabel={t("input.run")}
      submitDisabled={uploads > 0 || emptied || (!!takes?.required && !said)}
    >
      <ResolvedModelHint packageId={agent.id} />
      {takes && (
        <LaunchMessageControl
          takes={takes}
          agentName={name}
          value={message}
          onChange={setMessage}
          error={emptied && !takes.required && t("run.message.rerunKeeps")}
          fileNames={fileNames}
          onUploads={countUpload}
        />
      )}
      <AgentInputForm
        ref={inputRef}
        wrapper={input}
        settings={input}
        value={values}
        onChange={(next, byPerson) => {
          setValues(next);
          if (byPerson) setEdited(true);
        }}
        fileNames={fileNames}
        onUploads={countUpload}
        autoFocus={!takes}
      />
    </FormModal>
  );
}

/**
 * Resolved-model transparency line — mirrors the server's resolution cascade (agent model
 * setting, the space's else the organization's > org default) so the user sees which model
 * the run will use BEFORE triggering. The org default is resolved at run
 * creation, so a default changed mid-session silently applies to the next
 * run — this line makes that visible at trigger time. A stale agent pin
 * (model deleted/disabled/on a dead credential) falls back to the org default,
 * matching `resolveModel` server-side.
 */
function ResolvedModelHint({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["agents"]);
  const { data: orgModels } = useModels();
  const { data: agentModel } = useAgentModel(packageId);
  const { data: configs } = useModelConfigs();
  const agentModelId = agentModel?.in_force.value.modelId ?? null;

  if (!orgModels || orgModels.length === 0) return null;

  // Candidates are found WITHOUT the selectability filter, then filtered — so
  // when the cascade resolves to nothing we still know which model failed it,
  // instead of rendering an empty line for a run that is about to fail.
  const pinnedCandidate = agentModelId ? orgModels.find((m) => m.id === agentModelId) : undefined;
  const defaultCandidate = orgModels.find((m) => m.is_default);
  const pinned =
    pinnedCandidate && isModelSelectable(pinnedCandidate) ? pinnedCandidate : undefined;
  const resolved =
    pinned ??
    (defaultCandidate && isModelSelectable(defaultCandidate) ? defaultCandidate : undefined);

  if (!resolved) {
    // Only a dead credential earns a line. A merely disabled candidate renders
    // nothing, as before — the message names the credential as the cause and
    // would be a false statement for a healthy model that is switched off.
    const dead = [defaultCandidate, pinnedCandidate].find((m) => m?.needs_reconnection);
    if (!dead) return null;
    return (
      <p className="text-destructive text-xs" data-testid="run-resolved-model">
        {t("input.modelUnavailable", { name: dead.label })}
      </p>
    );
  }

  const source = pinned ? t("input.modelSourceAgent") : t("input.modelSourceOrgDefault");

  return (
    <div className="flex flex-col gap-1">
      <p className="text-muted-foreground text-xs" data-testid="run-resolved-model">
        {t("input.modelResolved", { name: resolved.label, source })}{" "}
        <ModelBillingHint
          billedTo={resolved.billed_to}
          membersProvide={
            configs?.find((c) => c.id === resolved.config_id)?.provided_by === "members"
          }
        />
      </p>
      {isModelPinUnavailable(orgModels, agentModelId) && (
        <p className="text-warning text-xs" data-testid="run-model-pin-unavailable">
          {t("input.modelPinUnavailable")}
        </p>
      )}
    </div>
  );
}
