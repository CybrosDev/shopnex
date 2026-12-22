import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'

const source = readFileSync(new URL('../src/nav.js', import.meta.url), 'utf8')
const PAGE =
  'https://inventory.example.com/stock?instance=https%3A%2F%2Fshop.example.com&shop_id=default&embedded=1&session_token=old&tz=x&page=3'

// nav.js in a page with a stub document, location and bridge
function load(opts: { token?: () => Promise<string> } = {}) {
  const handlers: Record<string, (event: unknown) => unknown> = {}
  const calls = { replaced: [] as string[], toasts: [] as unknown[][] }
  class Element {
    constructor(public attrs: Record<string, string> = {}) {}
    closest() {
      return this
    }
    get href() {
      return this.attrs.href!
    }
    hasAttribute(name: string) {
      return name in this.attrs
    }
  }
  class HTMLFormElement extends Element {
    action = ''
    fields: [string, string][] = []
  }
  class HTMLInputElement extends Element {}
  class FormData {
    constructor(private form: HTMLFormElement) {}
    [Symbol.iterator]() {
      return this.form.fields[Symbol.iterator]()
    }
  }
  const location = {
    href: PAGE,
    search: new URL(PAGE).search,
    replace: (url: URL) => calls.replaced.push(String(url)),
  }
  const window = {
    shopnex: {
      getSessionToken: opts.token ?? (async () => 'fresh'),
      authenticatedFetch: async () => new Response('x', { status: 500 }),
      toast: async (...args: unknown[]) => void calls.toasts.push(args),
    },
  }
  const document = {
    addEventListener: (type: string, fn: (event: unknown) => unknown) => void (handlers[type] = fn),
    querySelector: () => ({ dataset: { downloadFailed: 'Download failed', moveFailed: 'Could not open the page' } }),
  }
  runInNewContext(source, {
    document,
    location,
    window,
    Element,
    HTMLFormElement,
    HTMLInputElement,
    FormData,
    URL,
    URLSearchParams,
    setTimeout,
  })
  return { handlers, calls, Element, HTMLFormElement, HTMLInputElement }
}

const params = (url: string) => Object.fromEntries(new URL(url).searchParams)

test('a link keeps the instance and takes a fresh token', async () => {
  const { handlers, calls, Element } = load()
  const target = new Element({ href: 'https://inventory.example.com/stock/v1?q=mug', 'data-nav': '' })
  await handlers.click!({ target, defaultPrevented: false, preventDefault() {} })
  assert.equal(calls.replaced.length, 1)
  const url = new URL(calls.replaced[0]!)
  assert.equal(url.pathname, '/stock/v1')
  assert.deepEqual(params(calls.replaced[0]!), {
    q: 'mug',
    instance: 'https://shop.example.com',
    shop_id: 'default',
    embedded: '1',
    session_token: 'fresh',
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
})

test('a form keeps the instance and sends its fields', async () => {
  const { handlers, calls, HTMLFormElement } = load()
  const form = new HTMLFormElement({ 'data-nav': '' })
  form.action = 'https://inventory.example.com/stock'
  form.fields = [['search', 'blue shirt']]
  await handlers.submit!({ target: form, preventDefault() {} })
  assert.deepEqual(params(calls.replaced[0]!), {
    search: 'blue shirt',
    instance: 'https://shop.example.com',
    shop_id: 'default',
    embedded: '1',
    session_token: 'fresh',
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
})

test('a token that cannot be had shows an error toast and stays on the page', async () => {
  const { handlers, calls, Element } = load({ token: async () => Promise.reject(new Error('no admin')) })
  await handlers.click!({
    target: new Element({ href: 'https://inventory.example.com/', 'data-nav': '' }),
    defaultPrevented: false,
    preventDefault() {},
  })
  assert.deepEqual(calls.replaced, [])
  assert.deepEqual(JSON.parse(JSON.stringify(calls.toasts)), [['Could not open the page', { isError: true }]])
})

test('a failed download shows an error toast', async () => {
  const { handlers, calls, Element } = load()
  await handlers.click!({
    target: new Element({ href: 'https://inventory.example.com/x.csv', 'data-download': '' }),
    defaultPrevented: false,
    preventDefault() {},
  })
  assert.deepEqual(JSON.parse(JSON.stringify(calls.toasts)), [['Download failed', { isError: true }]])
})

test('an action that answers a page to open moves to it', async () => {
  const { handlers, calls } = load()
  await handlers['shopnex:done']!({ detail: {} })
  assert.deepEqual(calls.replaced, [])
  await handlers['shopnex:done']!({ detail: { open: '/purchase-orders/1' } })
  assert.equal(new URL(calls.replaced[0]!).pathname, '/purchase-orders/1')
})

test('a chosen file goes into the text field, unless it is too large', async () => {
  const { handlers, calls, HTMLInputElement } = load()
  const textarea = { value: '' }
  const input = new HTMLInputElement({ 'data-file': '10' })
  Object.assign(input, { dataset: { file: '10' }, value: 'x', form: { querySelector: () => textarea } })
  const choose = (size: number) =>
    handlers.change!({ target: Object.assign(input, { files: [{ size, text: async () => 'SKU,Cost' }] }) })
  await choose(11)
  assert.deepEqual([textarea.value, calls.toasts.length], ['', 1])
  Object.assign(input, { value: 'x' })
  await choose(10)
  // Cleared, so that the same file can be chosen again
  assert.deepEqual([textarea.value, (input as unknown as { value: string }).value], ['SKU,Cost', ''])
})
