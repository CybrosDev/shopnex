// Embedded pages are loaded with a session token that expires in 60 seconds, so every move to another page asks the
// admin (window.shopnex, from /shopnex/app.js) for a fresh one.
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone

async function open(href) {
  const url = new URL(href, location.href)
  url.searchParams.set('session_token', await window.shopnex.getSessionToken())
  url.searchParams.set('tz', tz)
  location.assign(url)
}

document.addEventListener('click', async (event) => {
  const link = event.target instanceof Element && event.target.closest('a[data-nav], a[data-download]')
  if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey) return
  event.preventDefault()
  if (!link.hasAttribute('data-download')) return open(link.href)
  const response = await window.shopnex.authenticatedFetch(link.href)
  if (!response.ok) return window.shopnex.toast?.(`Download failed (${response.status})`, { isError: true })
  const name = /filename="?([^";]+)"?/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'download'
  const saved = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(await response.blob()),
    download: name,
  })
  saved.click()
  URL.revokeObjectURL(saved.href)
})

document.addEventListener('submit', (event) => {
  const form = event.target
  if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-nav')) return
  event.preventDefault()
  const url = new URL(form.action, location.href)
  for (const [key, value] of new FormData(form)) if (typeof value === 'string') url.searchParams.set(key, value)
  open(url)
})
