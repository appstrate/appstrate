// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useOrg } from "./use-org";
import { useSpaces } from "./use-spaces";
import { useCurrentSpaceId } from "./use-current-space";
import { useSpansSpaces } from "./use-spans-spaces";
import { spaceLabel } from "../lib/space-label";

/**
 * Where the user stands: the working space (null where the page spans spaces, `spanning`), the
 * context's label (the space, or « Tous les espaces »), and « Organization, context » as a screen
 * reader says it. The switcher and the shell's sidebar opener read them. Before the space listing
 * answers, a reader who chose « Tous les espaces » already reads it: an organization switch lands
 * there, and the label waits only when it would name a space.
 */
export function useContextNames() {
  const { t } = useTranslation();
  const { currentOrg } = useOrg();
  const { data: spaces } = useSpaces();
  const currentSpaceId = useCurrentSpaceId();
  const spanning = useSpansSpaces();
  const currentSpace = spanning ? null : (spaces?.find((s) => s.id === currentSpaceId) ?? null);
  const contextLabel = spanning
    ? t("overview.title")
    : currentSpace
      ? spaceLabel(currentSpace, t)
      : undefined;
  return {
    currentSpace,
    spanning,
    contextLabel,
    names: [currentOrg?.name, contextLabel].filter(Boolean).join(", "),
  };
}
