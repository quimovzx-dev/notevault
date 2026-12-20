# Note Vault

A currency note ledger. Log a note by denomination and serial in a few seconds, get its rarity graded, and keep the vault.

Static site, no build step, no framework, no CDN. Plain HTML, CSS and JS.

Live: https://notevaultie.vercel.app/

Mirror: https://quimovzx-dev.github.io/notevault/ (GitHub Pages, same files, kept as a backup)

## What it does

- **Log**: denomination, serial, MILA (received) or DIYA (spent), optional tag. About five seconds per note.
- **Rarity**: grades on the trailing six digits only: all-same, palindrome, ascending or descending runs, 1947, 2007, repeated pairs, any four-digit year. Common, Clean, Rare, Mythic, each with a written reason.
- **Repeat detection**: the same serial logged twice is matched and shown on a timeline with first seen and the gap.
- **Vault**: total value, per-denomination split, count, rarest note, oldest still in hand, streak.
- **Note card**: a 1080 × 1920 story card as a PNG.
- **Report**: print view and CSV export. Settings also export the whole vault as JSON.
- **Birth year**: optional; a serial containing it grades at least Rare.

## Files

```
index.html          screens and markup
styles.css          currency paper theme
app.js              storage, rarity engine, stats, UI, card renderer
config.js           Supabase URL + anon key (blank = local only)
cloud.js            auth and REST transport, plain fetch
supabase/schema.sql tables, RLS policies, first-user admin trigger
```

Notes live in IndexedDB first. The UI never touches storage directly: `NoteStore` owns IndexedDB, `Sync` owns the push/pull seam, so the app keeps working signed out or offline and shows a quiet local-only state.

## Turning sync on

1. Supabase → SQL Editor → paste `supabase/schema.sql` → Run. Safe to run twice.
   Then set the owner with the one-line update at the bottom of that file.
2. Supabase → Project Settings → API → copy the **publishable** key into `config.js`.
3. Supabase → Authentication → URL Configuration → put the site URL in the redirect allow list, so the magic link comes back to the app. Both the Vercel URL and the Pages URL belong there.

There is no service_role key and no secret key in this site. Row level security does the gating: a signed-in user can read and write only their own notes and profile, and nobody else's. No delete policy exists for anyone.

The owner is an explicit allowlist, not whoever signs up first. One row in `public.app_config` holds one email address, and the read policies ask a security definer function whether the signed-in user's email matches it. Set it once, after the account exists:

```sql
update public.app_config set owner_email = 'owner@example.com' where id = 1;
```

Until that runs, nobody is the owner. The allowlist table itself cannot be read or written through the API by anyone.

## Local run

Any static server, for example:

```
python3 -m http.server 8000
```

Opening `index.html` straight from disk works too, except that magic-link sign-in needs a real origin.
