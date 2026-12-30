// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { extensionForMime } from "@appstrate/core/naming";
import type { SchemaFormLabels } from "@appstrate/ui/schema-form";
import { formatBytes } from "../lib/format-bytes";
import { errorMessage } from "../lib/mutation-error";

/** An `accept` as a person reads it: a media type whose own extension is there too says nothing more. */
function readableAccept(accept: string): string {
  const formats = accept.split(",").map((each) => each.trim());
  return formats
    .filter((each) => each.endsWith("/*") || !formats.includes(`.${extensionForMime(each)}`))
    .join(", ");
}

/**
 * Builds the `labels` prop for `<SchemaForm>` from the i18next `settings`
 * namespace so the shared core widget picks up Appstrate's FR/EN strings.
 * Stable until the language changes, so `<SchemaForm>`'s own memos hold.
 */
export function useSchemaFormLabels(): Required<SchemaFormLabels> {
  const { t, i18n } = useTranslation(["settings", "common"]);
  return useMemo<Required<SchemaFormLabels>>(
    () => ({
      uploading: t("file.uploading", { ns: "settings" }),
      uploadsDisabled: t("file.uploadsDisabled", { ns: "settings" }),
      dragDrop: t("file.dragDrop", { ns: "settings" }),
      addFile: t("file.addFile", { ns: "settings" }),
      maxSize: (size) => t("file.maxSize", { ns: "settings", size }),
      maxFiles: (count) => t("file.maxFiles", { ns: "settings", count }),
      formats: (accept) => t("file.formats", { ns: "settings", formats: readableAccept(accept) }),
      extError: (name, accept) =>
        t("file.extError", { ns: "settings", name, accept: readableAccept(accept) }),
      sizeError: (name, size) => t("file.sizeError", { ns: "settings", name, size }),
      formatSize: formatBytes,
      uploadError: errorMessage,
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
