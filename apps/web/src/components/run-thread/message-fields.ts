// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { fileFieldLimits, fileRefusal, type FileFieldLimits } from "@appstrate/core/form";
import { useSchemaFormLabels } from "../../hooks/use-schema-form-labels";
import { useUploadClient } from "../../hooks/use-upload";
import {
  changedInputValues,
  initialInputValues,
  type FilePlace,
  type MessageInput,
} from "../../lib/agent-input";
import { useMessageDraft, type DraftFile } from "./thread-drafts";

const NO_VALUES: Record<string, unknown> = {};

/**
 * What the fields of `input` hold beside a message, and what the person sets there. `filled` is what
 * the forms fill in by themselves (a `const`), which no one set.
 */
export function useSettings(input: MessageInput | undefined) {
  const { settings, change } = useMessageDraft();
  const [filled, setFilled] = useState(NO_VALUES);
  const locked_fields = input?.locked_fields ?? [];
  const start = { values: { ...filled, ...input?.values }, locked_fields };
  const values = initialInputValues(input, start, settings);
  const set = (next: Record<string, unknown>, byPerson: boolean) => {
    if (!byPerson) {
      const more = changedInputValues(input, { values, locked_fields }, next);
      return setFilled((held) => ({ ...held, ...more }));
    }
    const emptied = Object.fromEntries(Object.keys(values).map((key) => [key, undefined]));
    change(() => ({ settings: changedInputValues(input, start, { ...emptied, ...next }) }));
  };
  /** Gives an emptied field its value back: it is what a launch would use. */
  const refill = () =>
    change((held) => ({
      settings: Object.fromEntries(
        Object.entries(held.settings).filter(([, value]) => value !== undefined),
      ),
    }));
  return { filled, values, set, refill };
}

/** Those of a file field; the message has none of its own, the upload answers with the platform's. */
export const limitsOf = (input: MessageInput | undefined, place: FilePlace): FileFieldLimits =>
  place === null
    ? { multiple: true }
    : fileFieldLimits(input!.schema.properties[place]!, input!.file_constraints?.[place]);

/** Puts files in a place of the message: each goes up at once, or says why it does not. */
export function useAttach(input: MessageInput | undefined) {
  const draft = useMessageDraft();
  const labels = useSchemaFormLabels();
  const upload = useUploadClient();
  return (place: FilePlace, files: File[]) => {
    const { multiple, maxFiles, accept, maxSize } = limitsOf(input, place);
    const most = multiple ? maxFiles : 1;
    let count = draft.files.filter((held) => held.place === place && !held.error).length;
    const added = files.map((file): DraftFile => {
      const refusal = fileRefusal(file, { accept, maxSize });
      let error: string | undefined;
      if (refusal === "type") error = labels.extError(file.name, accept!);
      else if (refusal === "size") error = labels.sizeError(file.name, labels.formatSize(maxSize!));
      else if (count === most) error = labels.maxFiles(most);
      else count += 1;
      return { id: crypto.randomUUID(), place, file, error, upload: new AbortController() };
    });
    draft.change((held) => ({ files: [...held.files, ...added] }));
    const land = (id: string, end: Pick<DraftFile, "uri" | "error">) =>
      draft.change((held) => ({
        files: held.files.map((each) => (each.id === id ? { ...each, ...end } : each)),
      }));
    for (const { id, file, error, upload: going } of added) {
      if (error) continue;
      upload(file, going.signal).then(
        (uri) => land(id, { uri }),
        (failure: unknown) => land(id, { error: labels.uploadError(failure) }),
      );
    }
  };
}
