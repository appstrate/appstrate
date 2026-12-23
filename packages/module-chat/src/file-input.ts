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

/** One entry of a message's content, as an API's payload writes it. */
type WirePart = Record<string, unknown>;

/** How an API's payload tells its content parts apart, and how the chat writes its own. */
export interface WireParts {
  /** The text of a text part; undefined for any other part. */
  textOf(part: WirePart): string | undefined;
  /** The file a part carries; undefined for any other part. */
  fileKindOf(part: WirePart): FileKind | undefined;
  writeText(text: string): WirePart;
  /** Absent: the chat has no PDF wire format for this API. */
  writePdf?(file: PdfFile): WirePart;
}
export type PdfWireParts = Required<WireParts>;

/** The formats whose parts name what they are in `type`. */
function typedParts(text: string, image: string): WireParts;
function typedParts(
  text: string,
  image: string,
  pdf: string,
  pdfBody: (file: PdfFile) => WirePart,
): PdfWireParts;
function typedParts(
  text: string,
  image: string,
  pdf?: string,
  pdfBody?: (file: PdfFile) => WirePart,
): WireParts {
  return {
    textOf: ({ type, text: value }) =>
      type === text && typeof value === "string" ? value : undefined,
    fileKindOf({ type }) {
      if (type === image) return "image";
      return pdf !== undefined && type === pdf ? "pdf" : undefined;
    },
    writeText: (value) => ({ type: text, text: value }),
    ...(pdfBody ? { writePdf: (file: PdfFile) => ({ type: pdf, ...pdfBody(file) }) } : {}),
  };
}

const PDF_MIME = "application/pdf";
const dataUrl = (file: PdfFile) => `data:${PDF_MIME};base64,${file.data}`;
const namedDataUrl = (file: PdfFile) => ({ filename: file.name, file_data: dataUrl(file) });

const RESPONSES_PARTS = typedParts("input_text", "input_image", "input_file", namedDataUrl);

/** Gemini's parts have no `type`: their key says what they are, and a file its media type. */
const GEMINI_PARTS: PdfWireParts = {
  textOf: ({ text }) => (typeof text === "string" ? text : undefined),
  fileKindOf({ inlineData }) {
    const mimeType = (inlineData as { mimeType?: string } | undefined)?.mimeType;
    if (mimeType === PDF_MIME) return "pdf";
    return mimeType?.startsWith("image/") ? "image" : undefined;
  },
  writeText: (text) => ({ text }),
  writePdf: ({ data }) => ({ inlineData: { mimeType: PDF_MIME, data } }),
};

/**
 * The content parts each API's payload carries: pi-ai's converters write the text and the images,
 * `pi-chat/native-pdf.ts` the PDFs. Appstrate's Mistral Conversations adapter has no PDF encoder,
 * so PDFs are not sent to it. An API missing here is sent no PDF, and none of its parts is
 * recognised as a file.
 */
export const WIRE_PARTS = {
  "openai-responses": RESPONSES_PARTS,
  "openai-codex-responses": RESPONSES_PARTS,
  "anthropic-messages": typedParts("text", "image", "document", ({ data }) => ({
    source: { type: "base64", media_type: PDF_MIME, data },
  })),
  "openai-completions": typedParts("text", "image_url", "file", (file) => ({
    file: namedDataUrl(file),
  })),
  "mistral-conversations": typedParts("text", "image_url"),
  "google-generative-ai": GEMINI_PARTS,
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

/**
 * A `functionResponse`, Gemini's tool result, as pi-ai writes it. Its text is a string, under
 * `error` when the tool failed; `parts` takes files only.
 */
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
