# Note Vault

Log currency notes by serial number, grade their rarity, and keep the ledger.

- **Log a note** in about five seconds: denomination, serial, mila (received) or diya (spent), optional tag.
- **Rarity engine**: all-same digits, palindromes, ascending/descending runs, 1947, 2007, any four-digit year, repeated pairs. Grades: Common, Clean, Rare, Mythic, with the reason spelled out.
- **Repeat detection**: a serial logged twice shows as a returning note with its timeline, first-seen date and gap in days.
- **Vault**: total value handled, count per denomination, notes logged, rarest note, oldest note still in hand, current streak.
- **Note card**: export a 1080x1920 story image with the serial, grade, date and handle.

Static site, no build step, no framework, no CDN. Data lives in IndexedDB in the browser; the storage layer is behind an adapter so a Supabase sync can be added later.

Live: https://quimovzx-dev.github.io/notevault/
