// SPDX-License-Identifier: Apache-2.0

/**
 * Which files the chat hands a model: the one rule the engine applies before it sends a file and
 * the composer applies before it warns that one will not be read. Block only what is declared
 * impossible; otherwise send, and the provider decides. A field that is not known never blocks.
 */

import { UNKNOWN_INPUT_MODALITIES } from "@appstrate/runner-pi/model-input";

export type FileKind = "image" | "pdf";

export interface PdfFile {
  name: string;
  data: string;
}

type WirePart = Record<string, unknown>;

/** How an API's payload writes the parts of a message's content. */
export interface WireParts {
  textOf(part: WirePart): string | undefined;
  fileKindOf(part: WirePart): FileKind | undefined;
  writeText(text: string): WirePart;
  /** Absent: the chat has no PDF wire format for this API. */
  writePdf?(file: PdfFile): WirePart;
}
export type PdfWireParts = Required<WireParts>;

const typedParts = (text: string, image: string, pdf?: string): WireParts => ({
  textOf: (part) => (part.type === text && typeof part.text === "string" ? part.text : undefined),
  fileKindOf({ type }) {
    if (type === image) return "image";
    return pdf !== undefined && type === pdf ? "pdf" : undefined;
  },
  writeText: (value) => ({ type: text, text: value }),
});

const PDF_MIME = "application/pdf";
const namedDataUrl = ({ name, data }: PdfFile) => ({
  filename: name,
  file_data: `data:${PDF_MIME};base64,${data}`,
});

const RESPONSES_PARTS = {
  ...typedParts("input_text", "input_image", "input_file"),
  writePdf: (file: PdfFile) => ({ type: "input_file", ...namedDataUrl(file) }),
};

/**
 * The content part types each API's payload carries: pi-ai's converters write the text and the
 * images, `pi-chat/native-pdf.ts` the PDFs. Appstrate's Mistral Conversations adapter has no PDF
 * encoder, so PDFs are not sent to it. An API missing here is sent no PDF, and none of its parts is
 * recognised as a file.
 */
export const WIRE_PARTS = {
  "openai-responses": RESPONSES_PARTS,
  "openai-codex-responses": RESPONSES_PARTS,
  "anthropic-messages": {
    ...typedParts("text", "image", "document"),
    writePdf: ({ data }) => ({
      type: "document",
      source: { type: "base64", media_type: PDF_MIME, data },
    }),
  },
  "openai-completions": {
    ...typedParts("text", "image_url", "file"),
    writePdf: (file) => ({ type: "file", file: namedDataUrl(file) }),
  },
  "mistral-conversations": typedParts("text", "image_url"),
  "google-generative-ai": {
    textOf: ({ text }) => (typeof text === "string" ? text : undefined),
    fileKindOf({ inlineData }) {
      const mimeType = (inlineData as { mimeType?: string } | undefined)?.mimeType;
      if (mimeType === PDF_MIME) return "pdf";
      return mimeType?.startsWith("image/") ? "image" : undefined;
    },
    writeText: (text) => ({ text }),
    writePdf: ({ data }) => ({ inlineData: { mimeType: PDF_MIME, data } }),
  },
} satisfies Record<string, WireParts>;

type WireApi = keyof typeof WIRE_PARTS;
export type PdfWireApi = {
  [K in WireApi]: (typeof WIRE_PARTS)[K] extends PdfWireParts ? K : never;
}[WireApi];

export function wireParts(api: string | null | undefined): WireParts | undefined {
  return api && Object.prototype.hasOwnProperty.call(WIRE_PARTS, api)
    ? WIRE_PARTS[api as WireApi]
    : undefined;
}

export function hasPdfWireFormat(api: string): api is PdfWireApi {
  return wireParts(api)?.writePdf !== undefined;
}

/** Gemini's tool result (`functionResponse`), as pi-ai writes it; `parts` takes files only. */
export interface GeminiToolResult {
  id?: string;
  response: { output: string } | { error: string };
  parts?: WirePart[];
}

export function toolResultText({ response }: GeminiToolResult): string {
  return "error" in response ? response.error : response.output;
}

export function withToolResultText(result: GeminiToolResult, text: string): GeminiToolResult {
  return { ...result, response: "error" in result.response ? { error: text } : { output: text } };
}

/** What one turn sends the model, computed once per turn. */
export interface FileDelivery {
  image: boolean;
  pdf: boolean;
}

export function fileDelivery(model: {
  /** `null`/`undefined`: the API shape is not known (a catalog still loading). */
  api?: string | null;
  /** `null`/`undefined`: the modalities are not known (an alias, a custom model). */
  input?: readonly string[] | null;
}): FileDelivery {
  const image = (model.input ?? UNKNOWN_INPUT_MODALITIES).includes("image");
  // Providers read a PDF's pages as images, so a model declared text-only reads no PDF either.
  return { image, pdf: image && (model.api ? hasPdfWireFormat(model.api) : true) };
}
