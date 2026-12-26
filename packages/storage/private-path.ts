import { win32 } from "node:path";

export function hasPublicMode(info: { readonly mode: number }, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32" && (info.mode & 0o077) !== 0;
}

export function samePath(actual: string | undefined, expected: string, platform: NodeJS.Platform = process.platform): boolean {
  if (actual === undefined) return false;
  return platform === "win32"
    ? win32.normalize(actual).toLowerCase() === win32.normalize(expected).toLowerCase()
    : actual === expected;
}
