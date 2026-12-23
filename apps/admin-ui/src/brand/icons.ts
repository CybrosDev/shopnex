import appleTouchIcon from './assets/apple-touch-icon.png?url&no-inline'
import faviconPng from './assets/favicon-32.png?url&no-inline'
import faviconSvg from './assets/favicon.svg?url&no-inline'

/** The tab and home screen icons, linked on every page */
export const iconLinks = [
  { rel: 'icon', type: 'image/svg+xml', href: faviconSvg },
  { rel: 'icon', type: 'image/png', sizes: '32x32', href: faviconPng },
  { rel: 'apple-touch-icon', href: appleTouchIcon },
]
