// Turns a rendered page in a right-to-left language around. Themes write <html lang="…"> and know nothing about direction.
import { API_BASE_PATH, LANGUAGE_HEADER } from '@shopnex/storefront-sdk'
import { mirrorCss } from './mirror-css'

const RTL_LANGUAGE = /^(?:ar|ckb|dv|fa|he|ps|sd|ug|ur|yi)(?:-|$)/i
export const isRtl = (language: string) => RTL_LANGUAGE.test(language)

// The icons that point sideways, by their drawing: themes draw them inline, with no name left in the page
const SIDEWAYS_ICONS = [
  'M20 12H4M10 6l-6 6 6 6', // hydrogen, shopco: arrow-left
  'M4 12h16M14 6l6 6-6 6', // hydrogen, shopco: arrow-right
  'M9 6l6 6-6 6', // shopco: chevron-right
  'M7 16l-4-4m0 0l4-4m-4 4h18', // storeplate: arrow-left
  'M17 8l4 4m0 0l-4 4m4-4H3', // storeplate: arrow-right
]
// Drawn as background pictures
const BOOTSTRAP_ARROWS = ['.carousel-control-prev-icon', '.carousel-control-next-icon']

// The cart's calls from the browser (@shopnex/storefront-sdk/cart) don't say which language the shopper reads, so the cart,
// and then the hosted checkout, would be in the shop's own. Remove this when upstream's cart sends the header itself.
const CART_LANGUAGE = `<script>{
const send = window.fetch
const api = (document.querySelector('meta[name="shopnex-url"]')?.content ?? '').replace(/\\/$/, '') + '${API_BASE_PATH}/storefront/'
window.fetch = (input, init) => {
  if (typeof input !== 'string' || !input.startsWith(api)) return send(input, init)
  const headers = new Headers(init?.headers)
  headers.set('${LANGUAGE_HEADER}', document.documentElement.lang)
  return send(input, { ...init, headers })
}
}</script>`

const HEAD = `
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Naskh+Arabic:wght@400..700&amp;display=swap">
<style>
/* Letters of the Arabic script join: space between them breaks words */
[dir=rtl] *{letter-spacing:0!important}
/* What a shopper typed reads in its own direction: an email, "1 Main St" */
[dir=rtl] :is(address,input:is([type=email],[type=tel],[type=url],[type=text],[type=search],:not([type])),textarea){unicode-bidi:plaintext;text-align:right}
${[...SIDEWAYS_ICONS.map((d) => `svg:has(>path[d="${d}"])`), ...BOOTSTRAP_ARROWS].join(',')}{transform:scaleX(-1)}
/* A long Latin name keeps its beginning when cut */
[dir=rtl] .truncate{unicode-bidi:plaintext}
</style>
${CART_LANGUAGE}
`

/** The page laid out right to left, or null when its language isn't written that way */
export function rtlPage(html: string) {
  const root = /<html lang="([^"]*)"/.exec(html)
  if (!root || !isRtl(root[1]!)) return null
  return (
    html
      .replace(root[0], () => `${root[0]} dir="rtl"`)
      // The theme's stylesheets come back mirrored (middleware.ts)
      .replace(/(\/shopnex\/assets\/[^"'?\s]+\.css)(?:\?([^"'\s]*))?(?=["'])/g, (_, path: string, query?: string) =>
        query ? `${path}?${query}&amp;dir=rtl` : `${path}?dir=rtl`,
      )
      .replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/g, (_, open: string, css: string, close: string) =>
        [open, mirrorCss(css), close].join(''),
      )
      // Shopco's carousel scrolls by pixels, left for the previous card: the other way around here
      .replace(/\bdata-carousel-(prev|next)\b/g, (_, to: string) => `data-carousel-${to === 'prev' ? 'next' : 'prev'}`)
      .replace('</head>', () => `${HEAD}</head>`)
  )
}
