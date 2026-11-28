/**
 * A reader for the part of TOML that `molabel.toml` uses: comments, `[table]` and
 * `[table.sub]` headers, `key = value` with bare or quoted keys, single-line basic and
 * literal strings, integers, floats, booleans, and arrays that may span lines. Anything
 * else is refused with the line it is on, rather than read wrongly.
 */

export type TomlValue = string | number | boolean | readonly TomlValue[] | TomlTable;
export interface TomlTable {
  readonly [key: string]: TomlValue;
}

export interface TomlDocument {
  readonly root: TomlTable;
  /** The line each key or table was defined on, by its path joined with ".". */
  readonly lines: ReadonlyMap<string, number>;
}

/** A problem in a file, named by the file and the line it is on, when it is on one. */
export class LineError extends Error {
  readonly file: string;
  readonly line: number | null;

  constructor(file: string, line: number | null, detail: string) {
    super(line === null ? `${file}: ${detail}` : `${file}:${line}: ${detail}`);
    this.file = file;
    this.line = line;
  }
}

type MutableTable = { [key: string]: TomlValue };

const BARE_KEY = /^[A-Za-z0-9_-]+$/;
const INTEGER = /^[+-]?(0|[1-9][0-9]*)$/;
const FLOAT = /^[+-]?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;
const ESCAPES: Record<string, string> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

class Reader {
  readonly text: string;
  readonly file: string;
  #at = 0;
  #line = 1;

  constructor(text: string, file: string) {
    this.text = text;
    this.file = file;
  }

  get line(): number {
    return this.#line;
  }

  fail(detail: string): never {
    throw new LineError(this.file, this.#line, detail);
  }

  peek(): string | undefined {
    return this.text[this.#at];
  }

  done(): boolean {
    return this.#at >= this.text.length;
  }

  next(): string {
    const char = this.text[this.#at];
    if (char === undefined) {
      this.fail("unexpected end of file");
    }
    this.#at += 1;
    if (char === "\n") {
      this.#line += 1;
    }
    return char;
  }

  skipSpaces(): void {
    while (this.peek() === " " || this.peek() === "\t") {
      this.next();
    }
  }

  /** Spaces, a comment, and the end of the line. Fails on anything else. */
  endLine(): void {
    this.skipSpaces();
    if (this.peek() === "#") {
      this.skipComment();
    }
    if (this.peek() === "\r") {
      this.next();
    }
    if (this.done()) {
      return;
    }
    if (this.peek() !== "\n") {
      this.fail(`unexpected ${JSON.stringify(this.peek())} after the value`);
    }
    this.next();
  }

  skipComment(): void {
    while (!this.done() && this.peek() !== "\n") {
      this.next();
    }
  }

  /** Spaces, newlines and comments, as allowed between array items. */
  skipBlank(): void {
    for (;;) {
      const char = this.peek();
      if (char === " " || char === "\t" || char === "\r" || char === "\n") {
        this.next();
      } else if (char === "#") {
        this.skipComment();
      } else {
        return;
      }
    }
  }

  key(): string {
    const char = this.peek();
    if (char === '"' || char === "'") {
      return this.string();
    }
    let key = "";
    while (this.peek() !== undefined && /[A-Za-z0-9_-]/.test(this.peek() as string)) {
      key += this.next();
    }
    if (!BARE_KEY.test(key)) {
      this.fail(char === undefined ? "expected a key" : `unexpected ${JSON.stringify(char)}`);
    }
    return key;
  }

  /** One or more keys joined by dots, as in a table header. */
  dottedKey(): string[] {
    const keys = [this.key()];
    this.skipSpaces();
    while (this.peek() === ".") {
      this.next();
      this.skipSpaces();
      keys.push(this.key());
      this.skipSpaces();
    }
    return keys;
  }

  string(): string {
    const quote = this.next();
    if (this.peek() === quote && this.text[this.#at + 1] === quote) {
      this.fail("multi-line strings are not supported");
    }
    let value = "";
    for (;;) {
      const char = this.peek();
      if (char === undefined || char === "\n" || char === "\r") {
        this.fail("unterminated string");
      }
      this.next();
      if (char === quote) {
        return value;
      }
      if (char === "\\" && quote === '"') {
        value += this.escape();
      } else {
        value += char;
      }
    }
  }

  escape(): string {
    const char = this.next();
    const simple = ESCAPES[char];
    if (simple !== undefined) {
      return simple;
    }
    if (char === "u" || char === "U") {
      const length = char === "u" ? 4 : 8;
      let hex = "";
      for (let index = 0; index < length; index += 1) {
        hex += this.next();
      }
      if (!/^[0-9A-Fa-f]+$/.test(hex)) {
        this.fail(`bad unicode escape \\${char}${hex}`);
      }
      return String.fromCodePoint(Number.parseInt(hex, 16));
    }
    return this.fail(`bad escape \\${char}`);
  }

  value(): TomlValue {
    const char = this.peek();
    if (char === '"' || char === "'") {
      return this.string();
    }
    if (char === "[") {
      return this.array();
    }
    if (char === "{") {
      this.fail("inline tables are not supported; use a [table] header");
    }
    let word = "";
    while (this.peek() !== undefined && /[A-Za-z0-9_.+-]/.test(this.peek() as string)) {
      word += this.next();
    }
    if (word === "true") {
      return true;
    }
    if (word === "false") {
      return false;
    }
    if (INTEGER.test(word)) {
      const value = Number(word);
      if (!Number.isSafeInteger(value)) {
        this.fail(`integer ${word} is outside the safe integer range`);
      }
      return value;
    }
    if (FLOAT.test(word)) {
      const value = Number(word);
      if (!Number.isFinite(value)) {
        this.fail(`${word} is not a finite number`);
      }
      return value;
    }
    return this.fail(word === "" ? "expected a value" : `unsupported value ${word}`);
  }

  array(): TomlValue[] {
    this.next();
    const items: TomlValue[] = [];
    for (;;) {
      this.skipBlank();
      if (this.peek() === "]") {
        this.next();
        return items;
      }
      items.push(this.value());
      this.skipBlank();
      if (this.peek() === ",") {
        this.next();
      } else if (this.peek() !== "]") {
        this.fail("expected , or ] in the array");
      }
    }
  }
}

function isTable(value: TomlValue | undefined): value is MutableTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Own properties only, so a name such as `__proto__`, `constructor` or `toString` is an
 * ordinary name and never reaches or changes what every object inherits.
 */
function own(table: MutableTable, key: string): TomlValue | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function define(table: MutableTable, key: string, value: TomlValue): void {
  Object.defineProperty(table, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function parseToml(text: string, file: string): TomlDocument {
  const reader = new Reader(text, file);
  const root: MutableTable = {};
  const lines = new Map<string, number>();
  let current = root;
  let prefix = "";
  while (!reader.done()) {
    reader.skipSpaces();
    const char = reader.peek();
    if (char === "\n" || char === "\r" || char === "#" || char === undefined) {
      reader.endLine();
      continue;
    }
    if (char === "[") {
      reader.next();
      if (reader.peek() === "[") {
        reader.fail("arrays of tables are not supported");
      }
      reader.skipSpaces();
      const keys = reader.dottedKey();
      if (reader.peek() !== "]") {
        reader.fail("expected ] to close the table header");
      }
      reader.next();
      const path = keys.join(".");
      if (lines.has(path)) {
        reader.fail(`${path} is defined twice`);
      }
      let table = root;
      for (const [index, key] of keys.entries()) {
        const existing = own(table, key);
        if (existing === undefined) {
          const created: MutableTable = {};
          define(table, key, created);
          table = created;
          lines.set(keys.slice(0, index + 1).join("."), reader.line);
        } else if (isTable(existing)) {
          table = existing;
        } else {
          reader.fail(`${keys.slice(0, index + 1).join(".")} is already a value`);
        }
      }
      current = table;
      prefix = `${path}.`;
      reader.endLine();
      continue;
    }
    const line = reader.line;
    const key = reader.key();
    reader.skipSpaces();
    if (reader.peek() === ".") {
      reader.fail("dotted keys are not supported; use a [table] header");
    }
    if (reader.peek() !== "=") {
      reader.fail(`expected = after ${key}`);
    }
    reader.next();
    reader.skipSpaces();
    if (Object.hasOwn(current, key)) {
      reader.fail(`${prefix}${key} is defined twice`);
    }
    define(current, key, reader.value());
    lines.set(`${prefix}${key}`, line);
    reader.endLine();
  }
  return { root, lines };
}
