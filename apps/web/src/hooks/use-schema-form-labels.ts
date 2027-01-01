// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { SchemaFormLabels } from "@appstrate/ui/schema-form";

/**
 * Builds the `labels` prop for `<SchemaForm>` from the i18next `settings`
 * namespace so the shared core widget picks up Appstrate's FR/EN strings.
 * Stable until the language changes, so `<SchemaForm>`'s own memos hold.
 */
export function useSchemaFormLabels(): Required<SchemaFormLabels> {
  const { t, i18n } = useTranslation(["settings", "common"]);
  return useMemo<Required<SchemaFormLabels>>(
    () => ({
      addItem: t("btn.add", { ns: "common" }),
      removeItem: t("btn.remove", { ns: "common" }),
      moveItemUp: t("btn.moveUp", { ns: "common" }),
      moveItemDown: t("btn.moveDown", { ns: "common" }),
      noOptions: t("toolbar.noResults", { ns: "common" }),
      locale: i18n.language,
      unusualYear: (year) => t("date.unusualYear", { ns: "settings", year }),
      // Ajv's `params` carry the bound (`limit`, also the plural `count`), the `format`…
      validationError: (keyword, params) =>
        t(`validation.schema.${keyword}`, {
          ...params,
          count: typeof params.limit === "number" ? params.limit : undefined,
          ns: "common",
          defaultValue: "",
        }) || undefined,
    }),
    [t, i18n.language],
  );
}
