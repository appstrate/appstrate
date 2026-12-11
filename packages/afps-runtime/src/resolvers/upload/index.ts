// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The file arguments of `api_call` and `api_upload`, run by the side that
 * holds the workspace: one implementation, whatever holds the workspace (a
 * directory of this machine through {@link localFileReader}, or a remote one
 * through a reader over its byte port), and the `api_upload` tool's
 * definition every server that offers it announces.
 */

export { apiUploadToolDescriptor, type ApiUploadToolDescriptor } from "./descriptor.ts";
export {
  createApiUploadEngine,
  type ApiUploadCall,
  type ApiUploadEngine,
  type ApiUploadRequest,
  type ApiUploadResult,
} from "./engine.ts";
export {
  ApiCallBodyResolveError,
  resolveApiCallBody,
  resolveApiCallFileArgs,
  type ApiCallFileArgs,
} from "./file-args.ts";
export { localFileReader, readAllBounded, type UploadFileReader } from "./files.ts";
export {
  UPLOAD_PROTOCOLS,
  type AdapterApiCallRequest,
  type AdapterApiCallResponse,
  type UploadProtocol,
} from "./adapters/index.ts";
