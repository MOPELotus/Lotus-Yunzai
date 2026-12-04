import type { CanvasRenderingContext2D } from 'skia-canvas';
import { builtinFooterFontFallback } from './builtin-fonts.ts';
import { brandTextColor } from './brand-color.ts';
import { brandFooterText, type BrandGame } from './brand-format.ts';
export { brandFooterText, type BrandGame } from './brand-format.ts';
/** Normalize only existing signatures near the canvas bottom; never insert a signature into unsigned artwork. */
export function captureBrandFooter(ctx: CanvasRenderingContext2D, width: number, height: number, renderScale: number, game?: BrandGame): () => void {
  const original = ctx.fillText;
  const initial = ctx.getTransform();
  let painted = false;
  ctx.fillText = function (value: string, x: number, y: number, maxWidth?: number) {
    const current = this.getTransform();
    const point = current.b * x + current.d * y + current.f;
    const relative = (point - initial.f) / initial.d;
    if (typeof value !== 'string' || !/^(?:Created\s+By\s+)?Lotus[- ]Yunzai(?:\s*[·|•—-]|\s*$)/iu.test(value.trim()) ||
      !Number.isFinite(relative) || relative < height - Math.min(height * .35, 96 * renderScale) || relative > height ||
      current.b !== 0 || current.c !== 0 || initial.b !== 0 || initial.c !== 0 || initial.a <= 0 || initial.d <= 0) {
      return Reflect.apply(original, this, maxWidth === undefined ? [value, x, y] : [value, x, y, maxWidth]);
    }
    if (painted) return;
    painted = true;
    const logicalWidth = width / renderScale;
    // Preserve the template's logical typography even when its layout is wider than a standard card.
    const unit = current.a / (initial.a * renderScale);
    const text = brandFooterText(value, game);
    this.save();
    try {
      this.setTransform(initial.a * renderScale, 0, 0, initial.d * renderScale, initial.e, initial.f);
      this.font = `normal ${14 * unit}px ${builtinFooterFontFallback}`;
      this.textAlign = 'center'; this.textBaseline = 'alphabetic';
      this.globalAlpha = 1; this.globalCompositeOperation = 'source-over';
      const baseline = height / renderScale - 10 * unit;
      this.fillStyle = brandTextColor(this, text, logicalWidth / 2, baseline, logicalWidth - 24 * unit);
      this.shadowColor = this.fillStyle === '#000' || this.fillStyle === '#000000' ? '#fff' : '#000';
      this.shadowOffsetX = initial.a * renderScale * unit;
      this.shadowOffsetY = initial.d * renderScale * unit;
      this.shadowBlur = initial.a * renderScale * unit;
      Reflect.apply(original, this, [text, logicalWidth / 2, baseline, logicalWidth - 24 * unit]);
    } finally { this.restore(); }
  };
  return () => { ctx.fillText = original; };
}
