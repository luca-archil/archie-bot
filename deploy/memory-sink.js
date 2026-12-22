// Where the operator's tools write a readable copy of the database: this process's memory, never a file on its machine.
import { Writable } from 'node:stream';

/** Keeps what is written to it, up to limit bytes; more than that is an error, which also stops the tool writing it. */
export class MemorySink extends Writable {
  #chunks = [];
  #size = 0;
  #limit;
  /** True once a write went over the limit. */
  overflowed = false;

  /** @param {number} limit */
  constructor(limit) {
    super();
    this.#limit = limit;
  }

  _write(chunk, _encoding, done) {
    this.#size += chunk.length;
    if (this.#size > this.#limit) {
      this.overflowed = true;
      this.#chunks = [];
      done(new RangeError(`More than ${this.#limit} bytes`));
      return;
    }
    this.#chunks.push(chunk);
    done();
  }

  /** Everything written. Only a finished sink has it all, so an unfinished one refuses. */
  bytes() {
    if (!this.writableFinished) throw new Error('The output is not complete');
    return Buffer.concat(this.#chunks);
  }
}
