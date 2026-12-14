// SPDX-License-Identifier: Apache-2.0

/**
 * A row's name as plain text: truncating (a long name must not eat the column's floor) and
 * raised above the row's cover so its `title` reads. Renaming is the row menu's « Renommer »
 * (`RenameModal`), never a click here.
 */
export function RowName({ value, testId }: { value: string; testId?: string }) {
  return (
    <span
      className="relative z-10 block w-fit max-w-full min-w-0 truncate text-sm font-medium"
      title={value}
      data-testid={testId}
    >
      {value}
    </span>
  );
}
