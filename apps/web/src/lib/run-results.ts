// SPDX-License-Identifier: Apache-2.0

export interface RunResultsStateInput {
  status: string;
  output: Record<string, unknown> | null;
  expectedDocumentCount: number;
  loadedDocumentCount: number;
  hasRunMemory: boolean;
  hasPrimaryDocument: boolean;
}

/** What a run left. A failed or loading file list is the view's to say: only counts and rows are read here. */
export function classifyRunResults(input: RunResultsStateInput) {
  const hasStructuredOutput = !!input.output && Object.keys(input.output).length > 0;
  const shouldRenderDocuments =
    input.loadedDocumentCount > 0 || input.expectedDocumentCount > 0 || input.hasPrimaryDocument;
  const hasDurableProduction =
    input.loadedDocumentCount > 0 ||
    input.expectedDocumentCount > 0 ||
    hasStructuredOutput ||
    input.hasRunMemory ||
    input.hasPrimaryDocument;

  return {
    hasStructuredOutput,
    shouldRenderDocuments,
    hasProduction: hasDurableProduction,
    isPartial: (input.status === "failed" || input.status === "cancelled") && hasDurableProduction,
  };
}
