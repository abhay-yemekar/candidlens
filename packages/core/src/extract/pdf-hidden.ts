/**
 * Finds text in a PDF page that a reader can't see: drawn in an invisible
 * mode or fully transparent, on a layer that is off, outside what the page
 * shows, too small, or in the color of what is behind it.
 *
 * It walks the page's drawing operations in order, keeping the colors,
 * sizes and shapes drawn so far, and then finds each piece of text in the
 * extracted text of the page. Leaving out text a reader can see would cost
 * a candidate a fair score, so wherever the page leaves room for doubt (a
 * photo, a pattern or an odd shape behind the text) the text counts as
 * visible.
 */

import { getResolvedPDFJS } from "unpdf";
import {
  looksTheSame,
  MIN_VISIBLE_POINTS,
  parseHexColor,
  type Rgb,
  tidyHiddenText,
  WHITE,
} from "./hidden.js";
import type { HiddenText, HiddenTextReason } from "./types.js";

type Matrix = readonly [number, number, number, number, number, number];
type Box = readonly [minX: number, minY: number, maxX: number, maxY: number];

/** What of a pdf.js page this needs. */
export interface PdfPage {
  view: number[];
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
  commonObjs: { has(id: string): boolean; get(id: string): unknown };
}

/** Which of the document's layers show when it is opened. */
export interface PdfLayers {
  isVisible(group: unknown): boolean;
}

interface Glyph {
  unicode?: string;
  width?: number;
  isSpace?: boolean;
}

/** Something drawn on the page that text can sit on. */
interface Paint {
  box: Box;
  /** Its outline when it is not the whole box; null when it is. */
  outline: Outline | null;
  /** Null when the color can't be known: a photo, a gradient, a pattern. */
  color: Rgb | null;
  /** True when it surely hides whatever is under it. */
  covers: boolean;
}

/** A shape as closed loops of points; curves become short lines. */
interface Outline {
  loops: Array<Array<readonly [number, number]>>;
  evenOdd: boolean;
}

interface State {
  ctm: Matrix;
  fill: Rgb | null;
  stroke: Rgb | null;
  fillAlpha: number;
  strokeAlpha: number;
  /** Opacity of the groups around this. */
  groupAlpha: number;
  /** A soft mask or a blend mode changes how this ends up looking. */
  blended: boolean;
  clip: Box;
  /** False when the clip is not a plain rectangle, so `clip` is its bounds. */
  clipExact: boolean;
  mode: number;
  font: string;
  fontSize: number;
  charSpacing: number;
  wordSpacing: number;
  hScale: number;
  leading: number;
}

/** One character as drawn, and why it can't be seen (null: it can). */
interface DrawnChar {
  char: string;
  reason: HiddenTextReason | null;
}

/** Characters drawn together, and where they start. */
interface DrawnRun {
  chars: DrawnChar[];
  at: readonly [number, number];
  height: number;
}

const NEARLY_CLEAR = 0.05;
/** US Letter width in points: what the page is scaled to for the size rule. */
const USUAL_PAGE_WIDTH = 612;
/** Past this many shapes a page is artwork, and colors behind text a guess. */
const MAX_PAINTS = 5_000;
/** An outline with more points than this is artwork: only its box is kept. */
const MAX_OUTLINE_POINTS = 2_000;
const LINES_PER_CURVE = 8;

function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function boxOf(points: ReadonlyArray<readonly [number, number]>): Box {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function transformBox(m: Matrix, [x1, y1, x2, y2]: Box): Box {
  return boxOf([apply(m, x1, y1), apply(m, x2, y1), apply(m, x1, y2), apply(m, x2, y2)]);
}

function intersect(a: Box, b: Box): Box {
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
}

const isEmpty = (b: Box) => b[0] >= b[2] || b[1] >= b[3];
const area = (b: Box) => (isEmpty(b) ? 0 : (b[2] - b[0]) * (b[3] - b[1]));
const contains = (b: Box, x: number, y: number, margin = 0) =>
  x >= b[0] - margin && x <= b[2] + margin && y >= b[1] - margin && y <= b[3] + margin;

/** True when a matrix keeps a rectangle's sides level (turns of 90° only). */
const keepsLevel = (m: Matrix) =>
  (Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6) ||
  (Math.abs(m[0]) < 1e-6 && Math.abs(m[3]) < 1e-6);

const isMatrix = (value: unknown): value is ArrayLike<number> =>
  value != null && typeof value === "object" && (value as ArrayLike<number>).length === 6;

const toMatrix = (v: ArrayLike<number>): Matrix => [
  v[0] ?? 1,
  v[1] ?? 0,
  v[2] ?? 0,
  v[3] ?? 1,
  v[4] ?? 0,
  v[5] ?? 0,
];

const toBox = (v: ArrayLike<number>): Box => [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 0];

/**
 * A path as closed loops. pdf.js gives a path as numbers: 0 x y moves,
 * 1 x y draws a line, 2 and 3 draw curves with two or one control points,
 * 4 closes. Null when it has too many points or an unknown step.
 */
function outlineOf(path: ArrayLike<number>, m: Matrix, evenOdd: boolean): Outline | null {
  const loops: Outline["loops"] = [];
  let loop: Array<readonly [number, number]> = [];
  let points = 0;
  let from: readonly [number, number] = [0, 0];
  const at = (i: number) => [path[i] ?? 0, path[i + 1] ?? 0] as const;
  const add = (point: readonly [number, number]) => {
    loop.push(apply(m, point[0], point[1]));
    from = point;
    points += 1;
  };
  const curve = (controls: ReadonlyArray<readonly [number, number]>) => {
    const curvePoints = [from, ...controls];
    for (let step = 1; step <= LINES_PER_CURVE; step += 1) {
      let level = curvePoints;
      const t = step / LINES_PER_CURVE;
      while (level.length > 1) {
        level = level.slice(1).map((p, k) => {
          const q = level[k] ?? p;
          return [q[0] + (p[0] - q[0]) * t, q[1] + (p[1] - q[1]) * t] as const;
        });
      }
      if (level[0]) add(level[0]);
    }
  };
  let i = 0;
  while (i < path.length) {
    const op = path[i];
    if (op === 0) {
      if (loop.length > 0) loops.push(loop);
      loop = [];
      add(at(i + 1));
      i += 3;
    } else if (op === 1) {
      add(at(i + 1));
      i += 3;
    } else if (op === 2) {
      curve([at(i + 1), at(i + 3), at(i + 5)]);
      i += 7;
    } else if (op === 3) {
      curve([at(i + 1), at(i + 3)]);
      i += 5;
    } else if (op === 4) i += 1;
    else return null;
    if (points > MAX_OUTLINE_POINTS) return null;
  }
  if (loop.length > 0) loops.push(loop);
  return { loops, evenOdd };
}

/** True when a point is inside a shape, by the fill rule it is drawn with. */
function isInside({ loops, evenOdd }: Outline, x: number, y: number): boolean {
  let winding = 0;
  let crossings = 0;
  for (const loop of loops) {
    loop.forEach(([x2, y2], k) => {
      const [x1, y1] = loop[k === 0 ? loop.length - 1 : k - 1] ?? [x2, y2];
      if (y1 <= y === y2 <= y) return;
      if (x1 + ((y - y1) / (y2 - y1)) * (x2 - x1) <= x) return;
      crossings += 1;
      winding += y2 > y1 ? 1 : -1;
    });
  }
  return evenOdd ? crossings % 2 === 1 : winding !== 0;
}

/** True when an outline is just its box: one loop along the box's sides. */
function isBox(outline: Outline, box: Box): boolean {
  const [loop] = outline.loops;
  if (outline.loops.length !== 1 || !loop) return false;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  return (
    (loop.length === 4 || loop.length === 5) &&
    loop.every(
      ([x, y]) => (near(x, box[0]) || near(x, box[2])) && (near(y, box[1]) || near(y, box[3])),
    )
  );
}

/** Walks one page's operations. */
class PageWalk {
  readonly chars: DrawnChar[] = [];
  private readonly runs: DrawnRun[] = [];
  /** Characters in an invisible mode: hidden, or a scan's text layer. */
  private readonly undrawn: DrawnChar[] = [];
  private readonly paints: Paint[] = [];
  private readonly saved: State[] = [];
  private readonly groups: State[] = [];
  private state: State;
  private line: Matrix = [1, 0, 0, 1, 0, 0];
  private text: Matrix = [1, 0, 0, 1, 0, 0];
  private pendingClip = false;
  private annotations = 0;
  /** Open marked parts of the page; false for one on a layer that is off. */
  private readonly marked: boolean[] = [];
  private imageArea = 0;
  private readonly page: Box;

  constructor(
    private readonly source: PdfPage,
    private readonly ops: Record<string, number>,
    private readonly layers: PdfLayers | null,
  ) {
    this.page = toBox(source.view);
    this.state = {
      ctm: [1, 0, 0, 1, 0, 0],
      fill: [0, 0, 0],
      stroke: [0, 0, 0],
      fillAlpha: 1,
      strokeAlpha: 1,
      groupAlpha: 1,
      blended: false,
      clip: this.page,
      clipExact: true,
      mode: 0,
      font: "",
      fontSize: 0,
      charSpacing: 0,
      wordSpacing: 0,
      hScale: 1,
      leading: 0,
    };
  }

  run(list: { fnArray: number[]; argsArray: unknown[] }): void {
    const names = new Map(Object.entries(this.ops).map(([name, id]) => [id, name]));
    list.fnArray.forEach((fn, i) => {
      const args = list.argsArray[i];
      this.step(names.get(fn) ?? "", Array.isArray(args) ? args : []);
    });
    // A scanned page with a text layer: the reader sees the same words in
    // the picture, so the layer over it is not hidden text.
    const scanned =
      this.imageArea >= area(this.page) / 2 && this.undrawn.length * 2 >= this.chars.length;
    if (scanned) for (const c of this.undrawn) c.reason = null;
    this.clearEffects();
  }

  /**
   * Shadows and outlines draw a word twice, once so that it can't be seen.
   * A word that also shows in the same place is not hidden.
   */
  private clearEffects(): void {
    const key = (run: DrawnRun) => run.chars.map((c) => c.char).join("");
    const shown = new Map<string, DrawnRun[]>();
    for (const run of this.runs) {
      if (run.chars[0]?.reason) continue;
      shown.set(key(run), [...(shown.get(key(run)) ?? []), run]);
    }
    for (const run of this.runs) {
      if (!run.chars[0]?.reason) continue;
      const twin = shown
        .get(key(run))
        ?.some(
          (other) =>
            Math.hypot(other.at[0] - run.at[0], other.at[1] - run.at[1]) <=
            Math.max(run.height, other.height) / 2,
        );
      if (twin) for (const c of run.chars) c.reason = null;
    }
  }

  private step(op: string, args: unknown[]): void {
    const s = this.state;
    const n = (i: number) => (typeof args[i] === "number" ? args[i] : 0);
    if (op === "beginAnnotation") this.annotations += 1;
    else if (op === "endAnnotation") this.annotations -= 1;
    // Notes and form fields are not part of the extracted text.
    if (this.annotations > 0) return;

    switch (op) {
      case "beginMarkedContent":
        this.marked.push(true);
        break;
      case "beginMarkedContentProps":
        this.marked.push(args[0] !== "OC" || (this.layers?.isVisible(args[1]) ?? true));
        break;
      case "endMarkedContent":
        this.marked.pop();
        break;
      case "save":
        this.saved.push({ ...s });
        break;
      case "restore":
      case "paintFormXObjectEnd":
        this.state = this.saved.pop() ?? s;
        break;
      case "transform":
        s.ctm = multiply(s.ctm, toMatrix(args as number[]));
        break;
      case "paintFormXObjectBegin":
        this.saved.push({ ...s });
        if (isMatrix(args[0])) s.ctm = multiply(s.ctm, toMatrix(args[0]));
        if (args[1]) this.clipTo(toBox(args[1] as ArrayLike<number>), true);
        break;
      case "beginGroup":
        this.groups.push({ ...s });
        s.groupAlpha *= s.fillAlpha;
        s.fillAlpha = 1;
        s.strokeAlpha = 1;
        break;
      case "endGroup":
        this.state = this.groups.pop() ?? s;
        break;
      case "setGState":
        this.graphicsState(args[0]);
        break;
      case "setFillRGBColor":
        s.fill = typeof args[0] === "string" ? parseHexColor(args[0]) : null;
        break;
      case "setStrokeRGBColor":
        s.stroke = typeof args[0] === "string" ? parseHexColor(args[0]) : null;
        break;
      case "setFillColorN":
      case "setFillTransparent":
        s.fill = null;
        break;
      case "setStrokeColorN":
      case "setStrokeTransparent":
        s.stroke = null;
        break;
      case "clip":
      case "eoClip":
        this.pendingClip = true;
        break;
      case "constructPath":
        this.path(args);
        break;
      case "shadingFill":
        this.paint(s.clip, null, null);
        break;
      case "paintImageXObject":
      case "paintInlineImageXObject":
      case "paintImageXObjectRepeat":
      case "paintInlineImageXObjectGroup":
      case "paintImageMaskXObject":
      case "paintImageMaskXObjectGroup":
      case "paintImageMaskXObjectRepeat":
      case "paintSolidColorImageMask":
        this.image(op);
        break;
      case "beginText":
        this.line = [1, 0, 0, 1, 0, 0];
        this.text = this.line;
        break;
      case "setCharSpacing":
        s.charSpacing = n(0);
        break;
      case "setWordSpacing":
        s.wordSpacing = n(0);
        break;
      case "setHScale":
        s.hScale = n(0) / 100;
        break;
      case "setLeading":
        s.leading = -n(0);
        break;
      case "setFont":
        s.font = String(args[0] ?? "");
        s.fontSize = n(1);
        break;
      case "setTextRenderingMode":
        s.mode = n(0);
        break;
      case "setTextMatrix":
        if (isMatrix(args[0])) this.line = toMatrix(args[0]);
        else if (isMatrix(args)) this.line = toMatrix(args as number[]);
        this.text = this.line;
        break;
      case "moveText":
        this.moveLine(n(0), n(1));
        break;
      case "setLeadingMoveText":
        s.leading = n(1);
        this.moveLine(n(0), n(1));
        break;
      case "nextLine":
        this.moveLine(0, s.leading);
        break;
      case "showText":
      case "showSpacedText":
        this.show(args[0]);
        break;
      case "nextLineShowText":
        this.moveLine(0, s.leading);
        this.show(args[0]);
        break;
      case "nextLineSetSpacingShowText":
        s.wordSpacing = n(0);
        s.charSpacing = n(1);
        this.moveLine(0, s.leading);
        this.show(args[2]);
        break;
    }
  }

  private moveLine(x: number, y: number): void {
    this.line = multiply(this.line, [1, 0, 0, 1, x, y]);
    this.text = this.line;
  }

  private graphicsState(entries: unknown): void {
    if (!Array.isArray(entries)) return;
    for (const entry of entries as Array<[string, unknown]>) {
      const [key, value] = entry;
      if (key === "ca" && typeof value === "number") this.state.fillAlpha = value;
      else if (key === "CA" && typeof value === "number") this.state.strokeAlpha = value;
      else if (key === "SMask") this.state.blended = Boolean(value);
      else if (key === "BM" && value !== "source-over" && value !== "Normal")
        this.state.blended = true;
      else if (key === "Font" && Array.isArray(value)) {
        this.state.font = String(value[0] ?? "");
        this.state.fontSize = typeof value[1] === "number" ? value[1] : 0;
      }
    }
  }

  /** Narrow the visible area to a box given in the current coordinates. */
  private clipTo(box: Box, rectangle: boolean): void {
    const s = this.state;
    s.clip = intersect(s.clip, transformBox(s.ctm, box));
    if (!rectangle || !keepsLevel(s.ctm)) s.clipExact = false;
  }

  /** Text can sit on this from now on. `solid`: its outline is known. */
  private paint(box: Box, color: Rgb | null, outline: Outline | null, solid = false): void {
    if (this.marked.includes(false)) return;
    const s = this.state;
    const alpha = s.fillAlpha * s.groupAlpha;
    const visible = intersect(box, s.clip);
    if (isEmpty(visible) || alpha < NEARLY_CLEAR) return;
    this.paints.push({
      box: visible,
      outline: solid ? outline : null,
      color: s.blended || alpha < 1 ? null : color,
      covers: solid && s.clipExact && !s.blended && alpha === 1,
    });
  }

  private path(args: unknown[]): void {
    const s = this.state;
    const [paintOp, data, minMax] = args as [number, unknown, ArrayLike<number> | null];
    const path = (Array.isArray(data) ? data[0] : data) as ArrayLike<number> | null | undefined;
    if (minMax && path && typeof path === "object" && "length" in path) {
      const bounds = toBox(minMax);
      const { fill, eoFill, fillStroke, eoFillStroke, closeFillStroke, closeEOFillStroke } =
        this.ops;
      const evenOdd = [eoFill, eoFillStroke, closeEOFillStroke].includes(paintOp);
      const fills = evenOdd || [fill, fillStroke, closeFillStroke].includes(paintOp);
      if (fills || this.pendingClip) {
        const box = transformBox(s.ctm, bounds);
        const outline = outlineOf(path, s.ctm, evenOdd);
        const plain = outline !== null && isBox(outline, box);
        if (fills) this.paint(box, s.fill, plain ? null : outline, outline !== null);
        if (this.pendingClip) this.clipTo(bounds, plain);
      }
    } else if (this.pendingClip) {
      s.clipExact = false;
    }
    this.pendingClip = false;
  }

  /** Images fill the unit square of the current coordinates. */
  private image(op: string): void {
    const s = this.state;
    // Groups and repeats place their images themselves: anywhere in the clip.
    const placed = !/Group|Repeat/.test(op);
    const box = placed ? transformBox(s.ctm, [0, 0, 1, 1]) : s.clip;
    this.imageArea += area(intersect(box, s.clip));
    this.paint(box, null, null);
  }

  private show(glyphs: unknown): void {
    if (!Array.isArray(glyphs)) return;
    const s = this.state;
    const start = this.text;
    const chars: string[] = [];
    let advance = 0;
    for (const glyph of glyphs as Array<Glyph | number | null>) {
      if (glyph === null) continue;
      if (typeof glyph === "number") {
        advance -= (glyph / 1000) * s.fontSize * s.hScale;
        continue;
      }
      chars.push(glyph.unicode ?? "");
      const spacing = s.charSpacing + (glyph.isSpace ? s.wordSpacing : 0);
      advance += (((glyph.width ?? 0) / 1000) * s.fontSize + spacing) * s.hScale;
    }
    this.text = multiply(this.text, [1, 0, 0, 1, advance, 0]);
    if (chars.length === 0) return;

    const m = multiply(s.ctm, start);
    const undrawn = this.isUndrawn();
    const off = undrawn || this.marked.includes(false);
    const reason = off ? "not_shown" : this.reasonFor(m, advance);
    const drawn = chars.map((char) => ({ char, reason }));
    this.runs.push({
      chars: drawn,
      at: [m[4], m[5]],
      height: Math.abs(s.fontSize) * Math.hypot(m[2], m[3]),
    });
    for (const c of drawn) this.chars.push(c);
    if (undrawn) for (const c of drawn) this.undrawn.push(c);
  }

  /** An invisible drawing mode, or fully transparent ink. */
  private isUndrawn(): boolean {
    const s = this.state;
    const mode = s.mode & 3;
    if (mode === 3) return true;
    const fill = mode === 1 ? 0 : s.fillAlpha;
    const stroke = mode === 0 ? 0 : s.strokeAlpha;
    return Math.max(fill, stroke) * s.groupAlpha < NEARLY_CLEAR;
  }

  private reasonFor(m: Matrix, advance: number): HiddenTextReason | null {
    const s = this.state;
    const size = Math.abs(s.fontSize);
    const height = size * Math.hypot(m[2], m[3]);
    // Along the line at a third of the letters' height: start, middle, end.
    const points = [0.02, 0.5, 0.98].map((part) => apply(m, advance * part, s.fontSize * 0.3));

    if (points.every(([x, y]) => !contains(s.clip, x, y, height))) return "not_shown";

    // Pages drawn at an unusual scale: judge the size on a normal page too.
    const scaled = (height * USUAL_PAGE_WIDTH) / Math.max(1, this.page[2] - this.page[0]);
    if (height < MIN_VISIBLE_POINTS && scaled < MIN_VISIBLE_POINTS && !this.isType3(s.font)) {
      return "tiny";
    }

    if (s.blended || this.paints.length > MAX_PAINTS) return null;
    const mode = s.mode & 3;
    const inks = mode === 0 ? [s.fill] : mode === 1 ? [s.stroke] : [s.fill, s.stroke];
    const lost = points.every(([x, y]) =>
      this.behind(x, y).every((back) =>
        inks.every((ink) => ink !== null && back !== null && looksTheSame(ink, back)),
      ),
    );
    return lost ? "color" : null;
  }

  /** Every color that may be behind a point, the paper included. */
  private behind(x: number, y: number): Array<Rgb | null> {
    const colors: Array<Rgb | null> = [];
    for (let i = this.paints.length - 1; i >= 0; i -= 1) {
      const paint = this.paints[i];
      if (!paint || !contains(paint.box, x, y)) continue;
      if (paint.outline && !isInside(paint.outline, x, y)) continue;
      colors.push(paint.color);
      if (paint.color === null || paint.covers) return colors;
    }
    colors.push(WHITE);
    return colors;
  }

  /** Type 3 fonts carry their own scale, so their size says nothing. */
  private isType3(font: string): boolean {
    if (!this.source.commonObjs.has(font)) return false;
    return Boolean((this.source.commonObjs.get(font) as { isType3Font?: boolean })?.isType3Font);
  }
}

/** How far to look for where drawn and extracted text agree again. */
const RESYNC_WINDOW = 60;
/** Texts that disagree this often can't be matched (custom fonts). */
const MAX_RESYNCS = 400;

/** The text's visible characters in one spelling, with their positions. */
function comparable(text: string): Array<{ char: string; at: number }> {
  const out: Array<{ char: string; at: number }> = [];
  let at = 0;
  for (const symbol of text) {
    for (const char of symbol.normalize("NFKC")) if (/\S/.test(char)) out.push({ char, at });
    at += symbol.length;
  }
  return out;
}

/**
 * Find drawn characters in the extracted text. Both come from the same
 * page in the same order; they differ in spaces, ligatures and the order
 * of right-to-left lines. Null when they can't be matched.
 */
export function placeInText(
  drawn: readonly DrawnChar[],
  text: string,
): Array<HiddenTextReason | null> | null {
  const a = drawn.flatMap((d) =>
    comparable(d.char).map(({ char }) => ({ char, reason: d.reason })),
  );
  const b = comparable(text);
  const reasons = new Array<HiddenTextReason | null>(text.length).fill(null);
  const agree = (i: number, j: number) =>
    a[i]?.char === b[j]?.char &&
    (i + 1 >= a.length || j + 1 >= b.length || a[i + 1]?.char === b[j + 1]?.char);

  let i = 0;
  let j = 0;
  let resyncs = 0;
  while (i < a.length && j < b.length) {
    const from = a[i];
    const to = b[j];
    if (from && to && from.char === to.char) {
      if (from.reason) reasons[to.at] = from.reason;
      i += 1;
      j += 1;
      continue;
    }
    resyncs += 1;
    if (resyncs > MAX_RESYNCS) return null;
    let step: [number, number] = [1, 1];
    search: for (let total = 1; total <= RESYNC_WINDOW; total += 1) {
      for (let skipA = 0; skipA <= total; skipA += 1) {
        const skipB = total - skipA;
        if (i + skipA < a.length && j + skipB < b.length && agree(i + skipA, j + skipB)) {
          step = [skipA, skipB];
          break search;
        }
      }
    }
    i += step[0];
    j += step[1];
  }
  return reasons;
}

/**
 * The parts of `text`, the page's extracted text, that a reader can't see.
 * Null when that can't be told for this page.
 */
export async function findHiddenPdfText(
  page: PdfPage,
  text: string,
  layers: PdfLayers | null = null,
): Promise<HiddenText[] | null> {
  const { OPS } = await getResolvedPDFJS();
  const walk = new PageWalk(page, OPS as unknown as Record<string, number>, layers);
  walk.run(await page.getOperatorList());
  if (!walk.chars.some((c) => c.reason)) return [];

  const reasons = placeInText(walk.chars, text);
  if (!reasons) return null;
  const spans: HiddenText[] = [];
  reasons.forEach((reason, at) => {
    if (!reason) return;
    const last = spans.at(-1);
    if (last && last.end === at && last.reason === reason) last.end = at + 1;
    else spans.push({ start: at, end: at + 1, reason });
  });
  return tidyHiddenText(text, spans);
}
