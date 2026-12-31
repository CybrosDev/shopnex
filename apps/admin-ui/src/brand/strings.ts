// The places where the admin says "ShopNex" to the person using it and means this product. vite-plugin.ts replaces each
// `from` with its `to`, and the build fails when one is no longer in its file (an upstream merge reworded it).
// Not here on purpose: the update notice, the ShopNex marketplace, and ShopNex as a CSV format or an import source.
// Paths are relative to src/.
export const strings: { file: string; from: string; to: string }[] = [
  { file: 'routes/__root.tsx', from: "title: 'ShopNex Admin'", to: "title: 'GetStore admin'" },
  // Every page has this link, hosted checkout too
  {
    file: 'routes/__root.tsx',
    from: "[{ rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }]",
    to: 'iconLinks',
  },
  // Worded like getstore.pk, where people come from
  { file: 'screens/auth/login-form.tsx', from: 'Login to your account', to: 'Welcome back' },
  {
    file: 'screens/auth/login-form.tsx',
    from: 'Enter your email below to login to your account',
    to: 'Log in to manage your store.',
  },
  // The link preview of a shared demo login
  {
    file: 'routes/admin/login.tsx',
    from: 'ShopNex live demo: open-source Shopify alternative',
    to: "GetStore.pk live demo: Pakistan\\'s store builder",
  },
  {
    file: 'routes/admin/login.tsx',
    from: 'Try the ShopNex admin with a shared demo login. Products, orders, checkout and apps, self-hosted and MIT licensed.',
    to: 'Try the GetStore admin with a shared demo login. Products, orders, checkout and apps in one place.',
  },
  { file: 'routes/admin/login.tsx', from: "content: 'ShopNex' }", to: "content: 'GetStore.pk' }" },
  { file: 'routes/admin/login.tsx', from: 'https://shopnex.ai/og.png', to: 'https://getstore.pk/assets/og-image.png' },
  { file: 'components/admin/app-sidebar.tsx', from: "'ShopNex Admin'", to: "'GetStore admin'" },
  { file: 'screens/setup/setup-form.tsx', from: 'Welcome to ShopNex', to: 'Welcome to GetStore' },
  {
    file: 'screens/settings/payment-methods-card.tsx',
    from: 'happen outside ShopNex.',
    to: 'happen outside GetStore.',
  },
  // Can be the platform's bucket, see modules/files/src/getstore/default-storage.ts
  { file: 'screens/settings/storage-card.tsx', from: 'This server’s disk', to: 'Default storage' },
  {
    file: 'screens/settings/storage-card.tsx',
    from: 'New uploads go to this server’s disk',
    to: 'New uploads go to the default storage',
  },
  {
    file: 'screens/settings/storage-card.tsx',
    from: 'Simple, and fine for one server. Back up the files folder along with the database.',
    to: 'Nothing to set up. GetStore keeps your files for you.',
  },
  { file: 'screens/settings/webhooks-card.tsx', from: 'ShopNex POSTs a signed', to: 'GetStore POSTs a signed' },
  {
    file: 'screens/products/import-products.tsx',
    from: 'Bring products into ShopNex',
    to: 'Bring products into GetStore',
  },
  {
    file: 'screens/products/export-products.tsx',
    from: 'Download your ShopNex catalog',
    to: 'Download your GetStore catalog',
  },
  { file: 'screens/apps/app-registry-card.tsx', from: 'for this ShopNex install', to: 'for this GetStore install' },
  {
    file: 'screens/apps/app-registry-card.tsx',
    from: 'ShopNex keeps the public half',
    to: 'GetStore keeps the public half',
  },
  {
    file: 'screens/online-store/themes/current-theme.tsx',
    from: 'added when ShopNex can reach',
    to: 'added when GetStore can reach',
  },
  {
    file: 'screens/online-store/themes/[id]/preview-frame.tsx',
    from: 'connected to this ShopNex (',
    to: 'connected to this GetStore (',
  },
  // The API has this permission but upstream's list leaves it out, so no app could be given it
  {
    file: 'lib/scopes.ts',
    from: "  { key: 'orders', label: 'Orders',",
    to: "  { key: 'publications', label: 'Publications', hint: 'What is published on each sales channel' },\n  { key: 'orders', label: 'Orders',",
  },
  // Urdu and right-to-left checkout (rtl.tsx)
  { file: 'lib/languages.ts', from: "  'hi',\n]", to: "  'hi',\n  'ur',\n]" },
  {
    file: 'screens/checkout/i18n.ts',
    from: "import fr from './locales/fr.json'",
    to: "import fr from './locales/fr.json'\nimport ur from './locales/ur.json'",
  },
  {
    file: 'screens/checkout/i18n.ts',
    from: '  es: flattenMessages(es),',
    to: '  es: flattenMessages(es),\n  ur: flattenMessages(ur),',
  },
  {
    file: 'routes/__root.tsx',
    from: "import '../styles.css'",
    to: "import '../styles.css'\nimport { iconLinks } from '@/brand/icons'\nimport { usePageDirection } from '@/brand/rtl'",
  },
  { file: 'routes/__root.tsx', from: '<html lang="en"', to: '<html lang="en" {...usePageDirection()}' },
  {
    file: 'routes/checkout/$token.tsx',
    from: "import { checkoutText } from '@/screens/checkout/i18n'",
    to: "import { checkoutText } from '@/screens/checkout/i18n'\nimport { checkoutLinks } from '@/brand/rtl'",
  },
  {
    file: 'routes/checkout/$token.tsx',
    from: '  head: ({ loaderData }) => ({',
    to: '  head: ({ loaderData }) => ({\n    links: checkoutLinks(loaderData?.language),',
  },
  // The merchant's fonts have no Arabic script. Only a right-to-left checkout loads this one (rtl.tsx)
  {
    file: 'screens/checkout/branding.ts',
    from: "`'${body}', system-ui, sans-serif`",
    to: "`'${body}', 'Noto Naskh Arabic', system-ui, sans-serif`",
  },
  {
    file: 'screens/checkout/checkout-page.tsx',
    from: "'${branding.headingFont}',system-ui",
    to: "'${branding.headingFont}','Noto Naskh Arabic',system-ui",
  },
]
