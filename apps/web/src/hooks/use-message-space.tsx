// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useSpaceStep } from "./use-space-step";
import { useSpaces } from "./use-spaces";

/**
 * The space a new conversation with an agent is written in, among those that offer it: the only one
 * at once, else the one its reader picks in the step (`node`), opened on `opensOn`.
 */
export function useMessageSpace(): {
  choose: (request: {
    agentName: string;
    spaceIds: readonly string[];
    opensOn: string | null;
    onPick: (spaceId: string) => void;
  }) => void;
  node: ReactNode;
} {
  const { t } = useTranslation("agents");
  const { data: spaces } = useSpaces();
  const { ask, node } = useSpaceStep();
  return {
    choose: ({ agentName, spaceIds, opensOn, onPick }) => {
      if (spaceIds.length === 1) return onPick(spaceIds[0]!);
      ask({
        spaces: (spaces ?? []).filter(({ id }) => spaceIds.includes(id)),
        title: t("discussStep.title", { agent: agentName }),
        confirm: t("discussStep.confirm"),
        ownerSpaceId: opensOn,
        onPick,
      });
    },
    node,
  };
}
