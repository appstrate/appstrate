// SPDX-License-Identifier: Apache-2.0

/** What My assistant saves of the instructions and the model. Pure. */

import type { Assistant, AssistantUpdate } from "../hooks/use-assistant";

type ModelChoice = Pick<Assistant, "model_id" | "generation">;

export const modelChoiceOf = ({ model_id, generation }: ModelChoice): ModelChoice => ({
  model_id,
  generation,
});

interface Draft<T> {
  value: T;
  dirty: boolean;
}

/** Only what the reader changed. Settings are a model's, so a change of model takes them along. */
export function definitionUpdate(
  stored: ModelChoice,
  instructions: Draft<string>,
  { value, dirty }: Draft<ModelChoice>,
): AssistantUpdate {
  return {
    ...(instructions.dirty && { instructions: instructions.value }),
    ...(dirty && (value.model_id === stored.model_id ? { generation: value.generation } : value)),
  };
}
