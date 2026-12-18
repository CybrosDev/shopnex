// Right-to-left pages (src/getstore): the mirrored stylesheets, the page, and Urdu's text
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { flattenMessages } from '@shopnex/storefront-sdk/i18n'
import { withUrdu } from '../src/getstore/integration.mjs'
import { mirrorCss } from '../src/getstore/mirror-css'
import { isRtl, rtlPage } from '../src/getstore/rtl-page'

const root = join(import.meta.dirname, '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')

describe('mirrorCss', () => {
  const cases: [string, string][] = [
    ['a{margin-left:1px}', 'a{margin-right:1px}'],
    ['a{left:0;color:red}', 'a{right:0;color:red}'],
    ['a{border-top-left-radius:2px}', 'a{border-top-right-radius:2px}'],
    ['a{text-align:left!important}', 'a{text-align:right!important}'],
    ['a{margin:1px 2px 3px calc(1px + 2px)}', 'a{margin:1px calc(1px + 2px) 3px 2px}'],
    ['a{margin:1px 2px}', 'a{margin:1px 2px}'],
    ['a{border-radius:1px 2px 3px 4px}', 'a{border-radius:2px 1px 4px 3px}'],
    ['a{border-radius:1px 2px 3px}', 'a{border-radius:2px 1px 2px 3px}'],
    ['a{transform:translate(-50%,-50%)}', 'a{transform:translate(50%,-50%)}'],
    ['a{transform:translateX(100%)}', 'a{transform:translateX(-100%)}'],
    ['a{transform:translateY(100%)}', 'a{transform:translateY(100%)}'],
    ['a{--tw-translate-x:calc(calc(1/2*100%)*-1)}', 'a{--tw-translate-x:calc(calc(calc(1/2*100%)*-1) * -1)}'],
    ['a{--tw-translate-x:0}', 'a{--tw-translate-x:0}'],
    [
      'a{translate:var(--tw-translate-x) var(--tw-translate-y)}',
      'a{translate:var(--tw-translate-x) var(--tw-translate-y)}',
    ],
    ['a{background:url(left.png) right .75rem center}', 'a{background:url(left.png) left .75rem center}'],
    ['a{background:url("data:image/svg+xml;left{}")}', 'a{background:url("data:image/svg+xml;left{}")}'],
    ['a{background:linear-gradient(to right,red,blue)}', 'a{background:linear-gradient(to left,red,blue)}'],
    ['a{transition:left .3s,margin-left 1s}', 'a{transition:right .3s,margin-right 1s}'],
    ['a{animation:slide-left 1s}', 'a{animation:slide-left 1s}'],
    ['.hover\\:left-2:hover{left:2px}', '.hover\\:left-2:hover{right:2px}'],
    ['@media (width>1px){a{&:hover{left:1px}right:2px}}', '@media (width>1px){a{&:hover{right:1px}left:2px}}'],
    ['a{/* left; } */left:1px}', 'a{/* left; } */right:1px}'],
    ['.swiper-rtl a{left:1px}', '.swiper-rtl a{left:1px}'],
    ['a{margin-inline-start:1px}', 'a{margin-inline-start:1px}'],
    ["a{font-family:'Inter',sans-serif}", "a{font-family:'Inter','Noto Naskh Arabic',sans-serif}"],
    [':root{--font-sans:system-ui,sans-serif}', ":root{--font-sans:'Noto Naskh Arabic',system-ui,sans-serif}"],
    ['a{font-family:var(--font-sans)}', 'a{font-family:var(--font-sans)}'],
    ["@font-face{font-family:'Inter'}", "@font-face{font-family:'Inter'}"],
  ]
  for (const [css, mirrored] of cases) test(css, () => assert.equal(mirrorCss(css), mirrored))

  test('changes no rule and loses nothing in Bootstrap', () => {
    const css = read('themes/ks-bootshop/assets/vendor-bootstrap.min.css')
    const mirrored = mirrorCss(css)
    const count = (text: string, c: string) => text.split(c).length
    for (const c of '{};') assert.equal(count(mirrored, c), count(css, c), c)
    assert.equal(count(mirrored, 'margin-left:'), count(css, 'margin-right:'))
  })
})

describe('rtlPage', () => {
  const page = (language: string) =>
    `<!doctype html><html lang="${language}"><head><link href="/shopnex/assets/x/theme.css?v=1"><style>a{left:0}</style></head><body></body></html>`

  test('turns an Urdu page around', () => {
    const html = rtlPage(page('ur'))!
    assert.match(html, /<html lang="ur" dir="rtl">/)
    assert.match(html, /theme\.css\?v=1&amp;dir=rtl"/)
    assert.match(html, /<style>a\{right:0\}<\/style>/)
    assert.match(html, /Noto\+Naskh\+Arabic/)
  })

  test('leaves left-to-right languages alone', () => {
    for (const language of ['en', 'fr', 'pt-BR', 'uk']) assert.equal(rtlPage(page(language)), null)
    assert.ok(isRtl('ur-PK') && isRtl('ar'))
  })

  test('every theme still writes the <html> tag this looks for', () => {
    for (const { themes } of [JSON.parse(read('themes/index.json'))])
      for (const theme of themes) assert.match(read(`themes/${theme}/layout/theme.liquid`), /<html lang="\{\{/, theme)
  })
})

describe('Urdu', () => {
  const placeholders = (text: unknown) => (JSON.stringify(text).match(/\{\{\s*\w+\s*\}\}/g) ?? []).sort()

  test('the account pages have every text, with its placeholders', () => {
    const en = flattenMessages(JSON.parse(read('src/core/account-locales/en.json')))
    const ur = flattenMessages(JSON.parse(read('src/core/account-locales/ur.json')))
    assert.deepEqual(Object.keys(ur).sort(), Object.keys(en).sort())
    for (const key of Object.keys(en)) assert.deepEqual(placeholders(ur[key]), placeholders(en[key]), key)
    assert.match(withUrdu(), /ur: flattenMessages\(ur\)/)
  })

  test('every theme has every text', () => {
    for (const theme of readdirSync(join(root, 'themes')).filter((t) =>
      existsSync(join(root, 'themes', t, 'locales')),
    )) {
      const keys = (file: string) =>
        Object.keys(flattenMessages(JSON.parse(read(`themes/${theme}/locales/${file}`)))).sort()
      assert.deepEqual(keys('ur.json'), keys('en.default.json'), theme)
    }
  })
})
