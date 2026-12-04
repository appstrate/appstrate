// SPDX-License-Identifier: Apache-2.0

/**
 * One radio choice drawn as a tile: icon, title, description, then whatever the caller lists
 * below. The radio is named by the title alone; the description and the children describe it.
 * `disabled` greys one tile out: its description then says why it cannot be chosen.
 */

import { useId, type ComponentProps, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { FieldDescription, FieldLabel } from "@appstrate/ui/components/field";
import { RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { cn } from "@appstrate/ui/cn";

export function ChoiceTile({
  id,
  value,
  icon: Icon,
  title,
  description,
  disabled,
  children,
  ...labelProps
}: Omit<ComponentProps<typeof FieldLabel>, "title" | "children" | "htmlFor"> & {
  id: string;
  value: string;
  icon: LucideIcon;
  title: ReactNode;
  description: ReactNode;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const extraId = useId();
  return (
    <FieldLabel
      htmlFor={id}
      className={cn(
        "group/tile relative w-full flex-col items-start gap-3 rounded-lg border p-4 transition-colors",
        disabled ? "cursor-not-allowed opacity-60" : "hover:bg-muted/40",
      )}
      {...labelProps}
    >
      <RadioGroupItem
        value={value}
        id={id}
        disabled={disabled}
        aria-labelledby={titleId}
        aria-describedby={children ? `${descriptionId} ${extraId}` : descriptionId}
        className="absolute top-4 right-4"
      />
      <span
        aria-hidden="true"
        className="bg-muted text-muted-foreground group-has-data-checked/tile:bg-primary/10 group-has-data-checked/tile:text-primary flex size-9 items-center justify-center rounded-md transition-colors"
      >
        <Icon className="size-5" />
      </span>
      <span className="flex flex-col gap-1 pr-6">
        <span id={titleId} className="text-foreground text-sm leading-snug font-medium">
          {title}
        </span>
        <FieldDescription id={descriptionId} className="text-xs">
          {description}
        </FieldDescription>
      </span>
      {children && <span id={extraId}>{children}</span>}
    </FieldLabel>
  );
}
