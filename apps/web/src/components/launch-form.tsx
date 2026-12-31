// SPDX-License-Identifier: Apache-2.0

import { useReducer, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import { ComposerBox } from "@appstrate/ui/composer/composer-box";
import { shouldAutofocusComposer } from "@appstrate/ui/composer/composer-focus";
import type { StoredFile } from "@appstrate/ui/composer/drafts";
import { useComposer } from "@appstrate/ui/composer/use-composer";
import { useTranscriptWords } from "../hooks/use-run-transcript";
import { useSpaceLabelOf } from "../hooks/use-spaces";
import { filePlaces } from "../lib/agent-input";
import { drafts } from "../stores/composer-drafts";
import {
  AgentInputForm,
  type AgentInputFormHandle,
  type AgentInputFormProps,
} from "./agent-input-form";
import { FormModal } from "./form-modal";

/** No draft is written under it. */
const NO_DRAFT = "";

/**
 * The dialog a run is launched from: the message to its agent, in the box every message has, over its
 * parameters. « Lancer » is the action of that box.
 */
export function LaunchForm({
  title,
  onClose,
  isPending = false,
  agentName,
  version,
  spaceId,
  draftKey,
  takes,
  isRead = true,
  kept,
  parameters,
  autoFocus = true,
  onLaunch,
  head,
  children,
}: {
  title: string;
  onClose: () => void;
  isPending?: boolean;
  agentName: string;
  /** Of the agent, an opaque id: a press held for one never launches another. */
  version: string;
  /** Where it launches, and where its files go up. */
  spaceId: string;
  draftKey: string;
  /** `null`: it takes no message, and what is written waits under its key. */
  takes: AgentMessageDeclaration | null;
  /** Until then nothing leaves. */
  isRead?: boolean;
  /** Why one is needed though the agent can go without. */
  kept?: string | false;
  parameters: Pick<
    AgentInputFormProps,
    "wrapper" | "settings" | "value" | "onChange" | "fileNames"
  >;
  autoFocus?: boolean;
  onLaunch: (message: { text: string; files: StoredFile[] }) => void;
  head?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const words = useTranscriptWords();
  const spaceLabel = useSpaceLabelOf();
  const form = useRef<AgentInputFormHandle>(null);
  const [uploads, countUpload] = useReducer((count: number, by: number) => count + by, 0);
  const needed = takes?.required ? t("common:apiError.message_required") : kept;
  const composer = useComposer({
    ...words,
    drafts,
    draftKey: takes ? draftKey : NO_DRAFT,
    recipient: version,
    places: filePlaces({ message: takes, parameters: null }),
    space: { id: spaceId, name: spaceLabel(spaceId) ?? "" },
    needs: takes && needed ? "message" : "nothing",
    // A field shows its own uploads.
    blocked: !isRead || uploads > 0,
    parameters: { missing: [], check: () => form.current?.validate() ?? true },
    sending: isPending,
    send: onLaunch,
  });
  const label = t("run.message.label", { agent: agentName });
  const isEmpty = !composer.text.trim() && composer.files.length === 0;
  return (
    <FormModal
      inSpace
      onClose={onClose}
      title={title}
      onSubmit={(event) => {
        event.preventDefault();
        composer.submit();
      }}
      isPending={isPending}
      isWaiting={composer.waiting}
      submitLabel={t("input.run")}
      submitDisabled={!composer.sendable}
      // Its fields say what is wrong with them, whichever key or button launches.
      formProps={{ noValidate: true }}
    >
      {head}
      {takes && (
        <ComposerBox
          data-testid="launch-message"
          composer={composer}
          label={label}
          placeholder={label}
          autoFocus={autoFocus}
          note={isEmpty && needed}
        />
      )}
      <AgentInputForm
        {...parameters}
        ref={form}
        onUploads={countUpload}
        // What leaves by itself is what was there at the press.
        disabled={isPending || composer.waiting}
        autoFocus={autoFocus && !takes && shouldAutofocusComposer()}
      />
      {children}
    </FormModal>
  );
}
