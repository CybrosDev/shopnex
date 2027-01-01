# GetStore hooks

Every upstream file we changed, and why. Read this when you merge upstream: after the merge each hook must still be there
and still do what it says, also in files that merged without a conflict. The rules for hooks are in `AGENTS.md`.

- `apps/admin-ui/src/routes/admin/route.tsx`: Links our stylesheet, so it loads on admin pages only (a `?url` import and a `links` entry); opens the forgotten password and two-factor pages to signed-out visitors; keeps the owner of a new shop on the welcome page until it is done; hides View store and shows a notice until the shop's address is in DNS
- `apps/admin-ui/src/screens/auth/login-form.tsx`: Adds the Forgot password link; sends people with two-factor login on to the code page
- `apps/admin-ui/src/components/admin/app-sidebar.tsx`: Adds the My profile link to the user menu (an import and a menu item)
- `apps/admin-ui/src/routes/admin/settings/ai.tsx`: Shows our card for connecting an AI assistant in place of upstream's (an import and the element)
- `apps/admin-ui/src/routeTree.gen.ts`: Generated: lists our own routes. On a merge conflict, regenerate it (`pnpm dev:app`)
- `modules/auth/src/index.ts`: Turns on signing out every device when a password is reset; adds two-factor login (its plugin, two tables and a call on password reset)
- `modules/auth/package.json`: Exports our two-factor client; adds the `two-factor-off` command
- `modules/db/src/index.ts`: Adds our own tables after the migrations (an import and one call), from `src/getstore/tables.ts`
- `modules/db/src/migrate-db.ts`: Adds our own tables to the new database, so `shopnex migrate-db` can copy them (an import and one call)
- `apps/admin-ui/package.json`, `pnpm-lock.yaml`: Adds `uqr`, which draws the two-factor QR code
- `modules/email/src/index.ts`: Exports our platform email, `src/getstore/platform-email.ts`
- `modules/files/src/storage.ts`: Puts the platform's bucket in the disk's place for shops without their own, from `src/getstore/default-storage.ts` (an import and a call around `localDisk`)
- `modules/files/src/index.ts`: Exports reading from that bucket
- `modules/api/src/app.ts`: Serves files that are in that bucket (an import and one call in the files route)
- `apps/admin-ui/src/screens/setup/welcome-wizard.tsx`: Lets the owner choose the store address (an import, a hook call, the save and the field); starts with an empty shop name; adds a sign out button; goes on to the page the owner came for
- `apps/admin-ui/src/screens/platform/platform-dashboard.tsx`: Lets a super admin change a shop's address and shows which wait for DNS (an import and a column)
- `modules/tenancy/src/resolve.ts`: Opens the shop at an address it had before (an import and one lookup)
- `modules/tenancy/package.json`: Exports our store address code, `src/getstore/shop-address.ts` and its contract
- `apps/admin-ui/vite.config.ts`: Adds our plugin, which swaps the logo and product name (an import and a plugin entry)
- `templates/storefront/astro.config.mjs`: Adds our integration: right-to-left pages and Urdu account text (an import and an `integrations` entry)
- `modules/api/src/router.ts`: Mounts our adjust-stock route, used by the Inventory app and the mobile app (an import and a router entry)
- `e2e/tests/tenant-isolation.test.ts`: Lists our adjust-stock route, which our own test covers (an entry in `PENDING`)
- `.github/workflows/upgrade.yaml`: Runs our upgrade test script, which starts from the upstream release our `main` is on (the `run` line)
- `packages/app/src/admin-api.gen.ts`: Generated: lists our own API routes. On a merge conflict, regenerate it (`pnpm --filter @shopnex/app generate`)
