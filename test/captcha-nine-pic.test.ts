import { expect, test } from 'bun:test'
import { NinePicGridSolver, hintDeviation, selectNinePic } from '../packages/captcha/src/solvers/nine-pic.ts'
import { CaptchaError } from '../packages/captcha/src/domain/errors.ts'
import { SolveEngine } from '../packages/captcha/src/application/engine.ts'
import { SolverRegistry, ProtocolRegistry } from '../packages/captcha/src/application/registries.ts'
import type { Solver, Puzzle } from '../packages/captcha/src/domain/puzzle.ts'
import { createCaptchaService } from '../lib/captcha/service.ts'

const grid: Puzzle = { kind: 'grid', cells: Array(9).fill(new Uint8Array([1])), prompts: [new Uint8Array([2])] }
const context = { signal: new AbortController().signal }
const baseline = (indices?: number[]): Solver => ({ id: 'base', kinds: ['grid'], supports: () => true,
  async solve() { if (!indices) throw Error('no matches'); return { kind: 'grid', indices } } })
test('nine-pic supplements only high-confidence missing cells and preserves baseline order', async () => {
  const solver = new NinePicGridSolver(baseline([5, 1]), async () => ({ indices: [1, 2, 4], scores: [0.9, 0.7, 0.69] }))
  expect(await solver.solve(grid, context)).toEqual({ kind: 'grid', indices: [5, 1, 2] })
  expect(solver.supports({ ...grid, count: 2 })).toBe(false)
  expect(solver.supports({ kind: 'silent' })).toBe(false)
})
test('nine-pic fallback is bounded by confidence; unavailable model preserves the original answer', async () => {
  const solve = (score: number) => new NinePicGridSolver(baseline(), async () => ({ indices: [2], scores: [score] })).solve(grid, context)
  expect(await solve(0.3)).toEqual({ kind: 'grid', indices: [2] })
  await expect(solve(0.299)).rejects.toMatchObject({ code: 'recognition_low_confidence', retryable: true })
  const missing = async () => { throw new CaptchaError('model_missing') }
  expect(await new NinePicGridSolver(baseline([4]), missing).solve(grid, context)).toMatchObject({ indices: [4] })
  await expect(new NinePicGridSolver(baseline(), missing).solve(grid, context)).rejects.toThrow('no matches')
  for (const value of [NaN, Infinity, -0.1, 1.1])
    await expect(new NinePicGridSolver(baseline(), async () => ({ indices: [2], scores: [value] })).solve(grid, context))
      .rejects.toMatchObject({ code: 'invalid_nine_pic_output' })
  const cancelled = AbortSignal.abort()
  await expect(new NinePicGridSolver(baseline([1]), missing).solve(grid, { signal: cancelled })).rejects.toMatchObject({ name: 'AbortError' })
})
test('softmax is stable, finite and category-specific, and hint comparison rejects incompatible sizes', () => {
  const logits = new Float32Array(9 * 90).fill(-1000)
  for (let i = 0; i < 9; i++) logits[i * 90 + i] = 1000
  expect(selectNinePic(logits, 2)).toEqual({ indices: [2], scores: [1] })
  expect(() => selectNinePic(new Float32Array(9), 1)).toThrow()
  logits[0] = NaN
  expect(() => selectNinePic(logits, 1)).toThrow()
  expect(hintDeviation(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(0)
  expect(hintDeviation(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(Infinity)
})
test('low confidence cannot fall through to an older weaker solver or submit an answer', async () => {
  let submissions = 0, weaker = 0
  const protocols = new ProtocolRegistry().register({ version: 3, async open() {
    return { puzzle: grid, async submit() { submissions++; throw Error('must not submit') } }
  } })
  const solvers = new SolverRegistry().register(new NinePicGridSolver(baseline(), async () => ({ indices: [], scores: [] })))
    .register({ ...baseline([2]), id: 'weaker', async solve() { weaker++; return { kind: 'grid', indices: [2] } } })
  await expect(new SolveEngine(protocols, solvers).solve({ version: 3, gt: 'fixture', challenge: 'fixture' }, context.signal))
    .rejects.toMatchObject({ code: 'recognition_low_confidence' })
  expect([submissions, weaker]).toEqual([0, 0])
})

test('V3 low confidence uses exactly five fresh challenges in each of two host rounds without manual', async () => {
  let challenges = 0, manual = 0, accepts = 0
  const codes: (string | undefined)[] = []
  const service = createCaptchaService({ config: { order: ['local', 'manual'] }, report: event => codes.push(event.code),
    providers: { available: id => id === 'local', async solve() { throw new CaptchaError('recognition_low_confidence', undefined, true, 409) } } })
  try {
    const result = await service.run({ signal: context.signal, allowManual: false, verify: async () => {},
      challenge: async () => ({ captchaVersion: 3, gt: 'fixture', challenge: `fresh-${++challenges}` }),
      accept: async () => { accepts++; return { accepted: false } },
      manualProof: async () => { manual++; throw Error('must not call manual') },
    })
    expect(result.ok).toBe(false)
    expect(challenges).toBe(10)
    expect([manual, accepts]).toEqual([0, 0])
    expect(codes).toEqual(Array(10).fill('recognition_low_confidence'))
  } finally { await service.close() }
})
