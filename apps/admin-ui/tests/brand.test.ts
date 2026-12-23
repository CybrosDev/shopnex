// GetStore branding is laid over upstream's files at build time (src/brand): this notices when a merge moved them
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { flattenMessages } from '@shopnex/storefront-sdk/i18n'
import { strings } from '../src/brand/strings'
import { rebrand } from '../src/brand/vite-plugin'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('GetStore branding', () => {
  for (const { file, from, to } of strings)
    test(`${file} still says "${from}"`, () => {
      assert.ok(read(`../src/${file}`).includes(from))
      assert.ok(rebrand(file).includes(to))
    })

  test('the permissions list has Publications once: drop our entry when upstream adds its own', () => {
    assert.equal(rebrand('lib/scopes.ts').match(/key: 'publications'/g)?.length, 1)
  })

  test("our logo module exports everything upstream's does", () => {
    const names = (code: string) => [...code.matchAll(/^export (?:function|const) (\w+)/gm)].map((m) => m[1]).sort()
    assert.deepEqual(names(read('../src/brand/logo.tsx')), names(read('../src/components/admin/shopnex-logo.tsx')))
  })

  test('the files the stylesheet and the page head point to exist', () => {
    const code = read('../src/brand/brand.css') + strings.map((s) => s.to).join()
    const files = new Set([...code.matchAll(/\/getstore\/[\w.-]+/g)].map((m) => m[0]))
    assert.ok(files.size > 0)
    for (const file of files) assert.ok(existsSync(new URL(`../public${file}`, import.meta.url)), file)
  })

  test('the checkout has every text in Urdu, with its placeholders', () => {
    const texts = (language: string) =>
      flattenMessages(JSON.parse(read(`../src/screens/checkout/locales/${language}.json`))) as Record<string, string>
    const [en, ur] = [texts('en'), texts('ur')]
    const placeholders = (text?: string) => (text?.match(/\{\{\s*\w+\s*\}\}/g) ?? []).sort()
    assert.deepEqual(Object.keys(ur).sort(), Object.keys(en).sort())
    for (const key of Object.keys(en)) assert.deepEqual(placeholders(ur[key]), placeholders(en[key]), key)
  })
})
