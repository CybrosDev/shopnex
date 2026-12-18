// Right-to-left checkout (Urdu…). vite-plugin.ts puts these two into upstream's pages, see strings.ts.
import { useMatch } from '@tanstack/react-router'
import type { ComponentProps } from 'react'
import checkoutRtlCss from './checkout-rtl.css?url'

const isRtl = (language: string) => /^(?:ar|ckb|dv|fa|he|ps|sd|ug|ur|yi)(?:-|$)/i.test(language)

/** Extra attributes for <html>: none, except on a checkout in a right-to-left language */
export function usePageDirection(): ComponentProps<'html'> {
  const checkout = useMatch({ from: '/checkout/$token', shouldThrow: false })
  const language = checkout?.loaderData?.language
  return language && isRtl(language) ? { lang: language, dir: 'rtl' } : {}
}

/** The stylesheets of a checkout in this language, for its route's `links` */
export const checkoutLinks = (language?: string) =>
  language && isRtl(language)
    ? [
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=Noto+Naskh+Arabic:wght@400..700&display=swap',
        },
        { rel: 'stylesheet', href: checkoutRtlCss },
      ]
    : []
