// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { catalogueSpaceId, catalogueSpaces } from "../lib/catalogue-space";
import { useLastScope, useLastSpaceId } from "./use-current-space";
import { useSpaces } from "./use-spaces";

/**
 * The space the catalogue's « Ajouter » and bulk activation act in (the sibling of `usePageSpace`
 * for a page that names none): among the spaces granting the activation of `type`, the pick of
 * this page, in memory and per kind, else the default of `catalogueSpaceId`.
 */
export function useCatalogueSpace(type: PackageType) {
  const { data: listed } = useSpaces();
  const last = useLastSpaceId();
  const lastScope = useLastScope();
  const [picked, setPicked] = useState<{ type: PackageType; spaceId: string } | null>(null);

  const spaces = catalogueSpaces(listed, type);
  const spaceId = catalogueSpaceId(
    spaces,
    picked?.type === type ? picked.spaceId : null,
    last,
    lastScope,
  );
  const space = spaces.find((entry) => entry.id === spaceId);
  return { spaces, spaceId, space, pick: (id: string) => setPicked({ type, spaceId: id }) };
}
