// SPDX-License-Identifier: Apache-2.0

/** One radio choice drawn as a tile: icon, title, description, then whatever the caller lists below. */

import type { ComponentProps, ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { FieldDescription, FieldLabel } from "@appstrate/ui/components/field";
import { RadioGroupItem } from "@appstrate/ui/components/radio-group";

export function ChoiceTile({
  id,
  value,
  icon: Icon,
  title,
  description,
  children,
  ...labelProps
}: Omit<ComponentProps<typeof FieldLabel>, "title" | "children" | "htmlFor"> & {
  id: string;
  value: string;
  icon: LucideIcon;
  title: ReactNode;
  description: ReactNode;
  children?: ReactNode;
}) {
  return (
    <FieldLabel
      htmlFor={id}
      className="group/tile hover:bg-muted/40 relative w-full flex-col items-start gap-3 rounded-lg border p-4 transition-colors"
      {...labelProps}
    >
      <RadioGroupItem value={value} id={id} className="absolute top-4 right-4" />
      <span
        aria-hidden="true"
        className="bg-muted text-muted-foreground group-has-data-checked/tile:bg-primary/10 group-has-data-checked/tile:text-primary flex size-9 items-center justify-center rounded-md transition-colors"
      >
        <Icon className="size-5" />
      </span>
      <span className="flex flex-col gap-1 pr-6">
        <span className="text-foreground text-sm leading-snug font-medium">{title}</span>
        <FieldDescription className="text-xs">{description}</FieldDescription>
      </span>
      {children}
    </FieldLabel>
  );
}
