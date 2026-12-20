'use strict';
/* ============================================================
   NOTE VAULT — connection config
   ------------------------------------------------------------
   Drop the anon public key in and the cloud layer switches on.
   Nothing else in the app needs to change.
   The anon key is safe to publish: row level security does the
   gating, and there is no service_role key anywhere in this site.
   ============================================================ */

const NV_CONFIG = {
  SUPABASE_URL: 'https://zuvaohlbqjjkueyehsky.supabase.co',
  SUPABASE_ANON_KEY: '',            // <-- paste the anon public key here
  AUTH_REDIRECT: '',                // blank = current page
  TABLES: { notes: 'notes', profiles: 'profiles' }
};
