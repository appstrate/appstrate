// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { SpaceTile, type SpaceListed } from "./space-name";
import { packageOwnerName } from "../lib/package-owner";

/** A package's home as its owner: the space's tile and the name the move and « Accès » dialogs give it. */
export function OwnerSpaceName({
  space,
}: {
  space: SpaceListed & Parameters<typeof packageOwnerName>[0];
}) {
  const { t } = useTranslation("settings");
  return (
    <span className="flex min-w-0 items-center gap-2.5 text-sm">
      <SpaceTile space={space} size="md" />
      <span className="truncate">{packageOwnerName(space, t)}</span>
    </span>
  );
}
