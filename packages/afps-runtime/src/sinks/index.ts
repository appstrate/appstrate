// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

export {
  HttpSink,
  SINK_EVENT_BACKOFF,
  SINK_EVENT_MAX_ATTEMPTS,
  appendUrlPath,
  runServiceUrl,
  sameOriginRunUrl,
  sinkSiblingUrl,
  type HttpSinkOptions,
} from "./http-sink.ts";
export { CompositeSink } from "./composite-sink.ts";
