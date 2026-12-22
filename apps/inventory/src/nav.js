// Embedded pages are loaded with a session token that expires in 60 seconds, so every move to another page asks the
// admin (window.shopnex, from /shopnex/app.js) for a fresh one. The page's own address keeps `instance`, `shop_id` and
// `embedded`, which the app bridge needs to start. The texts come from the page (data attributes on [data-nav-texts]).
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
const KEEP = ['instance', 'shop_id', 'embedded']

const fail = (key) =>
  window.shopnex
    ?.toast?.(document.querySelector('[data-nav-texts]')?.dataset[key] ?? '', { isError: true })
    ?.catch?.(() => {})

async function open(href) {
  const url = new URL(href, location.href)
  const here = new URLSearchParams(location.search)
  for (const name of KEEP) if (here.has(name)) url.searchParams.set(name, here.get(name))
  try {
    url.searchParams.set('session_token', await window.shopnex.getSessionToken())
  } catch {
    return fail('moveFailed')
  }
  url.searchParams.set('tz', tz)
  // replace, not assign: Back would otherwise return to an address whose token has expired
  location.replace(url)
}

async function download(href) {
  try {
    const response = await window.shopnex.authenticatedFetch(href)
    if (!response.ok) throw new Error(String(response.status))
    const name = /filename="?([^";]+)"?/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'download'
    const saved = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(await response.blob()),
      download: name,
    })
    saved.click()
    setTimeout(() => URL.revokeObjectURL(saved.href), 10_000)
  } catch {
    fail('downloadFailed')
  }
}

document.addEventListener('click', async (event) => {
  const link = event.target instanceof Element && event.target.closest('a[data-nav], a[data-download]')
  if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey) return
  event.preventDefault()
  return link.hasAttribute('data-download') ? download(link.href) : open(link.href)
})

// An action that made something answers the page to open, an import what was wrong with its rows. /shopnex/app.js passes the answer on
document.addEventListener('shopnex:done', (event) => {
  const { open: href, problems } = event.detail ?? {}
  if (problems) document.querySelector('[data-problems]').textContent = problems.join('\n')
  return href && open(href)
})

// A form is sent as JSON, without files: a chosen file is put in the form's text field. `data-file`: the most bytes
document.addEventListener('change', async (event) => {
  const input = event.target
  const file = input instanceof HTMLInputElement && input.hasAttribute('data-file') && input.files[0]
  if (!file) return
  if (file.size > Number(input.dataset.file)) {
    input.value = ''
    return fail('fileTooLarge')
  }
  input.form.querySelector('textarea').value = await file.text()
  // Choosing the same file again, corrected, is a change only when none is chosen now
  input.value = ''
})

document.addEventListener('submit', (event) => {
  const form = event.target
  if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-nav')) return
  event.preventDefault()
  const url = new URL(form.action, location.href)
  for (const [key, value] of new FormData(form)) if (typeof value === 'string') url.searchParams.set(key, value)
  return open(url)
})
