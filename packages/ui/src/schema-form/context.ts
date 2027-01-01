// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { createContext } from "react";
import type { StoredFile } from "../files/uploads.ts";
import type { Words } from "../words.ts";

export interface SchemaFormLabels {
  addItem?: string;
  removeItem?: string;
  moveItemUp?: string;
  moveItemDown?: string;
  /** Shown in an open select when what was typed matches no option. */
  noOptions?: string;
  /** BCP 47 tag the date echo is written in; `undefined` uses the browser's. */
  locale?: string;
  /** Soft warning under a date whose year is below 1000 (`year` is zero-padded to four digits). */
  unusualYear?: (year: string) => string;
  /** Sentence for a failed JSON Schema keyword and its Ajv `params`; `undefined` keeps Ajv's. */
  validationError?: (keyword: string, params: Record<string, unknown>) => string | undefined;
}

/**
 * Shape of `formContext` that `SchemaForm` feeds to RJSF templates and
 * widgets. Templates should read it via `registry.formContext as SchemaFormContext`
 * rather than re-declaring ad-hoc types.
 */
export interface SchemaFormContext {
  labels?: SchemaFormLabels;
}

/** What the file fields of a form have of its host, with the words they speak. */
export interface FileHost extends Words {
  /** Answers the address the file is at, and rejects once `signal` aborts. */
  upload: (file: File, signal: AbortSignal) => Promise<string>;
  /** What is known of the file at an address. */
  fileOf: (uri: string) => File | StoredFile | undefined;
}

/** Not in `formContext`: RJSF holds any two functions for equal, and would keep the former ones. */
export const FileHostContext = createContext<FileHost | null>(null);
