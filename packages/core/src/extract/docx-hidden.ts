/**
 * Finds text in a Word file that a reader can't see: marked as hidden, too
 * small, or in the color of what is behind it.
 *
 * Word keeps that formatting in the file's XML, and the conversion to text
 * loses it. So the hidden runs get a marker around their text before the
 * conversion, and unmark() turns the markers into positions afterwards.
 *
 * Colors count only when the background is certain. A shape or picture
 * behind the page's text, or a table style with its own shading, makes
 * white text a normal part of the design.
 */

import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { looksTheSame, MIN_VISIBLE_POINTS, parseHexColor, type Rgb, WHITE } from "./hidden.js";
import type { HiddenText, HiddenTextReason } from "./types.js";

/**
 * Marker characters: Unicode sets these aside for use inside a program, so
 * no document has a use for them. The third one names the reason.
 */
const OPEN = "\uFDD0";
const CLOSE = "\uFDD1";
const REASONS: ReadonlyArray<[HiddenTextReason, string]> = [
  ["color", "\uFDD2"],
  ["tiny", "\uFDD3"],
  ["not_shown", "\uFDD4"],
];
const ANY_MARKER = /[\uFDD0-\uFDD4]/g;
const MARKER_ENTITY = /&#(?:x0*fdd[0-4]|0*6497[6-9]|0*64980);/gi;

/** More XML than any resume has: such a file is not checked. */
const MAX_XML_BYTES = 40 * 1024 * 1024;

const WORD_HIGHLIGHTS: Record<string, string> = {
  black: "000000",
  blue: "0000ff",
  cyan: "00ffff",
  green: "00ff00",
  magenta: "ff00ff",
  red: "ff0000",
  yellow: "ffff00",
  white: "ffffff",
  darkblue: "00008b",
  darkcyan: "008b8b",
  darkgreen: "006400",
  darkmagenta: "800080",
  darkred: "8b0000",
  darkyellow: "808000",
  darkgray: "a9a9a9",
  lightgray: "d3d3d3",
};

/** A background: a color, "unknown", or undefined where none is set. */
type Background = Rgb | "unknown" | undefined;

/** Text formatting; undefined where nothing sets it. */
interface TextLook {
  hidden?: boolean;
  points?: number;
  /** Null for Word's automatic color, which always contrasts. */
  color?: Rgb | null;
  background?: Background;
}

interface Style {
  basedOn: string | null;
  look: TextLook;
  /** Background of the whole paragraph, or for a table style of any part. */
  block: Background;
}

interface Tag {
  /** Name without its prefix: files may use any prefix for Word's names. */
  name: string;
  open: boolean;
  close: boolean;
  attributes: Map<string, string>;
  start: number;
  end: number;
}

/** The tags of an XML text in order. Linear: every character is read once. */
function* tagsOf(xml: string): Generator<Tag> {
  let i = 0;
  while (true) {
    const start = xml.indexOf("<", i);
    if (start === -1) return;
    const skip = (
      [
        ["<!--", "-->"],
        ["<![CDATA[", "]]>"],
        ["<?", "?>"],
        ["<!", ">"],
      ] as const
    ).find(([open]) => xml.startsWith(open, start));
    if (skip) {
      const end = xml.indexOf(skip[1], start + skip[0].length);
      if (end === -1) return;
      i = end + skip[1].length;
      continue;
    }

    let at = start + 1;
    const closing = xml[at] === "/";
    if (closing) at += 1;
    const nameStart = at;
    while (at < xml.length && !/[\s/>]/.test(xml[at] ?? "")) at += 1;
    const name = xml.slice(nameStart, at);
    const attributes = new Map<string, string>();
    let selfClosing = false;
    while (at < xml.length && xml[at] !== ">") {
      const c = xml[at] ?? "";
      if (c === "/" || /\s/.test(c)) {
        selfClosing = c === "/";
        at += 1;
        continue;
      }
      selfClosing = false;
      const keyStart = at;
      while (at < xml.length && !/[\s=>]/.test(xml[at] ?? "")) at += 1;
      const key = xml.slice(keyStart, at);
      while (/\s/.test(xml[at] ?? "")) at += 1;
      if (xml[at] !== "=") continue;
      at += 1;
      while (/\s/.test(xml[at] ?? "")) at += 1;
      const quote = xml[at];
      if (quote !== '"' && quote !== "'") return;
      const valueEnd = xml.indexOf(quote, at + 1);
      if (valueEnd === -1) return;
      attributes.set(localName(key), xml.slice(at + 1, valueEnd));
      at = valueEnd + 1;
    }
    if (at >= xml.length) return;
    yield {
      name: localName(name),
      open: !closing,
      close: closing || selfClosing,
      attributes,
      start,
      end: at + 1,
    };
    i = at + 1;
  }
}

/**
 * The tags that say how the document looks now. A tracked formatting
 * change also keeps the old formatting, which nobody sees any more.
 */
function* currentTagsOf(xml: string): Generator<Tag> {
  let old = 0;
  for (const tag of tagsOf(xml)) {
    if (/PrChange$/.test(tag.name)) old += tag.open ? (tag.close ? 0 : 1) : -1;
    else if (old === 0) yield tag;
  }
}

const localName = (name: string) => name.slice(name.indexOf(":") + 1);

/** A Word on/off setting: present means on, unless it says otherwise. */
function isOn(tag: Tag): boolean {
  return !["0", "false", "off", "none"].includes((tag.attributes.get("val") ?? "1").toLowerCase());
}

/** The background a shading tag sets; undefined when it sets none. */
function shading(tag: Tag): Background {
  const pattern = (tag.attributes.get("val") ?? "clear").toLowerCase();
  const fill = (tag.attributes.get("fill") ?? "auto").toLowerCase();
  if (pattern === "nil") return undefined;
  if (pattern !== "clear") return "unknown";
  if (fill === "auto") return undefined;
  return parseHexColor(fill) ?? "unknown";
}

/** Read one tag inside run properties. */
function readLook(tag: Tag, look: TextLook): void {
  const value = tag.attributes.get("val") ?? "";
  if (tag.name === "vanish") look.hidden = isOn(tag);
  else if (tag.name === "sz") {
    const halfPoints = Number.parseFloat(value);
    if (Number.isFinite(halfPoints)) look.points = halfPoints / 2;
  } else if (tag.name === "color") look.color = parseHexColor(value);
  else if (tag.name === "highlight") {
    if (value.toLowerCase() === "none") return;
    look.background = parseHexColor(WORD_HIGHLIGHTS[value.toLowerCase()] ?? "") ?? "unknown";
  } else if (tag.name === "shd") look.background ??= shading(tag);
}

/** Later looks win over earlier ones, setting by setting. */
function combine(...looks: Array<TextLook | undefined>): TextLook {
  const out: TextLook = {};
  for (const look of looks) {
    if (look?.hidden !== undefined) out.hidden = look.hidden;
    if (look?.points !== undefined) out.points = look.points;
    if (look?.color !== undefined) out.color = look.color;
    if (look?.background !== undefined) out.background = look.background;
  }
  return out;
}

/** The document's named styles, and what applies where no style does. */
class Styles {
  private readonly styles = new Map<string, Style>();
  private readonly base: TextLook = {};
  private readonly defaults = new Map<string, string>();

  constructor(xml: string) {
    let id: string | null = null;
    let style: Style | null = null;
    let inRun = 0;
    let inDefaults = false;
    for (const tag of currentTagsOf(xml)) {
      if (tag.name === "docDefaults") inDefaults = tag.open && !tag.close;
      if (tag.name === "style") {
        if (tag.open && !tag.close) {
          id = tag.attributes.get("styleId") ?? "";
          style = { basedOn: null, look: {}, block: undefined };
          this.styles.set(id, style);
          if (["1", "true", "on"].includes(tag.attributes.get("default") ?? "")) {
            this.defaults.set(tag.attributes.get("type") ?? "", id);
          }
        } else style = null;
        continue;
      }
      if (tag.name === "rPr") {
        inRun += tag.open ? (tag.close ? 0 : 1) : -1;
        continue;
      }
      if (!tag.open) continue;
      if (tag.name === "basedOn" && style) style.basedOn = tag.attributes.get("val") ?? null;
      else if (inRun > 0) {
        if (style) readLook(tag, style.look);
        else if (inDefaults) readLook(tag, this.base);
      } else if (tag.name === "shd" && style) style.block ??= shading(tag);
    }
  }

  /** A style with everything it builds on, the most basic first. */
  private chain(id: string | null | undefined): Style[] {
    const out: Style[] = [];
    const seen = new Set<string>();
    let next = id ?? null;
    while (next !== null && !seen.has(next)) {
      seen.add(next);
      const style = this.styles.get(next);
      if (!style) break;
      out.unshift(style);
      next = style.basedOn;
    }
    return out;
  }

  look(paragraph: string | null, run: string | null): TextLook {
    return combine(
      this.base,
      ...this.chain(paragraph ?? this.defaults.get("paragraph")).map((s) => s.look),
      ...this.chain(run ?? this.defaults.get("character")).map((s) => s.look),
    );
  }

  block(id: string | null): Background {
    return this.chain(id).reduce<Background>((found, style) => style.block ?? found, undefined);
  }
}

/** Where shading can be set, from the outside in. */
interface Block {
  kind: "tbl" | "tc" | "p" | "txbxContent";
  background: Background;
  style: string | null;
}

function reasonFor(look: TextLook, background: Background): HiddenTextReason | null {
  if (look.hidden) return "not_shown";
  if (look.points !== undefined && look.points < MIN_VISIBLE_POINTS) return "tiny";
  if (!look.color || background === "unknown") return null;
  return looksTheSame(look.color, background ?? WHITE) ? "color" : null;
}

/** One XML part with markers around the text of its hidden runs. */
function markPart(xml: string, styles: Styles, page: Background): string {
  const out: string[] = [];
  let copied = 0;
  const blocks: Block[] = [];
  /** Open property tags: which element the settings inside them are for. */
  const properties: string[] = [];
  /** A run can hold a text box with runs of its own. */
  const runs: Array<{ style: string | null; look: TextLook }> = [];
  let textStart: number | null = null;

  const background = (own: Background): Background => {
    if (own !== undefined) return own;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const block = blocks[i];
      if (block?.background !== undefined) return block.background;
      if (block?.kind === "p") {
        const styled = styles.block(block.style);
        if (styled !== undefined) return styled;
      }
      // A table style shades some of its cells: which ones is Word's to know.
      if (block?.kind === "tbl" && styles.block(block.style) !== undefined) return "unknown";
      if (block?.kind === "txbxContent") return "unknown";
    }
    return page;
  };

  for (const tag of currentTagsOf(xml)) {
    const { name } = tag;
    const entering = tag.open && !tag.close;
    if (name === "rPr" || name === "pPr" || name === "tcPr" || name === "tblPr") {
      if (entering) properties.push(name);
      else if (!tag.open) properties.pop();
      continue;
    }
    const inside = properties.at(-1);
    const run = runs.at(-1);
    if (inside !== undefined) {
      if (!tag.open) continue;
      const block = blocks.at(-1);
      if (inside === "rPr") {
        // A paragraph's own rPr formats its paragraph mark, not its text.
        if (!run || properties.includes("pPr")) continue;
        if (name === "rStyle") run.style = tag.attributes.get("val") ?? null;
        else readLook(tag, run.look);
      } else if (block) {
        if (name === "shd") block.background = shading(tag);
        else if (name === "pStyle" || name === "tblStyle") {
          block.style = tag.attributes.get("val") ?? null;
        }
      }
      continue;
    }
    if (name === "tbl" || name === "tc" || name === "p" || name === "txbxContent") {
      if (entering) blocks.push({ kind: name, background: undefined, style: null });
      else if (!tag.open) blocks.pop();
    } else if (name === "r") {
      if (entering) runs.push({ style: null, look: {} });
      else if (!tag.open) runs.pop();
    } else if (name === "t" && run) {
      if (entering) {
        textStart = tag.end;
        continue;
      }
      if (tag.open || textStart === null) continue;
      const text = xml.slice(textStart, tag.start);
      const paragraph = blocks.filter((b) => b.kind === "p").at(-1)?.style ?? null;
      const look = combine(styles.look(paragraph, run.style), run.look);
      const reason = text.length > 0 ? reasonFor(look, background(look.background)) : null;
      const marker = REASONS.find(([r]) => r === reason)?.[1];
      if (marker) {
        out.push(xml.slice(copied, textStart), OPEN, marker, text, CLOSE);
        copied = tag.start;
      }
      textStart = null;
    }
  }
  out.push(xml.slice(copied));
  return out.join("");
}

const isStyles = (xml: string) => /<(?:\w+:)?styles[\s>]/.test(xml);
/** The document itself, and the headers and footers drawn on its pages. */
const isPage = (xml: string) => /<(?:\w+:)?(?:document|hdr|ftr)[\s>]/.test(xml);
/** Something drawn that could sit behind the text of the page. */
const drawsBehind = (xml: string) =>
  /<(?:\w+:)?(?:anchor|rect|roundrect|oval|shape|background)[\s/>]/.test(xml);

/**
 * A copy of the file with markers around its hidden text, without its
 * pictures. Null when the file is too large to check.
 */
export function markHiddenText(data: Uint8Array): Uint8Array | null {
  let size = 0;
  let tooLarge = false;
  const parts = unzipSync(data, {
    filter: (file) => {
      if (!/\.(?:xml|rels)$/i.test(file.name)) return false;
      size += file.originalSize;
      if (size > MAX_XML_BYTES) tooLarge = true;
      return !tooLarge;
    },
  });
  if (tooLarge) return null;

  // By content, not by name: a file is free to name its parts.
  const texts = Object.entries(parts).map(
    ([name, part]) =>
      [name, strFromU8(part).replace(ANY_MARKER, "").replace(MARKER_ENTITY, "")] as const,
  );
  const styles = new Styles(texts.map(([, xml]) => (isStyles(xml) ? xml : "")).join("\n"));
  const page: Background = texts.some(([, xml]) => isPage(xml) && drawsBehind(xml))
    ? "unknown"
    : undefined;
  for (const [name, xml] of texts) {
    if (!isStyles(xml)) parts[name] = strToU8(markPart(xml, styles, page));
  }
  return zipSync(parts, { level: 0 });
}

/** The text without its markers, and where they were. */
export function unmark(marked: string): { text: string; hiddenText: HiddenText[] } {
  const out: string[] = [];
  const hiddenText: HiddenText[] = [];
  let length = 0;
  let open: { start: number; reason: HiddenTextReason } | null = null;
  let i = 0;
  while (i < marked.length) {
    let next = i;
    while (next < marked.length && !/[\uFDD0-\uFDD4]/.test(marked.charAt(next))) next += 1;
    if (next > i) {
      out.push(marked.slice(i, next));
      length += next - i;
    }
    const marker = marked.charAt(next);
    const reason = REASONS.find(([, m]) => m === marker)?.[0];
    if (reason) open = { start: length, reason };
    else if (marker === CLOSE && open) {
      if (length > open.start) hiddenText.push({ ...open, end: length });
      open = null;
    }
    i = next + 1;
  }
  return { text: out.join(""), hiddenText };
}
