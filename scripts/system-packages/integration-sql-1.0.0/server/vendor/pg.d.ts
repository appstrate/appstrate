// SPDX-License-Identifier: Apache-2.0

/** What `postgresql.ts` uses of node-postgres, whose bundle carries no types. */

import type { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import type { ConnectionOptions } from "node:tls";

interface TypeParsers {
  getTypeParser(oid: number, format?: "text" | "binary"): (value: string) => unknown;
}

interface ClientConfig {
  /** Called for the transport; `connect()` is then called on what it returns. */
  stream: () => Duplex;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: ConnectionOptions;
  types: TypeParsers;
}

interface QueryConfig {
  text: string;
  rowMode: "array";
  queryMode: "extended";
}

export interface QueryResult<Row> {
  fields: { name: string }[];
  rows: Row[];
}

export class Client extends EventEmitter {
  constructor(config: ClientConfig);
  /** `stream` is the transport in use: the TLS one once connected. */
  readonly connection: EventEmitter & { stream: Duplex };
  connect(): Promise<void>;
  query<Row = unknown>(query: string | QueryConfig): Promise<QueryResult<Row>>;
  end(): Promise<void>;
}

export const types: TypeParsers;
