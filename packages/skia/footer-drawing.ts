import type { CanvasRenderingContext2D } from "skia-canvas";

type Transform = ReturnType<CanvasRenderingContext2D["getTransform"]>;

function validTransform(t: Transform): boolean {
  return [t.a, t.b, t.c, t.d, t.e, t.f].every(Number.isFinite)
    && t.a > 0 && t.d > 0 && t.b === 0 && t.c === 0;
}

export function captureFooterDrawing(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  extraHeight: number,
): { restore(): void; brandBottom(): number | undefined } {
  const originalRect = ctx.rect;
  const originalFillRect = ctx.fillRect;
  const originalDrawImage = ctx.drawImage;
  const originalFillText = ctx.fillText;
  const initial = ctx.getTransform();
  const initialA = initial.a;
  const initialD = initial.d;
  const enabled = validTransform(initial)
    && Number.isFinite(width) && width > 0
    && Number.isFinite(height) && height > 0
    && Number.isFinite(width * initialA)
    && Number.isFinite(height * initialD);
  let lowest: number | undefined;
  const tiles = new Map<unknown, { signature: string; top: number; height: number; count: number }>();

  function continueTiledBackground(receiver: CanvasRenderingContext2D, args: unknown[], index: number): void {
    if (!enabled || !Number.isFinite(extraHeight) || extraHeight <= 0) return;
    const [x, y, w, h] = args.slice(index) as number[];
    if (![x, y, w, h].every(value => typeof value === "number" && Number.isFinite(value)) || w! <= 0 || h! <= 0) return;
    const t = receiver.getTransform();
    if (!validTransform(t)) return;
    const left = t.a * x! + t.e - initial.e;
    const right = t.a * (x! + w!) + t.e - initial.e;
    const top = t.d * y! + t.f - initial.f;
    const tileHeight = t.d * h!;
    if (left > 2 || right < width * initialA - 2 || tileHeight >= height * initialD) return;
    const signature = JSON.stringify([index === 5 ? args.slice(1, 5) : [], x, w, h, t.a, t.d, t.e, t.f]);
    const previous = tiles.get(args[0]);
    const adjacent = previous?.signature === signature && Math.abs(top - previous.top - previous.height) <= 2;
    if (!adjacent && (top > 2 || top + tileHeight <= 0)) return;
    const current = { signature, top, height: tileHeight, count: adjacent ? previous.count + 1 : 1 };
    tiles.set(args[0], current);
    if (current.count < 2 || top + tileHeight < height * initialD - 2) return;
    const targetBottom = (height + extraHeight) * initialD;
    // Repeat only a confirmed full-width background sequence. Separate header
    // and footer artwork, portraits and table-cell images must not be tiled.
    for (let nextTop = top + tileHeight, count = 0; nextTop < targetBottom && count < 4096; nextTop += tileHeight, count++) {
      const next = args.slice();
      next[index + 1] = y! + (nextTop - top) / t.d;
      Reflect.apply(originalDrawImage, receiver, next);
    }
  }

  function extendedHeight(
    receiver: CanvasRenderingContext2D,
    args: readonly unknown[],
    index: number,
    cover = false,
  ): number | undefined {
    if (!enabled || !Number.isFinite(extraHeight) || extraHeight <= 0) return;
    const x = args[index];
    const y = args[index + 1];
    const w = args[index + 2];
    const h = args[index + 3];
    if (typeof x !== "number" || typeof y !== "number"
      || typeof w !== "number" || typeof h !== "number"
      || ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return;
    const t = receiver.getTransform();
    if (!validTransform(t)) return;
    const edges = [
      t.a * x + t.e - initial.e,
      t.d * y + t.f - initial.f,
      t.a * (x + w) + t.e - initial.e - width * initialA,
      t.d * (y + h) + t.f - initial.f - height * initialD,
    ];
    if (!edges.every(Number.isFinite)) return;
    if (cover
      ? edges[0]! > 2 || edges[1]! > 2 || edges[2]! < -2 || edges[3]! < -2
      : edges.some(edge => Math.abs(edge) > 2)) return;
    const extended = h + extraHeight * initialD / t.d;
    if (Number.isFinite(extended) && extended > 0) return extended;
  }

  ctx.rect = function (
    this: CanvasRenderingContext2D,
    ...args: unknown[]
  ) {
    const extended = extendedHeight(this, args, 0, true);
    if (extended !== undefined) args[3] = extended;
    return Reflect.apply(originalRect, this, args);
  } as typeof originalRect;

  ctx.fillRect = function (
    this: CanvasRenderingContext2D,
    ...args: unknown[]
  ) {
    const extended = extendedHeight(this, args, 0);
    if (extended !== undefined) args[3] = extended;
    return Reflect.apply(originalFillRect, this, args);
  } as typeof originalFillRect;

  ctx.drawImage = function (
    this: CanvasRenderingContext2D,
    ...args: unknown[]
  ) {
    let background = args.slice();
    let index = args.length === 5 ? 1 : args.length === 9 ? 5 : undefined;
    if (args.length === 3) {
      const image = args[0];
      if (typeof image === "object" && image !== null) {
        const dimensions = image as {
          naturalWidth?: unknown;
          naturalHeight?: unknown;
          width?: unknown;
          height?: unknown;
        };
        const w = dimensions.naturalWidth ?? dimensions.width;
        const h = dimensions.naturalHeight ?? dimensions.height;
        background = [image, args[1], args[2], w, h];
        index = 1;
      }
    }
    if (index === undefined) return Reflect.apply(originalDrawImage, this, args);
    if (extendedHeight(this, background, index, true) === undefined) {
      const result: unknown = Reflect.apply(originalDrawImage, this, args);
      continueTiledBackground(this, background, index);
      return result;
    }
    const t = this.getTransform();
    const originalBottom =
      t.d * (Number(background[index + 1]) + Number(background[index + 3])) + t.f;
    const footerBottom = initial.f + (height + extraHeight) * initialD;
    if (originalBottom >= footerBottom) return Reflect.apply(originalDrawImage, this, args);
    // Draw the background once in its complete destination rectangle. Appending
    // a clipped, independently resized copy samples a different source row on
    // either side of the old canvas boundary and creates a visible seam.
    background[index + 3] = Number(background[index + 3]) + (footerBottom - originalBottom) / t.d;
    return Reflect.apply(originalDrawImage, this, background);
  } as typeof originalDrawImage;
  ctx.fillText = function (
    this: CanvasRenderingContext2D,
    ...args: unknown[]
  ) {
    const result: unknown = Reflect.apply(originalFillText, this, args);
    const text = args[0];
    const x = args[1];
    const y = args[2];
    if (enabled && typeof text === "string" && /Lotus[- ]Yunzai/.test(text)
      && typeof x === "number" && Number.isFinite(x)
      && typeof y === "number" && Number.isFinite(y)) {
      const t = this.getTransform();
      if (validTransform(t)) {
        const baseline = (t.d * y + t.f - initial.f) / initialD;
        if (baseline >= height * 0.65 && baseline <= height) {
          const descent = this.measureText(text).actualBoundingBoxDescent;
          const bottom = (t.d * (y + descent) + t.f - initial.f) / initialD;
          if (Number.isFinite(bottom)) {
            lowest = lowest === undefined ? bottom : Math.max(lowest, bottom);
          }
        }
      }
    }
    return result;
  } as typeof originalFillText;

  return {
    restore(): void {
      ctx.rect = originalRect;
      ctx.fillRect = originalFillRect;
      ctx.drawImage = originalDrawImage;
      ctx.fillText = originalFillText;
    },
    brandBottom(): number | undefined {
      return lowest;
    },
  };
}
