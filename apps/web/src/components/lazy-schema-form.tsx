// SPDX-License-Identifier: Apache-2.0

import { lazy, Suspense, forwardRef } from "react";
import type RjsfForm from "@rjsf/core";
import type { SchemaFormProps } from "@appstrate/ui/schema-form";
import { useFileHost, type FileHostGiven } from "../hooks/use-file-host";
import { useSchemaFormLabels } from "../hooks/use-schema-form-labels";
import { SettingsSkeleton } from "./loading-skeletons";

/**
 * Lazy boundary around `@appstrate/ui/schema-form` so the RJSF + AJV stack
 * (~100 KB gzip) is fetched only when a JSON-Schema form actually renders
 * (run modal, schedule form, overrides panel, configuration tab) instead of
 * shipping in the entry chunk.
 *
 * It gives the form what it has of this page, its labels and what its file
 * fields need. The `RjsfForm` ref contract is the underlying `SchemaForm`'s.
 */
const SchemaFormInner = lazy(() =>
  import("@appstrate/ui/schema-form").then((m) => ({ default: m.SchemaForm })),
);

/** One row per top-level field, so the form replaces its wait at its own height (capped). */
function waitingRows(wrapper: SchemaFormProps["wrapper"]): number {
  const fields = Object.keys(wrapper.schema.properties ?? {}).length;
  return Math.min(Math.max(fields, 1), 6);
}

export interface LazySchemaFormProps
  extends Omit<SchemaFormProps, "files" | "labels">, FileHostGiven {}

export const LazySchemaForm = forwardRef<RjsfForm, LazySchemaFormProps>(function LazySchemaForm(
  { stored, onUploads, ...form },
  ref,
) {
  const files = useFileHost({ stored, onUploads });
  const labels = useSchemaFormLabels();
  return (
    <Suspense fallback={<SettingsSkeleton rows={waitingRows(form.wrapper)} />}>
      <SchemaFormInner ref={ref} {...form} files={files} labels={labels} />
    </Suspense>
  );
});
