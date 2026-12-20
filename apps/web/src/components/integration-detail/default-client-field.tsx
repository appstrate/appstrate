// SPDX-License-Identifier: Apache-2.0

/**
 * A default OAuth client of an auth, chosen in a select: the working space's (which may inherit the
 * organization's) or the organization's. Without the right to write it reads as text.
 */

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@appstrate/ui/components/select";
import type { ReactNode } from "react";
import { SaveFeedback } from "../settings/save-feedback";
import { SettingRow } from "../settings/setting-row";

export interface DefaultClientOption {
  value: string;
  label: string;
  /** Shown, not choosable: the server would refuse it, and the label says why. */
  disabled?: boolean;
}

export function DefaultClientField({
  label,
  description,
  options,
  value,
  placeholder,
  canWrite,
  mutation,
  onSelect,
  testId,
  note,
}: {
  label: string;
  description: string;
  options: readonly DefaultClientOption[];
  /** The chosen option's value; `null` when the organization has no default. */
  value: string | null;
  /** Read when `value` is `null`. */
  placeholder?: string;
  canWrite: boolean;
  mutation: { isPending: boolean; isSuccess: boolean; isError: boolean };
  onSelect: (value: string) => void;
  testId: string;
  /** Under the control: the spaces holding their own choice, on the organization's field. */
  note?: ReactNode;
}) {
  const current = options.find((option) => option.value === value)?.label ?? placeholder ?? "";
  return (
    <SettingRow
      label={label}
      description={description}
      note={note}
      status={
        canWrite && (
          <SaveFeedback
            pending={mutation.isPending}
            success={mutation.isSuccess}
            error={mutation.isError}
          />
        )
      }
    >
      {(labelId) =>
        canWrite ? (
          <div className="flex w-full max-w-md flex-col gap-2">
            <Select
              value={value}
              onValueChange={(next) => {
                if (next && next !== value) onSelect(next);
              }}
              items={Object.fromEntries(options.map((option) => [option.value, option.label]))}
              disabled={mutation.isPending}
            >
              <SelectTrigger aria-labelledby={labelId} data-testid={testId}>
                <SelectValue placeholder={placeholder} />
              </SelectTrigger>
              <SelectContent>
                {options.map((option) => (
                  <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <p className="text-sm" data-testid={testId}>
            {current}
          </p>
        )
      }
    </SettingRow>
  );
}
