# Expense Planner: setup (installable app + cloud sync with Supabase)

Files: `index.html` (the app), `sync.js` (cloud sync), `schema.sql` (database tables + security),
`supabase-config.js` (your project keys), `sw.js` + `manifest.webmanifest` + `icons/` (installable/offline).

The app works with no setup at all (data stays on each device). Do steps 1-3 for sync, step 4 to put it on your phone.

## 1. Create the Supabase project (free plan, ~5 min)
1. https://supabase.com -> **Start your project** -> sign in (GitHub or email).
2. **New project**: pick an organization, name it `expense-planner`, set a **database password** (save it somewhere), choose a region near you (e.g. Mumbai), plan **Free** -> **Create new project**. Wait ~2 minutes.

## 2. Create the tables
1. Left menu -> **SQL Editor** -> **New query**.
2. Open `schema.sql` from this folder, copy everything, paste it in, click **Run**. You should see "Success. No rows returned".
3. Check: **Table Editor** now lists `chit_funds`, `fixed_spends`, `salary_history`, `expenses`.

The script also switches on row-level security, so each user can only see their own rows.

## 3. Sign-in settings and keys
1. **Authentication -> Sign In / Providers -> Email**: make sure it is enabled. For a personal app, turn **Confirm email** OFF so you can sign in immediately (leave it on if you want email confirmation; the app then asks you to confirm before signing in).
2. **Project Settings (gear) -> API** (or **API Keys**): copy the **Project URL** and the **anon / publishable** key.
3. Paste them into `supabase-config.js`:
   ```js
   export const supabaseConfig = {
     url: "https://abcdxyz.supabase.co",
     anonKey: "eyJ...",
   };
   ```
   The anon key is meant to be public. **Never** paste the `service_role` / secret key.

## 4. Host it (needs HTTPS, otherwise it can't be installed on a phone)
Any static host works. For GitHub Pages: push this folder to a repo -> Settings -> Pages -> deploy from `main` / root.
For Netlify / Cloudflare Pages: drag-and-drop the folder.

If you kept email confirmation on: **Authentication -> URL Configuration** -> set **Site URL** to your hosted address.

## 5. Install and sign in
- **Android (Chrome):** open the site -> menu -> *Install app*.
- **iPhone (Safari):** open the site -> Share -> *Add to Home Screen*.
- **Laptop (Chrome/Edge):** install icon in the address bar.

Press **Sync** -> *Create account* on one device, *Sign in* with the same email on the other.
On a device that already has data, the first sign-in asks: **merge both**, **use cloud**, or **use this device**.

## How sync behaves
- Offline-first: every change is saved on the device immediately and pushed when you are online. Other devices pick it up within seconds (live), or when you reopen the app.
- Sync is per row (one chit, one spend, ...). Edits to different rows on two devices are both kept. If the *same* row is edited on both while offline, the one that syncs last wins.
- Deletes are soft deletes in the database (`deleted_at`), so other devices learn about them.
- Supabase **free projects pause after about 1 week without activity**. If sync shows an error after a long break, open the Supabase dashboard and click **Restore project**. Your data is kept.
- Use **Backup (download)** now and then. It's your safety net.
- After you deploy a new version, the installed app updates on the *second* open. Bump `VERSION` in `sw.js` when you change files.

## Troubleshooting
| Message | Fix |
|---|---|
| `Invalid login credentials` | Wrong email/password, or the account isn't confirmed yet |
| `relation "public.chit_funds" does not exist` / `permission denied` | Run `schema.sql` (step 2) |
| `Invalid API key` | Re-copy URL and anon key into `supabase-config.js` |
| Stays on "Offline" | Check internet; if the project was idle a week, restore it in the dashboard |
