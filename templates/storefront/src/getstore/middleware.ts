// Right-to-left pages (Urdu…): the page and the theme's stylesheets, after the storefront has answered. Every other answer
// goes through untouched. Added by integration.mjs.
import { defineMiddleware } from 'astro:middleware'
import { mirrorCss } from './mirror-css'
import { rtlPage } from './rtl-page'

function withBody(body: string, response: Response) {
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}

export const onRequest = defineMiddleware(async (context, next) => {
  const response = await next()
  if (!response.ok && response.status !== 404) return response
  const type = response.headers.get('content-type') ?? ''
  if (type.startsWith('text/css') && context.url.searchParams.get('dir') === 'rtl')
    return withBody(mirrorCss(await response.text()), response)
  if (!type.startsWith('text/html') || !response.body) return response
  const html = rtlPage(await response.clone().text())
  return html === null ? response : withBody(html, response)
})
