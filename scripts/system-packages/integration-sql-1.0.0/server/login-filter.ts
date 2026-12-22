// SPDX-License-Identifier: Apache-2.0

/**
 * The login to a PostgreSQL server without TLS, which only a connection through SSH may choose.
 *
 * Bun.SQL answers a server that asks for the password in clear, and past the SSH server that is
 * the database's network. So what the server sends goes through a filter until the login ends,
 * and such a server is refused. For MySQL and MariaDB, Bun 1.4.2 never sends it in clear.
 */

import { Transform, type TransformCallback } from "node:stream";

/** A login's messages are far smaller; a longer one is not a login. */
const MESSAGE_MAX_BYTES = 64 * 1024;
const CLEAR_TEXT =
  "the database server asked for the password in clear, which only TLS would protect (fill in the certificate name to ask for it)";

/** What the server sends, on its way to the client, read message by message until the login ends. */
abstract class LoginFilter extends Transform {
  #held: Buffer = Buffer.alloc(0);
  #state: "login" | "open" | "refused" = "login";

  constructor(readonly refuse: (why: string) => void) {
    super();
  }

  protected abstract readonly headerBytes: number;
  /** The whole message's length, by its header. */
  protected abstract lengthOf(header: Buffer): number;
  /** Reads one whole message: passes it on with `push`, or not. */
  protected abstract message(whole: Buffer): void;

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    let rest = this.#held.length > 0 ? Buffer.concat([this.#held, chunk]) : chunk;
    while (this.#is("login") && rest.length >= this.headerBytes) {
      const length = this.lengthOf(rest);
      if (length < this.headerBytes || length > MESSAGE_MAX_BYTES) {
        this.stop("the database server did not answer as its engine does");
        break;
      }
      if (rest.length < length) break;
      this.message(rest.subarray(0, length));
      rest = rest.subarray(length);
    }
    this.#held = this.#is("login") ? rest : Buffer.alloc(0);
    if (this.#is("open") && rest.length > 0) this.push(rest);
    done();
  }

  #is(state: "login" | "open" | "refused"): boolean {
    return this.#state === state;
  }

  /** The login ended, accepted or not: what follows passes untouched. */
  protected open(): void {
    this.#state = "open";
  }

  protected stop(why: string): void {
    this.#state = "refused";
    this.refuse(why);
  }
}

/** PostgreSQL: a type byte, then a length that counts itself. */
export class PgLogin extends LoginFilter {
  protected readonly headerBytes = 5;

  protected lengthOf(header: Buffer): number {
    return 1 + header.readUInt32BE(1);
  }

  protected message(whole: Buffer): void {
    const type = String.fromCharCode(whole[0]!);
    // An Authentication message: 0 accepts the login, 3 asks for the password in clear.
    const code = type === "R" && whole.length >= 9 ? whole.readUInt32BE(5) : null;
    if (code === 3) return this.stop(CLEAR_TEXT);
    if (code === 0 || type === "E") this.open();
    this.push(whole);
  }
}
