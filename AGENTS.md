# Instructions for agents

This repo (`CybrosDev/shopnex`) is a fork of `shopnex-ai/shopnex`. We ship it as **GetStore**, with our own design, and
keep merging new features from upstream.

## Override, never modify

Do not edit upstream's CSS classes, components or other existing files to change how something looks. Put our change in
a new file that overrides it. Every line we change in an upstream file is a merge conflict waiting to happen.

An upstream file is any file that exists on `shopnex-ai/shopnex` `main`. Our files are the ones only we have.

- **All admin branding lives in `apps/admin-ui/src/brand/`** (images and fonts in its
  `assets/`). Not in `public/`: in production `deploy/Caddyfile` sends the admin only a few paths, and the build puts
  imported files under one of them, `/assets/`.
- **Colors, shadows, fonts:** redefine the existing CSS variables in our stylesheet. Use the same names
  (`--primary`, `--sidebar`, …); do not add a second set.
- **Component looks:** target the attributes the components already render (`data-slot`, `data-sidebar`, `data-active`,
  `data-variant`, `data-size`). Do not add classes to their JSX, and do not select on Tailwind class names unless
  there is no attribute to use.
- **Logo and product name:** swap them at build time from `src/brand/`. Do not edit the files that show them.
- **Never copy an upstream component** to restyle it. The copy stops getting upstream's fixes. The logo module is the
  only one we replace.
- **Our own features** go in new files, connected through a hook as small as possible.

### Hooks

A hook is the one line in an upstream file that loads our code. Mark it with a `GetStore hook` comment. These are the
only ones allowed:

| File                                                        | What it does                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/admin-ui/src/routes/admin/route.tsx`                  | Links our stylesheet, so it loads on admin pages only (a `?url` import and a `links` entry); opens the forgotten password and two-factor pages to signed-out visitors; keeps the owner of a new shop on the welcome page until it is done; hides View store and shows a notice until the shop's address is in DNS |
| `apps/admin-ui/src/screens/auth/login-form.tsx`             | Adds the Forgot password link; sends people with two-factor login on to the code page                                                                                                                                                                                                                             |
| `apps/admin-ui/src/components/admin/app-sidebar.tsx`        | Adds the My profile link to the user menu (an import and a menu item)                                                                                                                                                                                                                                             |
| `apps/admin-ui/src/routes/admin/settings/ai.tsx`            | Shows our card for connecting an AI assistant in place of upstream's (an import and the element)                                                                                                                                                                                                                  |
| `apps/admin-ui/src/routeTree.gen.ts`                        | Generated: lists our own routes. On a merge conflict, regenerate it (`pnpm dev:app`)                                                                                                                                                                                                                              |
| `modules/auth/src/index.ts`                                 | Turns on signing out every device when a password is reset; adds two-factor login (its plugin, two tables and a call on password reset)                                                                                                                                                                           |
| `modules/auth/package.json`                                 | Exports our two-factor client; adds the `two-factor-off` command                                                                                                                                                                                                                                                  |
| `modules/db/src/index.ts`                                   | Adds our own tables after the migrations (an import and one call), from `src/getstore/tables.ts`                                                                                                                                                                                                                  |
| `modules/db/src/migrate-db.ts`                              | Adds our own tables to the new database, so `shopnex migrate-db` can copy them (an import and one call)                                                                                                                                                                                                           |
| `apps/admin-ui/package.json`, `pnpm-lock.yaml`              | Adds `uqr`, which draws the two-factor QR code                                                                                                                                                                                                                                                                    |
| `modules/email/src/index.ts`                                | Exports our platform email, `src/getstore/platform-email.ts`                                                                                                                                                                                                                                                      |
| `apps/admin-ui/src/screens/setup/welcome-wizard.tsx`        | Lets the owner choose the store address (an import, a hook call, the save and the field); starts with an empty shop name; adds a sign out button; goes on to the page the owner came for                                                                                                                          |
| `apps/admin-ui/src/screens/platform/platform-dashboard.tsx` | Lets a super admin change a shop's address and shows which wait for DNS (an import and a column)                                                                                                                                                                                                                  |
| `modules/tenancy/src/resolve.ts`                            | Opens the shop at an address it had before (an import and one lookup)                                                                                                                                                                                                                                             |
| `modules/tenancy/package.json`                              | Exports our store address code, `src/getstore/shop-address.ts` and its contract                                                                                                                                                                                                                                   |
| `apps/admin-ui/vite.config.ts`                              | Adds our plugin, which swaps the logo and product name (an import and a plugin entry)                                                                                                                                                                                                                             |
| `templates/storefront/astro.config.mjs`                     | Adds our integration: right-to-left pages and Urdu account text (an import and an `integrations` entry)                                                                                                                                                                                                           |
| `modules/api/src/router.ts`                                 | Mounts our adjust-stock route, used by the Inventory app (an import and a router entry)                                                                                                                                                                                                                           |
| `e2e/tests/tenant-isolation.test.ts`                        | Lists our adjust-stock route, which our own test covers (an entry in `PENDING`)                                                                                                                                                                                                                                   |
| `.github/workflows/upgrade.yaml`                            | Runs our upgrade test script, which starts from the upstream release our `main` is on (the `run` line)                                                                                                                                                                                                            |

If something cannot be done without another change to an upstream file, stop and ask. If the answer is yes, add the hook
to this table in the same commit.

The stylesheet is a link and not a plain CSS import: Vite merges plain imports into the one file that hosted checkout
loads too.

### Database changes

Never add to `modules/db/migrations`: Drizzle applies only migrations newer than the last one applied, so an upstream
migration made before ours but merged after it would be skipped without an error. Add SQL that is safe to repeat to
`modules/db/src/getstore/tables.ts`, with names that start with `getstore_`.

`modules/auth/src/getstore/two-factor.ts` has a copy of upstream's `user` table with our column. When upstream adds a
column to that table, a test fails until the copy has it too.

### Store addresses

`modules/tenancy/src/getstore/`. The owner of a new shop chooses `<slug>.ROOT_DOMAIN` once, and cannot use the admin before
that unless they also work in another shop; shops older than the feature keep theirs, and only a super admin changes an
address after that. An address a shop had keeps opening it. When we give a service of ours a host under `getstore.pk`, add
its name to `RESERVED` in `shop-address.contract.ts`.

A super admin adds each address to Cloudflare by hand, as a Proxied record: Traefik has no certificate of its own for these
hosts. The Platform page marks the shops that wait for one.

### Right-to-left languages

Urdu is ours; upstream has no right-to-left language. Both parts only touch pages in such a language.

- **Storefront:** `templates/storefront/src/getstore/`. It sets `dir="rtl"` and mirrors the theme's own stylesheets as they
  are served. Do not write right-to-left styles per theme.
- **Hosted checkout:** `rtl.tsx`, `checkout-rtl.css` and the last entries of `strings.ts` in `apps/admin-ui/src/brand/`.
- **Text:** a `ur.json` next to each upstream locale file. When a merge adds keys to the English one, add them to `ur.json`
  too: the tests fail until you do.

### CSS that wins

- Keep override rules outside any `@layer`. Tailwind's utilities are layered, so ours win without `!important`.
- The exception is an upstream utility ending in `!` (such as `size-8!`). Important rules reverse the layer order, so
  override it with an `!important` rule inside `@layer theme`, with a comment naming the utility.
- Set variables on `html:root` and `html.dark`, so they win whatever order the stylesheets load in.

### Leave alone

- Hosted checkout, the unsubscribe page and storefront themes: they carry the merchant's look, not ours.
- Technical names: `@shopnex/*` packages, `create-shopnex`, environment variables, headers, routes, database names.
- `LICENSE` and upstream's copyright notice.

## Inventory app

Our stock ledger app is a service of its own in `CybrosDev/getstore-inventory`. All it needs from this repo is the
adjust-stock route, `modules/api/src/getstore/adjust-stock.ts`: keep it working when merging upstream.

## Design

The design system is <https://claude.ai/artifact/63GQXo3br9d5TtPT18ELY3>. Read its `project/README.md` before any visual
work, and take values from its `project/tokens.json`.

## Before you finish

List every upstream file you touched. It should show only the hooks above:

```sh
git fetch https://github.com/shopnex-ai/shopnex.git main
git diff --diff-filter=MDR --stat "$(git merge-base HEAD FETCH_HEAD)" -- .
```

Open pull requests on our repo: `gh pr create --repo CybrosDev/shopnex`. In a fork, `gh` may pick upstream otherwise.
