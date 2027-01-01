// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { Words } from "@appstrate/ui/words";

/** What the shared components speak with: the keys of `namespaces`, in the reader's language. */
export function useWords(...namespaces: string[]): Words {
  const { t, i18n } = useTranslation(namespaces);
  return useMemo(
    () => ({ t: (key, params) => t(key, params ?? {}), locale: i18n.language }),
    [t, i18n.language],
  );
}
