// SPDX-License-Identifier: Apache-2.0

/**
 * The model of the open conversation, and the picker's changes to it. The conversation's row is the
 * truth, a change in flight projected over it; until it holds a choice, the one made is kept here,
 * and the first message the server accepts carries it. Nothing is kept for another conversation.
 */

import { useCallback, useMemo, useState } from "react";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import {
  NO_MODEL_CHOICE,
  pickChange,
  selectedModelOf,
  type ModelChoice,
  type ModelChoiceChange,
  type SelectedModel,
} from "./model-choice.ts";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { OrgModelOption } from "./models-data.ts";
import { errorStatus, type ChatTransport } from "./runtime-context.ts";
import { sessionAnswered } from "./session-creation.ts";
import { patchSession, setSessionModel } from "./sessions.ts";
import { useLatest } from "./use-latest.ts";

const merged = (changes: readonly ModelChoiceChange[]) =>
  changes.reduce<ModelChoiceChange>((all, change) => ({ ...all, ...change }), {});

export interface ConversationModel {
  selected: SelectedModel;
  pick: (modelId: string) => void;
  setGeneration: (generation: ModelGenerationSettings) => void;
  /**
   * What the message being sent says of the model: empty leaves the conversation as it is. One that
   * creates the conversation says it all, even once its row is listed ahead of the server.
   */
  choiceForTurn: (creating: boolean) => ModelChoiceChange;
}

export function useConversationModel({
  transport,
  id,
  stored,
  assistant,
  models,
}: {
  transport: ChatTransport | undefined;
  id: string;
  /** The conversation's row; `undefined` until its first message leaves. */
  stored: ModelChoice | undefined;
  /** The assistant's own choice; `null` when it is not known. */
  assistant: ModelChoice | null;
  models: readonly OrgModelOption[] | undefined;
}): ConversationModel {
  const queryClient = useQueryClient();
  const orgId = transport?.orgId;
  // Kept with its conversation: the next one opened starts without it.
  const [local, setLocal] = useState<{ id: string; change: ModelChoiceChange }>({ id, change: {} });
  const localChange = local.id === id ? local.change : null;
  const keep = useCallback(
    (change: ModelChoiceChange) =>
      setLocal((held) => ({ id, change: held.id === id ? { ...held.change, ...change } : change })),
    [id],
  );

  const mutationKey = useMemo(() => ["chat-session-model", orgId, id] as const, [orgId, id]);
  const pending = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (mutation) => mutation.state.variables as ModelChoiceChange,
  });
  const { mutate } = useMutation({
    mutationKey,
    // One change at a time: the last pick is the one that stays.
    scope: { id: `chat-session-model:${orgId}:${id}` },
    mutationFn: async (change: ModelChoiceChange) => {
      // The row is listed as the first message leaves, before the server holds it.
      await sessionAnswered(id);
      try {
        await setSessionModel(transport!, id, change);
      } catch (error) {
        // That message was refused and created nothing: the next one carries the choice.
        if (errorStatus(error) !== 404) throw error;
        keep(change);
      }
    },
    onSuccess: (_done, change) =>
      patchSession(queryClient, orgId, id, (row) => ({ ...row, ...change })),
  });

  // By field: the row changes on every signal of the conversation, its model rarely.
  const { model_id, generation } = {
    ...NO_MODEL_CHOICE,
    ...(stored?.model_id || stored?.generation ? stored : localChange),
    ...merged(pending),
  };
  const conversation = useMemo<ModelChoice>(
    () => ({ model_id, generation }),
    [model_id, generation],
  );
  const selected = useMemo(
    () => selectedModelOf(models, conversation, assistant ?? NO_MODEL_CHOICE),
    [models, conversation, assistant],
  );

  const listed = stored !== undefined;
  const change = useCallback(
    (next: ModelChoiceChange) => {
      if (listed) mutate(next);
      else keep(next);
    },
    [listed, mutate, keep],
  );
  const pick = useCallback(
    (modelId: string) => change(pickChange(models ?? [], conversation, modelId)),
    [change, models, conversation],
  );
  const setGeneration = useCallback(
    (generation: ModelGenerationSettings) => change({ generation }),
    [change],
  );

  // A change still on its way is carried by the message too, which may arrive first.
  const getTurn = useLatest({ conversation, sending: merged(pending), listed, shown: selected.id });
  const choiceForTurn = useCallback(
    (creating: boolean): ModelChoiceChange => {
      const { conversation, sending, listed, shown } = getTurn();
      const { model_id: chosen } = conversation;
      // The chosen model is served no more: the message goes to the one the picker names instead.
      if (chosen !== null && shown !== null && chosen !== shown) {
        return { ...sending, model_id: shown };
      }
      return creating || !listed ? conversation : sending;
    },
    [getTurn],
  );

  return useMemo(
    () => ({ selected, pick, setGeneration, choiceForTurn }),
    [selected, pick, setGeneration, choiceForTurn],
  );
}
