/** Canonical commands after normalizeGameCommand; callers still verify the real chat session. */
export function panelOriginalModules(message: string): readonly string[] {
  if (message === '#星铁原图') return ['@lotus-yunzai/starrail'];
  if (message === '#绝区零原图') return ['@lotus-yunzai/zzz'];
  if (message === '#原神原图') return ['@lotus-yunzai/genshin'];
  return /^#?原图$/u.test(message) ? ['@lotus-yunzai/zzz', '@lotus-yunzai/genshin', '@lotus-yunzai/starrail'] : [];
}
