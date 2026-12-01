import sharp from 'sharp'
import * as ort from 'onnxruntime-node'
import fs from 'node:fs/promises'
import path from 'node:path'
import { rootPath } from '../infrastructure/paths.ts'
import { resizeRgb } from '../infrastructure/resize.ts'
import { ModelPool } from '../infrastructure/models.ts'
import { CaptchaError } from '../domain/errors.ts'
import type { Puzzle, Answer, Solver, RecognitionContext } from '../domain/puzzle.ts'

type Grid = Extract<Puzzle, { kind: 'grid' }>
export interface NinePicResult { indices: number[]; scores: number[] }

export function hintDeviation(a: Uint8Array, b: Uint8Array): number {
  if (!a.length || a.length !== b.length) return Infinity
  let mean = 0, variance = 0
  for (let i = 0; i < a.length; i++) mean += Math.abs(a[i]! - b[i]!)
  mean /= a.length
  for (let i = 0; i < a.length; i++) variance += (Math.abs(a[i]! - b[i]!) - mean) ** 2
  return Math.sqrt(variance / a.length)
}

export function selectNinePic(logits: Float32Array, category: number): NinePicResult {
  if (logits.length !== 9 * 90 || category < 0 || category >= 90 || !Number.isInteger(category))
    throw new CaptchaError('invalid_nine_pic_output')
  const result: NinePicResult = { indices: [], scores: [] }
  for (let row = 0; row < 9; row++) {
    const values = logits.subarray(row * 90, (row + 1) * 90)
    if (!values.every(Number.isFinite)) throw new CaptchaError('invalid_nine_pic_output')
    let best = 0
    for (let i = 1; i < 90; i++) if (values[i]! > values[best]!) best = i
    if (best !== category) continue
    let sum = 0
    for (const value of values) sum += Math.exp(value - values[best]!)
    result.indices.push(row)
    result.scores.push(1 / sum)
  }
  return result
}

export class NinePicPredictor {
  private hints?: Promise<readonly { data: Buffer; width: number; height: number }[]>
  constructor(private readonly models: ModelPool) {}
  async predict(puzzle: Grid, { signal }: RecognitionContext): Promise<NinePicResult> {
    signal.throwIfAborted()
    const rgb = async (bytes: Uint8Array) => {
      const { data, info } = await sharp(Buffer.from(bytes)).flatten({ background: '#fff' }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true })
      return { data, width: info.width, height: info.height }
    }
    if (!this.hints) {
      this.hints = Promise.all(Array.from({ length: 90 }, async (_, i) => rgb(await fs.readFile(path.join(rootPath, 'resources/nine-pic-hints', `hint_${i}.jpg`)))))
      this.hints.catch(() => { this.hints = undefined })
    }
    const [hints, prompt] = await Promise.all([this.hints, rgb(puzzle.prompts[0]!)])
    signal.throwIfAborted()
    const deviations = hints.map(hint => hint.width === prompt.width && hint.height === prompt.height ? hintDeviation(prompt.data, hint.data) : Infinity)
    const best = Math.min(...deviations), category = deviations.indexOf(best)
    if (!Number.isFinite(best) || best > 10) return { indices: [], scores: [] }
    const values = new Float32Array(9 * 3 * 224 * 224)
    for (let n = 0; n < 9; n++) {
      signal.throwIfAborted()
      const image = await rgb(puzzle.cells[n]!)
      const pixels = resizeRgb(image.data, image.width, image.height, 224, 224, 'linear')
      for (let c = 0; c < 3; c++) for (let i = 0; i < 224 * 224; i++)
        values[n * 3 * 224 * 224 + c * 224 * 224 + i] = Math.fround((Math.fround(pixels[i * 3 + c]! / 255) - [0.485, 0.456, 0.406][c]!) / [0.229, 0.224, 0.225][c]!)
    }
    const session = await this.models.session('nine-pic')
    signal.throwIfAborted()
    const output = (await session.run({ [session.inputNames[0]!]: new ort.Tensor('float32', values, [9, 3, 224, 224]) }))[session.outputNames[0]!]!
    signal.throwIfAborted()
    if (output.type !== 'float32' || output.dims.length !== 2 || output.dims[0] !== 9 || output.dims[1] !== 90)
      throw new CaptchaError('invalid_nine_pic_output')
    return selectNinePic(output.data as Float32Array, category)
  }
}

export class NinePicGridSolver implements Solver {
  readonly id = 'grid.classifier.semantic'
  readonly kinds = ['grid'] as const
  constructor(private readonly baseline: Solver, private readonly predict: (grid: Grid, context: RecognitionContext) => Promise<NinePicResult>) {}
  supports(puzzle: Puzzle) { return puzzle.kind === 'grid' && puzzle.count === undefined && puzzle.cells.length === 9 && puzzle.prompts.length === 1 }
  async solve(puzzle: Puzzle, context: RecognitionContext): Promise<Answer> {
    context.signal.throwIfAborted()
    if (puzzle.kind !== 'grid' || !this.supports(puzzle)) throw new CaptchaError('invalid_nine_pic_input')
    const [base, extra] = await Promise.allSettled([this.baseline.solve(puzzle, context), this.predict(puzzle, context)])
    context.signal.throwIfAborted()
    const selected = base.status === 'fulfilled' && base.value.kind === 'grid' ? [...base.value.indices] : []
    if (extra.status === 'fulfilled') {
      const result = extra.value
      if (result.indices.length !== result.scores.length || result.indices.some(i => !Number.isInteger(i) || i < 0 || i > 8) || result.scores.some(s => !Number.isFinite(s) || s < 0 || s > 1))
        throw new CaptchaError('invalid_nine_pic_output')
      if (selected.length) {
        result.indices.forEach((index, i) => { if (result.scores[i]! >= 0.7 && !selected.includes(index)) selected.push(index) })
        return { kind: 'grid', indices: selected }
      }
      if (result.indices.length && Math.max(...result.scores) >= 0.3) return { kind: 'grid', indices: result.indices }
      throw new CaptchaError('recognition_low_confidence', undefined, true, 409)
    }
    if (selected.length) return { kind: 'grid', indices: selected }
    throw base.status === 'rejected' ? base.reason : extra.reason
  }
}
