import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { strings } from './strings'

const src = fileURLToPath(new URL('..', import.meta.url)).replaceAll('\\', '/')
const LOGO = `${src}components/admin/shopnex-logo.tsx`

/** An upstream file with our name in it. Throws when a string we replace is gone. */
export function rebrand(file: string) {
  let code = readFileSync(src + file, 'utf8')
  for (const { from, to } of strings.filter((s) => s.file === file)) {
    if (!code.includes(from))
      throw new Error(
        `GetStore branding: "${from}" is no longer in src/${file}. Upstream changed it: update src/brand/strings.ts.`,
      )
    code = code.replaceAll(from, () => to)
  }
  return code
}

/**
 * Swaps the logo and the product name without editing upstream's files. It replaces what is read from disk, so it works
 * the same however a file is imported (both `@` resolvers), in dev and in the build, on the server and in the browser.
 */
export function getstoreBrand(): Plugin {
  const files = new Set(strings.map((s) => s.file))
  return {
    name: 'getstore-brand',
    enforce: 'pre',
    // Also for a file that nothing imports any more: say so at once
    buildStart() {
      files.forEach(rebrand)
    },
    load(id) {
      const path = id.split('?')[0]!.replaceAll('\\', '/')
      if (path === LOGO) return `export * from '@/brand/logo'`
      const file = path.startsWith(src) ? path.slice(src.length) : ''
      return files.has(file) ? rebrand(file) : undefined
    },
  }
}
