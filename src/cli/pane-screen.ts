// One pane's screen. The bytes a pty sends (text, colors, cursor moves, the alternate screen) are parsed by a headless terminal
// emulator into a grid of cells. `row` draws one row of that grid back as ANSI text, so the panes command can lay rows side by
// side. Scrollback is off: a pane shows what the program draws now, as the terminal in front of it would.

import xterm, { type IBufferCell } from "@xterm/headless";

// The package is CommonJS, so Node's ESM loader sees its class only through the default export.
const { Terminal } = xterm;

const RESET = "\x1b[0m";

/** The SGR code for one color layer: truecolor, a 256-palette index, or nothing for the default. */
function colorCode(cell: IBufferCell, layer: "fg" | "bg"): string {
  const base = layer === "fg" ? 38 : 48;
  const value = layer === "fg" ? cell.getFgColor() : cell.getBgColor();
  if (layer === "fg" ? cell.isFgRGB() : cell.isBgRGB()) return `${base};2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}`;
  if (layer === "fg" ? cell.isFgPalette() : cell.isBgPalette()) return `${base};5;${value}`;
  return "";
}

/** The full SGR sequence for a cell: it resets first, so each cell's attributes stand on their own. */
function attributes(cell: IBufferCell): string {
  const codes = ["0"];
  if (cell.isBold()) codes.push("1");
  if (cell.isDim()) codes.push("2");
  if (cell.isItalic()) codes.push("3");
  if (cell.isUnderline()) codes.push("4");
  if (cell.isInverse()) codes.push("7");
  if (cell.isInvisible()) codes.push("8");
  if (cell.isStrikethrough()) codes.push("9");
  codes.push(colorCode(cell, "fg"), colorCode(cell, "bg"));
  return `\x1b[${codes.filter(Boolean).join(";")}m`;
}

export class Screen {
  readonly #term: InstanceType<typeof Terminal>;

  constructor(cols: number, rows: number) {
    this.#term = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  }

  /** Applies the bytes the pty sent. Resolves once the emulator has taken them in. */
  write(data: Uint8Array): Promise<void> {
    return new Promise((done) => this.#term.write(data, done));
  }

  /** The emulator's replies to what the program asked (a device-attributes query, a cursor report). A terminal sends them back to the program. */
  onReply(listener: (reply: string) => void): void {
    this.#term.onData(listener);
  }

  resize(cols: number, rows: number): void {
    this.#term.resize(cols, rows);
  }

  /** Where the program's cursor is, relative to the top-left of the screen. */
  get cursor(): { x: number; y: number } {
    const buffer = this.#term.buffer.active;
    return { x: buffer.cursorX, y: buffer.cursorY };
  }

  /** Row `y` of the screen as ANSI text, exactly `width` columns wide. */
  row(y: number, width: number): string {
    const buffer = this.#term.buffer.active;
    const line = buffer.getLine(buffer.viewportY + y);
    const blank = buffer.getNullCell();
    let out = "";
    let current = "";
    for (let x = 0; x < width; x++) {
      const cell = line?.getCell(x, blank);
      // The second column of a wide character is part of the character before it, which has already been drawn.
      if (cell?.getWidth() === 0) continue;
      const sgr = cell ? attributes(cell) : RESET;
      if (sgr !== current) {
        out += sgr;
        current = sgr;
      }
      out += cell?.getChars() || " ";
    }
    return out + RESET;
  }

  dispose(): void {
    this.#term.dispose();
  }
}
