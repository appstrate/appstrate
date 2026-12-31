// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { useRef, useState, useCallback, useEffect, useMemo } from "react";
import { X } from "lucide-react";
import { errorId, type WidgetProps } from "@rjsf/utils";
import { formatBytes } from "@appstrate/core/format";
import { getErrorMessage } from "@appstrate/core/errors";
import { Button } from "../components/button.tsx";
import { Label } from "../components/label.tsx";
import { cn } from "../cn.ts";
import { isAttachmentUri } from "@appstrate/core/file-uri";
import { fileRefusal, type FileFieldLimits } from "@appstrate/core/form";
import type { UploadFn } from "./upload-client.ts";
import type { SchemaFormContext } from "./context.ts";

interface Attachment {
  uri: string;
  name: string;
  size: number;
}

function attachmentsFromValue(value: unknown): Attachment[] {
  const list: Attachment[] = [];
  const raw = Array.isArray(value) ? value : value != null ? [value] : [];
  for (const v of raw) {
    if (isAttachmentUri(v)) {
      const tail = v.slice(v.indexOf("://") + 3);
      list.push({ uri: v, name: tail, size: 0 });
    }
  }
  return list;
}

/**
 * Labels consumed by FileWidget. Callers can pass translated strings via
 * `<SchemaForm labels={...}>` so the widget integrates with the host app's
 * i18n system without this package taking a hard dependency on i18next.
 */
export interface FileWidgetLabels {
  uploading?: string;
  dragDrop?: string;
  addFile?: string;
  uploadsDisabled?: string;
  maxSize?: (size: string) => string;
  maxFiles?: (count: number) => string;
  formats?: (formats: string) => string;
  extError?: (name: string, accept: string) => string;
  sizeError?: (name: string, size: string) => string;
  /** Renders a byte count; the sizes handed to `maxSize` / `sizeError` come from it. */
  formatSize?: (bytes: number) => string;
  /** The sentence for a failed upload. */
  uploadError?: (err: unknown) => string;
}

const DEFAULT_LABELS: Required<FileWidgetLabels> = {
  uploading: "Uploading…",
  dragDrop: "Drag and drop a file here, or click to select",
  addFile: "Add file",
  uploadsDisabled: "File uploads are not configured for this form.",
  maxSize: (size) => `Max ${size}`,
  maxFiles: (count) => `At most ${count} files allowed`,
  formats: (formats) => `Formats: ${formats}`,
  extError: (name, accept) => `${name} is not a supported format (${accept})`,
  sizeError: (name, size) => `${name} exceeds the ${size} size limit`,
  formatSize: formatBytes,
  uploadError: getErrorMessage,
};

/**
 * RJSF file widget. Accepts:
 *   - `{ type: "string", format: "uri", contentMediaType }`            → single
 *   - `{ type: "array", items: { type: "string", format: "uri", … } }` → multi
 *
 * The binary is uploaded directly to storage by the host-supplied
 * `registry.formContext.upload` function, and `onChange` writes back an
 * `upload://upl_xxx` URI (or array of URIs). RJSF then validates the schema
 * on this URI — the server re-validates when the run is triggered.
 */
export function FileWidget(props: WidgetProps) {
  const {
    id,
    value,
    onChange,
    required,
    label,
    schema,
    disabled,
    readonly,
    options,
    rawErrors,
    registry,
  } = props;
  const ctx = (registry?.formContext ?? {}) as SchemaFormContext;
  const labels = useMemo<Required<FileWidgetLabels>>(
    () => ({ ...DEFAULT_LABELS, ...(ctx.labels ?? {}) }),
    [ctx.labels],
  );
  const upload: UploadFn | null = ctx.upload ?? null;
  const nameOf = ({ uri, name }: Attachment) => ctx.fileNames?.[uri] ?? name;

  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>(() => attachmentsFromValue(value));
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  // Digest of the externally-supplied value's URIs — the authoritative content
  // of the field, independent of our richer local rows.
  const valueSignature = useMemo(
    () =>
      attachmentsFromValue(value)
        .map((a) => a.uri)
        .join(" "),
    [value],
  );
  // Re-sync the display when the external value changes out from under us — a
  // form reset that clears formData, or a host programmatically setting a new
  // value. Without this the local `attachments` state (seeded once at mount)
  // diverges from formData and keeps showing stale files. When the URI set
  // still matches our local rows we keep them (they carry the name/size the
  // upload captured, which a bare `upload://` URI can't recover). After our own
  // `commit` the signatures already match, so this is a no-op there and never
  // clobbers an in-progress edit.
  // Implemented as the React-blessed "adjust state during render on prop
  // change" pattern (store the last-seen signature, reconcile inline) rather
  // than a setState-in-effect — the latter triggers a cascading extra render
  // and is banned by the React Compiler lint.
  const [syncedSignature, setSyncedSignature] = useState(valueSignature);
  if (syncedSignature !== valueSignature) {
    setSyncedSignature(valueSignature);
    setAttachments((prev) =>
      prev.map((a) => a.uri).join(" ") === valueSignature ? prev : attachmentsFromValue(value),
    );
  }

  const multiple = schema.type === "array" || (options?.multiple as boolean | undefined) === true;
  const { accept, maxSize, maxFiles } = (options ?? {}) as FileFieldLimits;

  const commit = useCallback(
    (next: Attachment[]) => {
      setAttachments(next);
      if (multiple) {
        onChange(next.map((a) => a.uri));
      } else {
        onChange(next[0]?.uri);
      }
    },
    [multiple, onChange],
  );

  const addFiles = useCallback(
    async (incoming: File[]) => {
      setError(null);
      if (!upload) {
        setError(labels.uploadsDisabled);
        return;
      }
      for (const f of incoming) {
        const refusal = fileRefusal(f, { accept, maxSize });
        if (refusal === "type") {
          setError(labels.extError(f.name, accept!));
          return;
        }
        if (refusal === "size") {
          setError(labels.sizeError(f.name, labels.formatSize(maxSize!)));
          return;
        }
      }
      const willHave = attachments.length + incoming.length;
      if (multiple && maxFiles && willHave > maxFiles) {
        setError(labels.maxFiles(maxFiles));
        return;
      }

      setUploading(true);
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const uploaded: Attachment[] = [];
      try {
        for (const f of incoming) {
          const uri = await upload(f, ctrl.signal);
          uploaded.push({ uri, name: f.name, size: f.size });
        }
        const next = multiple ? [...attachments, ...uploaded] : uploaded.slice(0, 1);
        commit(next);
      } catch (e) {
        if ((e as { name?: string }).name === "AbortError") return;
        // Preserve the files that uploaded successfully before this one failed:
        // discarding a whole multi-file batch on a single late failure would
        // force the user to re-add everything. Single-file mode keeps only one
        // file, so there is nothing partial to salvage there.
        if (multiple && uploaded.length > 0) commit([...attachments, ...uploaded]);
        setError(labels.uploadError(e));
      } finally {
        setUploading(false);
        if (abortRef.current === ctrl) abortRef.current = null;
      }
    },
    [accept, attachments, commit, labels, maxFiles, maxSize, multiple, upload],
  );

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length > 0) void addFiles(dropped);
  };

  const handleSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files || []);
    if (selected.length > 0) void addFiles(selected);
    e.target.value = "";
  };

  const remove = (idx: number) => {
    commit(attachments.filter((_, i) => i !== idx));
    setError(null);
  };

  const locked = disabled || readonly || uploading;
  const labelId = `${id}-label`;
  const inputId = `${id}-file`;
  // The hidden input takes no focus: what stands for it has the field's id.
  const control = {
    id,
    "aria-labelledby": `${labelId} ${id}`,
    "aria-describedby": rawErrors?.length ? errorId(id) : undefined,
  };

  return (
    <div className="space-y-2">
      <Label id={labelId} htmlFor={inputId}>
        {label}
        {required && " *"}
      </Label>
      {attachments.length === 0 ? (
        <div
          {...control}
          role="button"
          tabIndex={locked ? -1 : 0}
          aria-disabled={locked || undefined}
          aria-label={labels.addFile}
          className={cn(
            "text-muted-foreground hover:border-muted-foreground/50 focus-visible:ring-ring flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 text-center text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none",
            dragOver && "border-primary bg-primary/5",
            locked && "pointer-events-none opacity-60",
          )}
          onClick={() => !locked && inputRef.current?.click()}
          onKeyDown={(e) => {
            // With Cmd or Ctrl, Enter is the form's.
            if (locked || e.metaKey || e.ctrlKey) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!locked) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => !locked && handleDrop(e)}
        >
          {uploading ? labels.uploading : labels.dragDrop}
          {accept && <span className="mt-1 text-xs">{labels.formats(accept)}</span>}
          {maxSize && (
            <span className="mt-1 text-xs">{labels.maxSize(labels.formatSize(maxSize))}</span>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            {attachments.map((a, i) => (
              <div
                key={`${a.uri}-${i}`}
                className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"
              >
                <span className="truncate font-medium">{nameOf(a)}</span>
                {a.size > 0 && (
                  <span className="text-muted-foreground ml-2 shrink-0">
                    {labels.formatSize(a.size)}
                  </span>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground desktop-pointer:size-7 ml-2 shrink-0"
                  disabled={locked}
                  aria-label={`${ctx.labels?.removeItem ?? "Remove"} ${nameOf(a)}`}
                  data-remove-file=""
                  onClick={() => remove(i)}
                >
                  <X className="size-4" />
                </Button>
              </div>
            ))}
          </div>
          {multiple && (!maxFiles || attachments.length < maxFiles) && (
            <Button
              {...control}
              type="button"
              variant="outline"
              size="sm"
              disabled={locked}
              onClick={() => inputRef.current?.click()}
            >
              {uploading ? labels.uploading : labels.addFile}
            </Button>
          )}
        </>
      )}
      {error && <p className="text-destructive text-sm">{error}</p>}
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept={accept}
        multiple={multiple}
        disabled={locked}
        onChange={handleSelect}
        className="hidden"
      />
    </div>
  );
}
