// @ts-check
// GetStore's additions to the storefront, laid over upstream's files. Loaded by astro.config.mjs (see AGENTS.md).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ACCOUNT_TEXT = fileURLToPath(new URL('../core/account-text.ts', import.meta.url)).replaceAll('\\', '/')

/** Adds Urdu to the languages of the customer account pages. Throws when upstream moved the list. */
export function withUrdu(code = readFileSync(ACCOUNT_TEXT, 'utf8')) {
  const list = '  en: flattenMessages(en),\n'
  if (!code.includes(list))
    throw new Error('GetStore: the languages in src/core/account-text.ts moved. Update src/getstore/integration.mjs.')
  return `import ur from './account-locales/ur.json'\n${code.replace(list, `${list}  ur: flattenMessages(ur),\n`)}`
}

/** @returns {import('astro').AstroIntegration} */
export function getstore() {
  return {
    name: 'getstore',
    hooks: {
      'astro:config:setup': ({ addMiddleware, updateConfig }) => {
        addMiddleware({ entrypoint: new URL('./middleware.ts', import.meta.url), order: 'pre' })
        updateConfig({
          vite: {
            plugins: [
              {
                name: 'getstore-languages',
                enforce: 'pre',
                buildStart() {
                  withUrdu()
                },
                load(id) {
                  return id.split('?')[0]?.replaceAll('\\', '/') === ACCOUNT_TEXT ? withUrdu() : undefined
                },
              },
            ],
          },
        })
      },
    },
  }
}
