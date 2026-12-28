// SPDX-License-Identifier: Apache-2.0

/** Why a turn failed, or a send was refused: one sentence, where it is fixed, and a retry. */

import * as React from "react";
import { ThreadPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { RotateCcwIcon } from "lucide-react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { agentOfTurn, retryContent } from "./agent-prompt-part.ts";
import { chatSourceOf } from "./chat-thread.ts";
import { useConversationPath } from "./conversation-path.ts";
import { useModelPicker } from "./model-picker.ts";
import { IntegrationSentence } from "./required-integration.tsx";
import { useChatHost } from "./runtime-context.ts";
import {
  providedByMembers,
  refusalState,
  turnErrorState,
  type TurnErrorState,
} from "./turn-error-state.ts";
import { turnModelId } from "./turn-model.ts";

/** Whether each member provides the connection of the model `id`. */
function useMembersProvide(id: string | null | undefined): boolean | undefined {
  const { modelConfigs } = useChatHost();
  const models = useModelPicker()?.models;
  return providedByMembers(
    modelConfigs,
    models?.find((candidate) => candidate.id === id),
  );
}

/** Beside the conversation: a send the server refused is held by this page alone. */
const NEW_TAB = { target: "_blank", rel: "noreferrer" };

/** `onRetry`: absent where the reader sends again from what they were filling in. */
function ErrorAlert({ state, onRetry }: { state: TurnErrorState; onRetry?: () => void }) {
  const { t, assistantSettings } = useChatHost();
  const assistantPage = state.assistantPage ? assistantSettings : null;
  const retry = state.retryable ? onRetry : undefined;
  return (
    <Alert
      variant="destructive"
      // A phone puts the buttons under the text, aligned on it: beside it they squeeze it to a column.
      className="mt-2 break-words max-md:flex-wrap max-md:[&>[data-slot=alert-action]]:my-0 max-md:[&>[data-slot=alert-action]]:basis-full max-md:[&>[data-slot=alert-action]]:pl-7"
      action={
        state.action || assistantPage || retry ? (
          <div className="flex gap-2 max-md:flex-wrap">
            {state.action ? (
              <Button
                variant="outline"
                size="sm"
                render={<a href={state.action.href} {...(state.action.newTab && NEW_TAB)} />}
              >
                {state.action.label}
              </Button>
            ) : null}
            {assistantPage ? (
              <Button variant="outline" size="sm" render={assistantPage} {...NEW_TAB}>
                {t("composer.assistantSettings")}
              </Button>
            ) : null}
            {retry ? (
              <ThreadPrimitive.If running={false}>
                <Button type="button" variant="outline" size="sm" onClick={retry}>
                  <RotateCcwIcon />
                  {t("common:btn.retry")}
                </Button>
              </ThreadPrimitive.If>
            ) : null}
          </div>
        ) : null
      }
    >
      <AlertDescription>
        {typeof state.text === "string" ? state.text : <IntegrationSentence {...state.text} />}
        {state.requestId ? (
          <span className="text-muted-foreground mt-1 block text-xs">
            {t("turn.error.requestId", { id: state.requestId })}
          </span>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/**
 * What the server refused, said where it was sent from: a first answer on its card, a new version.
 * `ofAgent`: it was for an agent, which could not go on from it.
 */
export function RefusalAlert({
  refusal,
  ofAgent,
  onRetry,
}: {
  refusal: unknown;
  ofAgent?: boolean;
  onRetry?: () => void;
}) {
  const { t, can, orgHref, modelId } = useChatHost();
  const membersProvide = useMembersProvide(modelId);
  const state = refusalState(refusal, t, can, orgHref, membersProvide, ofAgent);
  return <ErrorAlert state={state} onRetry={onRetry} />;
}

/**
 * THE failure display for a turn — one component, one visual, live or
 * reloaded. The persisted provider-neutral category is localized here and
 * survives reload; the transient assistant-ui marker covers failures that have
 * not reached a finish chunk yet.
 */
export function MessageError() {
  const { t, can, orgHref, modelId } = useChatHost();
  // Select a plain field, never a derived object: this selector IS
  // `useSyncExternalStore`'s getSnapshot. See `turn-error-state.ts`.
  const message = useAuiState((s) => s.message);
  // The failed turn's own model; a refusal that never reached a finish chunk names none, and
  // the request went out under the selected one.
  const membersProvide = useMembersProvide(turnModelId(message) ?? modelId);
  const state = React.useMemo(
    () => turnErrorState(message, t, can, orgHref, membersProvide),
    [message, t, can, orgHref, membersProvide],
  );
  const aui = useAui();
  const { resend } = useConversationPath();
  if (!state) return null;
  return (
    <ErrorAlert
      state={state}
      onRetry={() => {
        // A send the server refused was never stored: it is sent again as it was.
        const refused = chatSourceOf(message)?.refused;
        if (refused) {
          resend(refused.localId);
          return;
        }
        // The retry names the agent the failed turn launched, or the launch is lost.
        // Read at the click: a selector on the thread would run on every chunk.
        const agent = agentOfTurn(aui.thread().getState().messages, message);
        aui.thread().append({
          role: "user",
          content: retryContent(t("turn.retryPrompt"), agent),
        });
      }}
    />
  );
}
