// SPDX-License-Identifier: Apache-2.0

import { useComposer, type ComposerGiven } from "@appstrate/ui/composer/use-composer";
import { drafts } from "../stores/composer-drafts";
import { useTranscriptWords } from "./use-run-transcript";
import { useSpaceLabelOf } from "./use-spaces";

/** A message to an agent being written, whose files go up in `spaceId`, where its run is launched. */
export function useAgentComposer({
  spaceId,
  ...given
}: Omit<ComposerGiven, "drafts" | "space" | "t" | "locale"> & { spaceId: string }) {
  const words = useTranscriptWords();
  const name = useSpaceLabelOf()(spaceId) ?? "";
  return useComposer({ ...given, ...words, drafts, space: { id: spaceId, name } });
}
