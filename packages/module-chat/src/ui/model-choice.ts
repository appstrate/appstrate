// SPDX-License-Identifier: Apache-2.0

/**
 * The model a conversation is on: its own choice, else the assistant's, else the organization's
 * default. A model the catalog no longer serves is passed over, so what the picker names is always
 * one a message can be sent to. Pure: `use-conversation-model.ts` holds the state.
 */

import {
  chosenModel,
  reconcileModelGenerationSettings,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";
import { isModelSelectable } from "@appstrate/core/model-selectable";
import { fileDelivery, type FileDelivery } from "@appstrate/runner-pi/file-input";
import type { OrgModelOption } from "./models-data.ts";

/** A choice as the wire carries it; `null`: none made at this level. */
export interface ModelChoice {
  model_id: string | null;
  generation: ModelGenerationSettings | null;
}

export type ModelChoiceChange = Partial<ModelChoice>;

export const NO_MODEL_CHOICE: ModelChoice = { model_id: null, generation: null };

export interface SelectedModel {
  id: string | null;
  /** What the selected model accepts of the settings in force. */
  generation: ModelGenerationSettings;
  /** The files it is sent: `false` only when the catalog declares it impossible. */
  sends: FileDelivery;
}

type CatalogModel = Pick<OrgModelOption, "id"> &
  Partial<
    Pick<
      OrgModelOption,
      "is_default" | "needs_reconnection" | "enabled" | "generation" | "input" | "apiShape"
    >
  >;

const levelOf = ({ model_id, generation }: ModelChoice) => ({ modelId: model_id, generation });

/** `models` is `undefined` until the catalog is read: the choices then stand as they are. */
export function selectedModelOf(
  models: readonly CatalogModel[] | undefined,
  conversation: ModelChoice,
  assistant: ModelChoice,
): SelectedModel {
  const live = models?.filter(isModelSelectable);
  const chosen = chosenModel(
    levelOf(conversation),
    levelOf(assistant),
    (id) => !live || live.some((model) => model.id === id),
  );
  const id = chosen.modelId ?? (live?.find((model) => model.is_default) ?? live?.[0])?.id ?? null;
  const model = live?.find((candidate) => candidate.id === id);
  return {
    id,
    generation: reconcileModelGenerationSettings(chosen.generation ?? {}, model?.generation),
    sends: fileDelivery(
      model
        ? {
            ...(model.apiShape ? { api: model.apiShape } : {}),
            ...(model.input ? { input: model.input } : {}),
          }
        : {},
    ),
  };
}

/**
 * Picking `id`: the conversation's own settings follow, without what that model refuses. They are
 * said even unchanged: the server clears those of a conversation whose model changes without them.
 */
export function pickChange(
  models: readonly CatalogModel[],
  conversation: ModelChoice,
  id: string,
): ModelChoiceChange {
  const own = conversation.generation;
  if (!own) return { model_id: id };
  const picked = models.find((model) => model.id === id);
  return { model_id: id, generation: reconcileModelGenerationSettings(own, picked?.generation) };
}
