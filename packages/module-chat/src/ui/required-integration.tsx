// SPDX-License-Identifier: Apache-2.0

/** What the thread says of an integration the assistant requires and could not have. */

import { useChatHost } from "./runtime-context.ts";
import type { IntegrationText } from "./turn-error-state.ts";
import { useIntegration } from "./use-integration.ts";

/** The sentence, naming the integration as its page does; by its id until that name is read. */
export function IntegrationSentence({ sentence, integration }: IntegrationText) {
  const { t, attachTarget } = useChatHost();
  // The assistant lives in the reader's personal space, whatever space the page shows.
  const spaceId = "spaceId" in attachTarget ? attachTarget.spaceId : undefined;
  const read = useIntegration(spaceId && integration, spaceId);
  return t(sentence, { integration: read?.display_name ?? integration });
}
