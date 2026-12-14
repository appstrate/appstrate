// SPDX-License-Identifier: Apache-2.0

/** The step that asks for a space at click time in « Tous les espaces ». */

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@appstrate/ui/components/field";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { PendingButton } from "@/components/app-ui/pending-button";
import { spaceLabel } from "../lib/space-label";
import {
  orderStepSpaces,
  preselectedStepSpace,
  type StepPreselect,
  type StepSpace,
} from "../lib/space-step";
import { Modal } from "./modal";
import { SpaceName, type SpaceListed } from "./space-name";

/** A space the step offers. */
export type StepChoiceSpace = SpaceListed & StepSpace;

/** Spaces left out of the list, and why (« l'agent n'y est pas actif »). */
export interface StepExcluded {
  count: number;
  reason: string;
}

/** A single-choice radio list of spaces, the personal one first. `hints` add a muted line per space id. */
export function SpaceChoiceList({
  spaces,
  value,
  onChange,
  hints,
  name,
}: {
  spaces: readonly StepChoiceSpace[];
  value: string | null;
  onChange: (spaceId: string) => void;
  hints?: Readonly<Record<string, string>>;
  name: string;
}) {
  const { t } = useTranslation("common");
  const prefix = useId();
  const ordered = orderStepSpaces(spaces, (space) => spaceLabel(space, t));
  return (
    <RadioGroup
      name={name}
      value={value ?? ""}
      aria-label={t("spaceStep.field")}
      onValueChange={(next) => onChange(next as string)}
    >
      {ordered.map((space) => (
        <Field key={space.id} orientation="horizontal" className="items-center">
          <RadioGroupItem value={space.id} id={`${prefix}-${space.id}`} className="shrink-0" />
          <FieldContent>
            <FieldLabel htmlFor={`${prefix}-${space.id}`} className="text-foreground">
              <SpaceName space={space} size="md" />
            </FieldLabel>
            {hints?.[space.id] && <FieldDescription>{hints[space.id]}</FieldDescription>}
          </FieldContent>
        </Field>
      ))}
    </RadioGroup>
  );
}

/** {@link SpaceChoiceList} under an « Espace » legend, to head an existing dialog. */
export function SpaceField(props: Omit<Parameters<typeof SpaceChoiceList>[0], "name">) {
  const { t } = useTranslation("common");
  const name = useId();
  return (
    <FieldSet className="gap-3">
      <FieldLegend variant="label" className="mb-0">
        {t("spaceStep.field")}
      </FieldLegend>
      <SpaceChoiceList {...props} name={name} />
    </FieldSet>
  );
}

/** The step's content without its dialog (portals do not render in tests): the list and the summary line. */
export function SpaceStepBody({
  spaces,
  value,
  onChange,
  hints,
  excluded,
}: {
  spaces: readonly StepChoiceSpace[];
  value: string | null;
  onChange: (spaceId: string) => void;
  hints?: Readonly<Record<string, string>>;
  excluded?: StepExcluded;
}) {
  const { t } = useTranslation("common");
  const name = useId();
  return (
    <div className="grid gap-3">
      <SpaceChoiceList
        spaces={spaces}
        value={value}
        onChange={onChange}
        hints={hints}
        name={name}
      />
      {excluded && excluded.count > 0 && excluded.reason && (
        <p className="text-muted-foreground text-xs">
          {t("spaceStep.excluded", { count: excluded.count, reason: excluded.reason })}
        </p>
      )}
    </div>
  );
}

/** The step's cancel and confirm buttons; confirm is the verb and waits for a choice. */
export function SpaceStepFooter({
  confirm,
  selected,
  destructive,
  pending,
  onConfirm,
  onClose,
}: {
  confirm: string;
  selected: boolean;
  destructive?: boolean;
  pending?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("common");
  return (
    <>
      <Button variant="outline" onClick={onClose} disabled={pending}>
        {t("btn.cancel")}
      </Button>
      <PendingButton
        variant={destructive ? "destructive" : "default"}
        onClick={onConfirm}
        pending={pending}
        disabled={!selected}
      >
        {confirm}
      </PendingButton>
    </>
  );
}

/** Asks which of `spaces` an action acts in. Mounted while open. */
export function SpaceStepDialog({
  title,
  confirm,
  spaces,
  preselect = "personal",
  ownerSpaceId,
  excluded,
  hints,
  destructive,
  pending,
  onConfirm,
  onClose,
}: {
  title: string;
  confirm: string;
  spaces: readonly StepChoiceSpace[];
  preselect?: StepPreselect;
  ownerSpaceId?: string | null;
  excluded?: StepExcluded;
  hints?: Readonly<Record<string, string>>;
  destructive?: boolean;
  pending?: boolean;
  onConfirm: (spaceId: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(() => preselectedStepSpace(spaces, preselect, ownerSpaceId));
  return (
    <Modal
      title={title}
      onClose={onClose}
      preventClose={pending}
      actions={
        <SpaceStepFooter
          confirm={confirm}
          selected={value !== null}
          destructive={destructive}
          pending={pending}
          onConfirm={() => value !== null && onConfirm(value)}
          onClose={onClose}
        />
      }
    >
      <SpaceStepBody
        spaces={spaces}
        value={value}
        onChange={setValue}
        hints={hints}
        excluded={excluded}
      />
    </Modal>
  );
}
