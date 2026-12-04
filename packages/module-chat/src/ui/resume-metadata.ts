// SPDX-License-Identifier: Apache-2.0

/** A send lifts assistant-ui's `metadata.custom.appstrate` to the AI SDK message's `metadata.appstrate`. */
export function withAppstrateMetadata<M>(message: M): M {
  const metadata = (message as { metadata?: { custom?: { appstrate?: unknown } } } | undefined)
    ?.metadata;
  const appstrate = metadata?.custom?.appstrate;
  if (appstrate === undefined) return message;
  return { ...(message as object), metadata: { appstrate } } as M;
}
