// SPDX-License-Identifier: Apache-2.0

/** Whether a place takes a file, and how a refusal is said. */

import { formatBytes } from "@appstrate/core/format";
import type { FileFieldLimits } from "@appstrate/core/form";
import { extensionForMime } from "@appstrate/core/naming";
import { UPLOAD_MAX_BYTES } from "@appstrate/core/storage";
import type { Words } from "../words.ts";
import type { UploadRefusal } from "./uploads.ts";

export type FileRefusal =
  | { kind: "type"; accept: string }
  | { kind: "size" | "count"; max: number }
  | { kind: "empty" }
  | UploadRefusal;

/**
 * Whether `accept`, an HTML attribute, names a file: by its extension (`.ext`), its media type
 * (`type/subtype`), the family of it (`type/*`), or any (`*\/*`). An empty one names them all.
 */
function matchesAccept(file: Pick<File, "name" | "type">, accept: string): boolean {
  const allowed = accept
    .split(",")
    .map((each) => each.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  const extension = file.name.includes(".") ? `.${file.name.split(".").pop()!.toLowerCase()}` : "";
  const type = file.type.toLowerCase();
  return allowed.some((each) => {
    if (each === "*/*") return true;
    if (each.startsWith(".")) return each === extension;
    if (each.endsWith("/*")) return type.startsWith(each.slice(0, -1));
    return type === each;
  });
}

/** How many files a place takes, and the size of each, never above the platform's own. */
export const boundsOf = ({ multiple, maxFiles = Infinity, maxSize }: FileFieldLimits) => ({
  count: multiple ? maxFiles : 1,
  size: Math.min(maxSize || UPLOAD_MAX_BYTES, UPLOAD_MAX_BYTES),
});

/**
 * Judges the files of one place in the order they were chosen, `held` being there already. One of
 * another type, too large or empty takes no room, unless it is `kept`: the number alone refuses it.
 */
export function judgeOf(limits: FileFieldLimits, held = 0) {
  const { accept } = limits;
  const { count, size } = boundsOf(limits);
  let taken = held;
  return (file: Pick<File, "name" | "type" | "size">, kept = false): FileRefusal | undefined => {
    if (!kept && accept && !matchesAccept(file, accept)) return { kind: "type", accept };
    if (!kept && file.size > size) return { kind: "size", max: size };
    // A stored one says 0 while its size is not known.
    if (file instanceof File && file.size === 0) return { kind: "empty" };
    taken += 1;
    return taken > count ? { kind: "count", max: count } : undefined;
  };
}

/** An `accept` as a person reads it: a media type whose own extension is there too says nothing more. */
function readableAccept(accept: string): string {
  const formats = accept.split(",").map((each) => each.trim());
  return formats
    .filter((each) => each.endsWith("/*") || !formats.includes(`.${extensionForMime(each)}`))
    .join(", ");
}

/** No key of `chat`, which loads on demand: a form that read one would wait for it. */
export function refusalText(refusal: FileRefusal, { t, locale }: Words): string {
  switch (refusal.kind) {
    case "type":
      return t("settings:file.formats", { formats: readableAccept(refusal.accept) });
    case "size":
      return t("settings:file.tooLarge", { max: formatBytes(refusal.max, locale) });
    case "empty":
      return t("settings:file.empty");
    case "count":
      return t("settings:file.maxFiles", { count: refusal.max });
    case "failed": {
      const { code, message } = refusal;
      const generic = t("settings:file.failed");
      // The app's sentence for it quotes the server's English.
      if (code === "storage_limit_exceeded") return t("settings:file.storageLimit");
      return code ? t(`common:apiError.${code}`, { message, defaultValue: generic }) : generic;
    }
  }
}

/** What a place says of the files it takes, as far as it declares it: their formats, their size. */
export function limitsText(limits: FileFieldLimits, words: Words): string[] {
  const { accept, maxSize } = limits;
  const size = formatBytes(boundsOf(limits).size, words.locale);
  return [
    ...(accept ? [refusalText({ kind: "type", accept }, words)] : []),
    ...(maxSize ? [words.t("settings:file.maxSize", { size })] : []),
  ];
}
