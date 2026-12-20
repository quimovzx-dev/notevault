# Note Vault

A currency note ledger. Log a note by denomination and serial in a few seconds, get its rarity graded, and keep the vault.

Static site, no build step, no framework, no CDN. Plain HTML, CSS and JS.

Live: https://quimovzx-dev.github.io/notevault/

## What it does

- **Log** — denomination, serial, MILA (received) or DIYA (spent), optional tag. About five seconds per note.
- **Rarity** — grades on the trailing six digits only: all-same, palindrome, ascending or descending runs, 1947, 2007, repeated pairs, any four-digit year. Common, Clean, Rare, Mythic, each with a written reason.
- **Repeat detection** — the same serial logged twice is matched and shown on a timeline with first seen and the gap.
- **Vault** — total value, per-denomination split, count, rarest note, oldest still in hand, streak.
- **Note card** — a 1080 × 1920 story card as a PNG.
- **Report** — print view and CSV export. Settings also export the whole vault as JSON.
- **Birth year** — optional; a serial containing it grades at least Rare.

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
2. Supabase → Project Settings → API → copy the **anon public** key into `config.js`.
3. Supabase → Authentication → URL Configuration → set Site URL to the Pages URL and add it to the redirect allow list, so the magic link comes back to the app.

There is no service_role key in this site. Row level security does the gating: a signed-in user can read and write only their own notes and profile, and a profile with `is_admin` can read everything. No delete policy exists for anyone.

The first profile ever created becomes the admin, via a trigger on `auth.users`. To promote an existing account instead, run the one-line `update` at the bottom of `schema.sql`.

## Local run

Any static server, for example:

```
python3 -m http.server 8000
```

Opening `index.html` straight from disk works too, except that magic-link sign-in needs a real origin.
