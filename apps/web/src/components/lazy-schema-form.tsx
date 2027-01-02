// SPDX-License-Identifier: Apache-2.0

import { lazy, Suspense, forwardRef } from "react";
import type RjsfForm from "@rjsf/core";
import type { SchemaFormProps } from "@appstrate/ui/schema-form";
import { SchemaFormOutline } from "@appstrate/ui/schema-form/outline";
import { useFileHost, type FileHostGiven } from "../hooks/use-file-host";
import { useSchemaFormLabels } from "../hooks/use-schema-form-labels";
import { FormSkeleton } from "./form-skeleton";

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

export interface LazySchemaFormProps
  extends Omit<SchemaFormProps, "files" | "labels">, FileHostGiven {}

export const LazySchemaForm = forwardRef<RjsfForm, LazySchemaFormProps>(function LazySchemaForm(
  { stored, onUploads, ...form },
  ref,
) {
  const files = useFileHost({ stored, onUploads });
  const labels = useSchemaFormLabels();
  return (
    <Suspense
      fallback={
        <FormSkeleton>
          <SchemaFormOutline {...form} files={files} labels={labels} />
        </FormSkeleton>
      }
    >
      <SchemaFormInner ref={ref} {...form} files={files} labels={labels} />
    </Suspense>
  );
});
