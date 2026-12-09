// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps, ReactNode } from "react";
import { OptionSelect } from "@/components/app-ui/option-select";

/** A setting's value the reader may not write, as text named by the setting's label. */
export function ReadOnlyValue({
  id,
  labelledBy,
  testId,
  children,
}: {
  id?: string;
  labelledBy?: string;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <p id={id} role="group" aria-labelledby={labelledBy} className="text-sm" data-testid={testId}>
      {children}
    </p>
  );
}

/** A select, or its chosen option's label for a reader who may not write it. */
export function SelectOrText({
  canWrite,
  ...select
}: ComponentProps<typeof OptionSelect> & { canWrite: boolean; "data-testid"?: string }) {
  if (canWrite) return <OptionSelect {...select} />;
  const chosen = [...(select.leading ?? []), ...select.options].find(
    (option) => option.value === select.value,
  );
  return (
    <ReadOnlyValue
      id={select.id}
      labelledBy={select["aria-labelledby"]}
      testId={select["data-testid"]}
    >
      {chosen?.label ?? select.value}
    </ReadOnlyValue>
  );
}
