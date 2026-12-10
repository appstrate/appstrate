// SPDX-License-Identifier: Apache-2.0

import { useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";
import { Checkbox } from "@appstrate/ui/components/checkbox";

/**
 * A shadcn `Checkbox` with its label and description, the label targeting the box. The box is
 * centred on the label's line whatever it holds (a line of text, a space tile); the description
 * sits under the label and describes the box.
 */
export function CheckboxField({
  id,
  label,
  description,
  className,
  disabled,
  ...props
}: Omit<ComponentProps<typeof Checkbox>, "id"> & {
  id: string;
  label: ReactNode;
  description?: ReactNode;
}) {
  const descriptionId = useId();
  return (
    <div
      className={cn("grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1", className)}
    >
      <Checkbox
        id={id}
        disabled={disabled}
        aria-describedby={description ? descriptionId : undefined}
        {...props}
      />
      <label
        htmlFor={id}
        className={cn(
          "mb-0 flex min-w-0 items-center text-sm leading-none font-medium",
          disabled ? "cursor-not-allowed opacity-70" : "cursor-pointer",
        )}
      >
        {label}
      </label>
      {description && (
        <span
          id={descriptionId}
          className={cn("text-muted-foreground col-start-2 text-xs", disabled && "opacity-70")}
        >
          {description}
        </span>
      )}
    </div>
  );
}
