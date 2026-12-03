import { createTranslator as createTextTranslator } from "../i18n/index.ts";
import messageCatalog from "./i18n/zh-CN.json";
const $t = createTextTranslator("skia", messageCatalog.messages);
import { brandTextColor } from "./brand-color.ts";
import { builtinFontFallback, prepareBuiltinFonts } from "./builtin-fonts.ts";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { builtinResourceDirectory } from "../../lib/builtin-resources.ts";
import { Canvas, FontLibrary, loadImage, type CanvasRenderingContext2D as Context, type Image } from "skia-canvas";
import { renderPng, type PngRender } from "./index.ts";

interface ProfileCardField {
  readonly label: string;
  /** 已整理的展示值，例如保存状态与脱敏标识。 */
  readonly value: string | number;
}

export interface ProfileCardRole {
  readonly uid?: string | number;
  readonly name?: string;
  readonly level?: string | number;
  readonly active?: boolean;
  readonly image?: Uint8Array;
  readonly fallbackImage?: Uint8Array;
  readonly banner?: Uint8Array;
  readonly slot?: string;
  readonly badge?: string;
}

export interface ProfileCardModel {
  readonly uidList?: boolean;
  readonly title?: string;
  readonly subtitle?: string;
  readonly summary?: string;
  readonly generatedAt?: string;
  readonly roleGroups?: readonly { readonly label: string; readonly command?: string; readonly game?: string; readonly rows?: readonly ProfileCardRole[] }[];
  readonly roles?: readonly ProfileCardField[];
  readonly account?: readonly ProfileCardField[];
  readonly settings?: readonly ProfileCardField[];
  readonly warnings?: readonly string[];
}

export interface ProfileCardOptions {
  readonly mode?: "auto" | "gpu" | "cpu";
  readonly scale?: number;
  readonly resourceDirectory?: string;
}

// Lotus-ReFactor profile-card, drawn from the original Genshin UID-list template.
const width = 450;
const panelWidth = width - 25;
const gold = "#d3bc8e";
const white = "#fff";
const ink = "#414e64";
const defaultResources = builtinResourceDirectory("core/passport");

async function loadTheme(directory: string) {
  prepareBuiltinFonts();
  const key = createHash("sha256").update(directory).digest("hex").slice(0, 12);
  const body = `PassportProfileBody${key}`;
  const title = `PassportProfileTitle${key}`;
  const number = `PassportProfileNumber${key}`;
  const miSans = `PassportProfileMiSans${key}`;
  for (const [name, file] of [
    [body, "miao-theme/fonts/HYWH-65W.ttf"],
    [title, "source-templates/miao-stat/fonts/NZBZ.ttf"],
    [number, "source-templates/miao-stat/fonts/tttgbnumber.ttf"],
    [miSans, "fonts/MiSans-VF.ttf"],
  ] as const) {
    const fontPath = join(directory, file);
    if (!await Bun.file(fontPath).exists()) throw new Error($t("profile-card.text_0ae1c81d69", { "file": file }));
    FontLibrary.load(name, [fontPath]);
  }
  const background = await loadImage(join(directory, "miao-theme/bg/bg-hydro.webp"));
  const text = `"${body}", "${miSans}", ${builtinFontFallback}`;
  return { background, text, number: `"${number}", ${text}`, title: `"${title}", ${text}` };
}

const themes = new Map<string, ReturnType<typeof loadTheme>>();
type Theme = Awaited<ReturnType<typeof loadTheme>>;

function themeAt(directory: string) {
  let theme = themes.get(directory);
  if (!theme) {
    theme = loadTheme(directory).catch((error: unknown) => {
      themes.delete(directory);
      throw error;
    });
    themes.set(directory, theme);
  }
  return theme;
}

export async function openProfileCardTheme(resourceDirectory = Bun.env.LOTUS_PASSPORT_QR_RESOURCES?.trim() || defaultResources) {
  return themeAt(await realpath(resourceDirectory));
}

function lines(ctx: Context, value: string | number | undefined, available: number, size: number, font: string) {
  ctx.font = `${size}px ${font}`;
  const text = String(value ?? "").replace(/\\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
  return text.split(/\r?\n/u).flatMap((paragraph) => {
    const rows: string[] = [];
    let line = "";
    function append(token: string) {
      if (line && ctx.measureText(line + token).width > available) {
        rows.push(line);
        line = "";
      }
      line += token;
    }
    for (const token of paragraph.match(/[-+]?\d+(?:\.\d+)?%?|[A-Za-z][A-Za-z0-9.-]*|./gu) ?? []) {
      if (ctx.measureText(token).width <= available) append(token);
      else for (const character of token) append(character);
    }
    rows.push(line);
    return rows;
  });
}

function rectPath(ctx: Context, x: number, y: number, w: number, h: number, radius: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
}

function fillRect(ctx: Context, x: number, y: number, w: number, h: number, fill: Context["fillStyle"], radius: number) {
  rectPath(ctx, x, y, w, h, radius);
  ctx.fillStyle = fill;
  ctx.fill();
}

function cover(ctx: Context, image: Image, x: number, y: number, w: number, h: number, radius: number) {
  const scale = Math.max(w / image.width, h / image.height);
  const dw = image.width * scale;
  const dh = image.height * scale;
  ctx.save();
  rectPath(ctx, x, y, w, h, radius);
  ctx.clip();
  ctx.drawImage(image, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  ctx.restore();
}

class ProfileLayout {
  readonly commands: ((ctx: Context) => void)[] = [];
  readonly #measure = new Canvas(1, 1).getContext("2d");
  y = 20;

  constructor(private readonly theme: Theme) {}

  rect(x: number, y: number, w: number, h: number, fill: string, radius = 0) {
    this.commands.push((ctx) => fillRect(ctx, x, y, w, h, fill, radius));
  }

  clip(x: number, y: number, w: number, h: number, radius = 10) {
    this.commands.push((ctx) => {
      ctx.save();
      rectPath(ctx, x, y, w, h, radius);
      ctx.clip();
    });
  }

  restore() {
    this.commands.push((ctx) => ctx.restore());
  }

  image(image: Image | undefined, x: number, y: number, w: number, h: number, radius: number) {
    if (image) this.commands.push((ctx) => cover(ctx, image, x, y, w, h, radius));
  }

  text(value: string | number | undefined, x: number, y: number, w: number, size: number, color: string,
    { font = this.theme.text, leading = size * 1.5, center = false, shadow = false, singleLine = false, footer = false } = {}) {
    let rows = lines(this.#measure, value, w, size, font);
    if (singleLine && rows.length > 1) rows = [`${rows[0]!.slice(0, -2)}…`];
    this.commands.push((ctx) => {
      ctx.save();
      ctx.font = `${size}px ${font}`;
      ctx.textBaseline = "top";
      ctx.textAlign = center ? "center" : "left";
      ctx.fillStyle = color;
      if (shadow) {
        ctx.shadowColor = "#000";
        ctx.shadowBlur = 2;
        ctx.shadowOffsetX = 1;
        ctx.shadowOffsetY = 1;
      }
      for (const [index, row] of rows.entries()) {
        const textX = x + (center ? w / 2 : 0), textY = y + index * leading;
        ctx.fillStyle = footer ? brandTextColor(ctx, row, textX, textY) : color;
        ctx.fillText(row, textX, textY);
      }
      ctx.restore();
    });
    return rows.length * leading;
  }

  heading(title: string, subtitle?: string) {
    this.y += 10;
    this.y += this.text(title, 35, this.y, width - 70, 36, white,
      { font: this.theme.title, leading: 42, shadow: true });
    if (subtitle) this.y += this.text(subtitle, 35, this.y + 3, width - 70, 16, white, { shadow: true }) + 6;
    this.y += 14;
  }

  log(title: string, contents: readonly string[]) {
    const top = this.y;
    const textFont = this.theme.text;
    const titleHeight = lines(this.#measure, title, panelWidth - 40, 20, textFont).length * 28 + 16;
    const entries = contents.filter(Boolean);
    const heights = entries.map((entry) => lines(this.#measure, entry, panelWidth - 65, 14, textFont).length * 22 + 8);
    const panelHeight = titleHeight + heights.reduce((sum, height) => sum + height, 0) + 20;
    this.clip(10, top, panelWidth, panelHeight);
    this.rect(10, top, panelWidth, panelHeight, "rgba(0,0,0,.50)");
    this.rect(10, top, panelWidth, titleHeight, "rgba(0,0,0,.40)");
    this.text(title, 30, top + 10, panelWidth - 40, 20, gold, { leading: 28 });
    let y = top + titleHeight + 10;
    for (const [index, entry] of entries.entries()) {
      this.text("•", 30, y, 15, 14, white, { leading: 22 });
      this.text(entry, 50, y, panelWidth - 65, 14, white, { leading: 22 });
      y += heights[index]!;
    }
    this.restore();
    this.y += panelHeight + 10;
  }
}

function loadUidListImage(file: string) {
  return loadImage(new URL(`./resources/uid-list/${file}`, import.meta.url));
}

let uidListArt: Promise<{ checked: Image; defaultFace: Image; zzzBanner: Image }> | undefined;

function fieldTexts(fields: readonly ProfileCardField[] | undefined): string[] {
  return (fields ?? []).map(({ label, value }) => `${label}：${value}`);
}

export async function renderProfileCard(model: ProfileCardModel,
  { mode = "auto", scale = 4, resourceDirectory = Bun.env.LOTUS_PASSPORT_QR_RESOURCES?.trim() || defaultResources }: ProfileCardOptions = {}): Promise<PngRender> {
  if (!Number.isFinite(scale) || scale < 1 || scale > 4) throw new RangeError($t("profile-card.text_272ec10384"));
  const theme = await openProfileCardTheme(resourceDirectory);
  const layout = new ProfileLayout(theme);
  const groups: NonNullable<ProfileCardModel["roleGroups"]> = model.roleGroups?.length ? model.roleGroups : (model.roles ?? [])
    .map(({ label, value }) => ({ label, rows: [{ name: String(value) }] }));
  const images = new Map<Uint8Array, Promise<Image | undefined>>();
  for (const { rows } of groups) {
    for (const row of rows ?? []) {
      for (const asset of [row.image, row.fallbackImage, row.banner]) {
        if (asset && !images.has(asset)) images.set(asset, loadImage(Buffer.from(asset)).catch(() => undefined));
      }
    }
  }

  const artwork = model.uidList ? await (uidListArt ??= Promise.all([
    loadUidListImage("check.webp"), loadUidListImage("face.webp"), loadUidListImage("zzz-banner.png"),
  ]).then(([checked, defaultFace, zzzBanner]) => ({ checked, defaultFace, zzzBanner }))) : undefined;
  layout.heading(model.title || $t("profile-card.text_46a9096ed6"), model.subtitle);
  for (const group of groups) {
    const top = layout.y;
    const rows = group.rows?.length ? group.rows : [{ name: $t("profile-card.text_662fc174b9") }];
    const height = 42 + rows.length * 76;
    layout.clip(10, top, panelWidth, height);
    layout.rect(10, top, panelWidth, height, "rgba(255,255,255,.65)");
    layout.rect(10, top, panelWidth, 34, "rgba(255,255,255,.8)");
    layout.text(group.label, 25, top + 8, panelWidth - 30, 16, "#333");
    if (group.command) layout.text($t("profile-card.text_63514a39f5", { "command": group.command }), 226, top + 10, 184, 12, "#666", { center: true });
    for (const [index, row] of rows.entries()) {
      const y = top + 42 + index * 76;
      layout.rect(19, y + 20, 18, 22, row.active ? gold : white, 6);
      layout.text(row.slot ?? index + 1, 19, y + 23, 18, row.slot?.length === 3 ? 8 : row.slot?.startsWith("公") ? 10 : 14, "#3a2702", { center: true });
      layout.rect(42, y, panelWidth - 43, 64, "#f0ece4", 33);
      const banner = row.banner ? await images.get(row.banner) : group.game === "zzz" ? artwork?.zzzBanner : undefined;
      if (row.uid && banner) {
        if (model.uidList) layout.commands.push(ctx => {
          const right = 42 + panelWidth - 43;
          const wide = 64 * banner.width / banner.height;
          ctx.save();
          rectPath(ctx, 42, y, panelWidth - 43, 64, 33);
          ctx.clip();
          ctx.drawImage(banner, right - wide, y, wide, 64);
          const fade = ctx.createLinearGradient(42, y, right, y);
          fade.addColorStop(0, "rgba(240,236,228,.94)");
          fade.addColorStop(.51, "rgba(240,236,228,.88)");
          fade.addColorStop(1, "rgba(240,236,228,0)");
          fillRect(ctx, 42, y, panelWidth - 43, 64, fade, 33);
          ctx.restore();
        });
        else layout.image(banner, 42, y, panelWidth - 43, 64, 33);
      }
      const avatar = (row.image ? await images.get(row.image) : undefined) ??
        (row.fallbackImage ? await images.get(row.fallbackImage) : undefined) ?? (row.uid ? artwork?.defaultFace : undefined);
      if (avatar || (model.uidList && row.uid)) {
        layout.rect(46, y + 4, 56, 56, white, 28);
        if (avatar) layout.image(avatar, 48, y + 6, 52, 52, 26);
        else layout.rect(48, y + 6, 52, 52, "#c6c4bc", 26);
      }
      if (row.active && artwork) {
        layout.rect(363, y + 13, 38, 38, "#ece5d8", 19);
        layout.rect(365, y + 15, 34, 34, "#4a5366", 17);
        layout.image(artwork.checked, 370, y + 20, 24, 24, 0);
      }
      const indent = avatar || (model.uidList && row.uid) ? 104 : 48;
      layout.text(row.uid || row.name, 10 + indent, y + 9, panelWidth - indent - 22, row.uid ? 24 : 16, ink,
        { font: row.uid ? theme.number : theme.text, leading: 21 });
      if (row.uid) {
        const caption = [row.name, row.level ? `Lv.${row.level}` : "", row.active && !model.uidList ? $t("profile-card.text_3e2354a0f3") : ""].filter(Boolean).join(" · ");
        if (row.badge) {
          layout.rect(292, y + 11, 56, 19, row.active ? gold : "#4a5366", 4);
          layout.text(row.badge, 292, y + 14, 56, 11, row.active ? "#3a2702" : white, { center: true });
        }
        layout.text(caption, 10 + indent, y + 38, panelWidth - indent - (model.uidList ? 87 : 22), 12, ink,
          { singleLine: model.uidList });
      }
    }
    layout.restore();
    layout.y += height + 10;
  }
  if (!model.uidList) {
    layout.log($t("profile-card.text_449636a1fe"), [model.summary ?? "", ...fieldTexts(model.account)]);
    layout.log($t("profile-card.text_6c2ca351be"), fieldTexts(model.settings));
  }
  if (model.warnings?.length) layout.log($t("profile-card.text_f56c6c8220"), model.warnings);
  layout.text($t("profile-card.text_33d658749e", { "value1": model.generatedAt ? ` · ${model.generatedAt}` : "" }), 15, layout.y + 15, width - 30, 12, white,
    { center: true, shadow: true, leading: 18, footer: true });

  const height = Math.max(240, layout.y + 50);
  const zoom = 720 / width * scale;
  return renderPng(Math.round(width * zoom), Math.ceil(height * zoom), (ctx) => {
    ctx.scale(zoom, zoom);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    fillRect(ctx, 0, 0, width, 100000, "#243344", 0);
    ctx.drawImage(theme.background, 0, 0, width, height);
    for (const draw of layout.commands) draw(ctx);
  }, mode, { renderScale: scale, allowHalfScale: scale === 4 });
}
