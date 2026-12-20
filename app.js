'use strict';
/* ============================================================
   NOTE VAULT — local-first currency note ledger
   ------------------------------------------------------------
   Layers, top to bottom:
     1. NoteStore  — IndexedDB adapter (the only place that touches storage)
     2. Sync       — no-op seam; a Supabase adapter drops in here later
     3. domain     — rarity engine, stats, repeat detection (pure functions)
     4. ui         — screens, animations, card renderer
   The UI never touches IndexedDB directly, so swapping in a remote
   source later means implementing Sync + NoteStore's read/write hooks.
   ============================================================ */

const DENOMS = [10, 20, 50, 100, 200, 500, 2000];
const TAG_SUGGESTIONS = ['canteen', 'mummy ne diye', 'chai', 'auto', 'dost', 'kirana'];
const GRADE_RANK = { Common: 0, Clean: 1, Rare: 2, Mythic: 3 };
const SCHEMA = 1;
const HANDLE_DEFAULT = '@quimovzx';

/* ------------------------------------------------------------
   1. storage layer
   ------------------------------------------------------------ */
const DB_NAME = 'notevault';
const DB_VERSION = 1;

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('notes')) {
        const s = db.createObjectStore('notes', { keyPath: 'id' });
        s.createIndex('serial', 'serial', { unique: false });
        s.createIndex('ts', 'ts', { unique: false });
        s.createIndex('day', 'day', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'k' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const NoteStore = {
  _db: null,
  async open() {
    if (!this._db) this._db = await idbOpen();
    return this._db;
  },
  _run(storeName, mode, fn) {
    return this.open().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let out;
      try { out = fn(store); } catch (e) { reject(e); return; }
      tx.oncomplete = () => resolve(out && out.__req ? out.__req.result : out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }));
  },
  async all() {
    return this._run('notes', 'readonly', s => {
      const r = s.getAll();
      return { __req: r };
    }).then(rows => (rows || []).sort((a, b) => a.ts - b.ts));
  },
  async bySerial(serial) {
    return this._run('notes', 'readonly', s => {
      const r = s.index('serial').getAll(serial);
      return { __req: r };
    }).then(rows => (rows || []).sort((a, b) => a.ts - b.ts));
  },
  async put(note, opts = {}) {
    await this._run('notes', 'readwrite', s => s.put(note));
    if (opts.sync !== false) Sync.enqueue(note);
    return note;
  },
  async clear() {
    await this._run('notes', 'readwrite', s => s.clear());
    await this._run('meta', 'readwrite', s => s.clear());
  },
  async clearNotes() {
    await this._run('notes', 'readwrite', s => s.clear());
  },
  async getMeta(k, fallback) {
    const row = await this._run('meta', 'readonly', s => ({ __req: s.get(k) }));
    return row ? row.v : fallback;
  },
  async setMeta(k, v) {
    await this._run('meta', 'readwrite', s => s.put({ k, v }));
    return v;
  },
  async exportAll() {
    const notes = await this.all();
    const handle = await this.getMeta('handle', HANDLE_DEFAULT);
    return { app: 'notevault', schema: SCHEMA, exported_at: new Date().toISOString(), handle, notes };
  }
};

/* ------------------------------------------------------------
   2. sync seam (inert in v1)
   ------------------------------------------------------------
   To add Supabase later: implement push/pull against a `notes` table
   keyed by note.id with `updated_at`, then flip Sync.enabled = true.
   Nothing in the UI changes: it already reads through NoteStore and
   every note carries sync_state + updated_at.
*/
const Sync = {
  queue: [],
  busy: false,
  get enabled() { return Cloud.configured && Cloud.signedIn; },

  /* called by NoteStore.put for every note the user logs */
  enqueue(note) {
    if (!this.enabled) { note.sync_state = 'local'; return; }
    note.sync_state = 'pending';
    this.queue.push(note);
    this.flush().catch(() => {});
  },

  noteToRow(note, uid) {
    return {
      id: note.id,
      user_id: uid,
      serial: note.serial,
      prefix: note.prefix || '',
      number: note.number || '',
      denomination: note.denomination,
      direction: note.direction,
      tag: note.tag || '',
      grade: note.grade,
      reason: note.reason,
      seen_count: note.seen_count || 1,
      client_logged_at: new Date(loggedAt(note)).toISOString()
    };
  },

  /* push everything queued; a failed push leaves rows pending for next time */
  async flush() {
    if (!this.enabled || this.busy) return { pushed: 0, failed: 0 };
    this.busy = true;
    let pushed = 0, failed = 0;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0, 25);
        const rows = batch.map(n => this.noteToRow(n, Cloud.userId));
        try {
          const saved = await Cloud.pushNotes(rows);
          const okIds = new Set((saved || []).map(r => r.id));
          for (const n of batch) {
            if (!okIds.has(n.id)) continue;
            const local = state.notes.find(x => x.id === n.id) || n;
            local.pending_sync = false;
            local.sync_state = 'synced';
            await NoteStore.put(local, { sync: false });
            pushed += 1;
          }
          Cloud.lastError = '';
        } catch (e) {
          failed += batch.length;
          Cloud.lastError = e.message || 'sync failed';
        }
      }
    } finally {
      this.busy = false;
    }
    updateStatus();
    return { pushed, failed };
  },

  /* pull the account's rows and merge them under anything still pending here */
  async pull() {
    if (!this.enabled) return { pulled: 0 };
    const rows = await Cloud.pullNotes();
    const pendingIds = new Set(state.notes.filter(n => n.pending_sync).map(n => n.id));
    let pulled = 0;
    for (const row of rows || []) {
      if (pendingIds.has(row.id)) continue;
      await NoteStore.put(noteFromRow(row), { sync: false });
      pulled += 1;
    }
    state.notes = await NoteStore.all();
    return { pulled };
  }
};

/* ------------------------------------------------------------
   3. domain — rarity engine
   ------------------------------------------------------------ */
/**
 * Split a printed serial into prefix + six-digit number.
 *   "4ab 123-456"  -> { normalized: "4AB123456", prefix: "4AB", number: "123456" }
 *   "123456"       -> { normalized: "123456",    prefix: "",    number: "123456" }
 * Spaces, hyphens and case are ignored, so the same note matches however it is typed.
 * Rarity is graded on `number` only; the prefix never reaches the pattern engine.
 */
function parseSerial(raw) {
  const normalized = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const tail = normalized.match(/(\d+)$/);
  if (!tail) return { raw: String(raw || '').trim(), normalized, prefix: normalized, number: '' };
  const run = tail[1];
  const number = run.length > 6 ? run.slice(-6) : run;
  return {
    raw: String(raw || '').trim(),
    normalized,
    prefix: normalized.slice(0, normalized.length - number.length),
    number
  };
}

function normalizeSerial(raw) {
  return parseSerial(raw).normalized;
}

function longestRun(digits, dir) {
  let best = 1, run = 1;
  for (let i = 1; i < digits.length; i++) {
    const prev = Number(digits[i - 1]);
    const cur = Number(digits[i]);
    if ((dir > 0 ? cur - prev : prev - cur) === 1) { run += 1; best = Math.max(best, run); }
    else run = 1;
  }
  return best;
}

function runSlice(digits, dir) {
  // returns the longest consecutive run as a string
  let best = digits.slice(0, 1), cur = digits.slice(0, 1);
  for (let i = 1; i < digits.length; i++) {
    const prev = Number(digits[i - 1]), c = Number(digits[i]);
    if ((dir > 0 ? c - prev : prev - c) === 1) { cur += digits[i]; if (cur.length > best.length) best = cur; }
    else cur = digits[i];
  }
  return best;
}

const SPECIAL_YEARS = { 1947: '1947, the year of Independence', 2007: '2007, the year the ₹2000 note era began' };

/**
 * Grade a serial. Returns { clean, digits, grade, patterns[], reason }.
 * Patterns are collected with a tier (1 clean / 2 rare / 3 mythic) and the
 * highest tier decides the grade, so a serial can be rare for two reasons.
 */
function analyzeSerial(raw, opts = {}) {
  const parsed = parseSerial(raw);
  const digits = parsed.number;          // the six digits the patterns live in
  const clean = parsed.normalized;
  const out = {
    clean, digits, prefix: parsed.prefix, number: parsed.number, normalized: parsed.normalized,
    grade: 'Common', patterns: [], reason: 'No pattern in these six digits. A plain, honest note.'
  };
  if (digits.length < 2) return out;

  const patterns = [];
  const n = digits.length;

  // all-same digits: 777777 (also a palindrome, so the palindrome check skips it)
  const allSame = n >= 4 && /^(\d)\1+$/.test(digits);
  if (allSame) {
    patterns.push({ code: 'all-same', tier: n >= 5 ? 3 : 2, label: `All ${n} digits are ${digits[0]}s (${digits})` });
  }

  // palindrome: 123321
  if (!allSame && n >= 4 && digits === [...digits].reverse().join('')) {
    patterns.push({ code: 'palindrome', tier: n >= 6 ? 3 : 2, label: `Palindrome: ${digits} reads the same both ways` });
  }

  // ascending / descending runs: 123456, 654321
  const asc = longestRun(digits, 1);
  const desc = longestRun(digits, -1);
  if (asc >= 4) patterns.push({ code: 'ascending', tier: asc >= 5 ? 3 : 2, label: `Ascending run ${runSlice(digits, 1)}` });
  if (desc >= 4) patterns.push({ code: 'descending', tier: desc >= 5 ? 3 : 2, label: `Descending run ${runSlice(digits, -1)}` });

  // the two years worth a stamp
  Object.keys(SPECIAL_YEARS).forEach(y => {
    if (digits.includes(y)) patterns.push({ code: 'year-' + y, tier: 2, label: SPECIAL_YEARS[y] });
  });

  // any other four-digit year
  const yearMatch = digits.match(/(19|20)\d{2}/g) || [];
  const otherYear = yearMatch.find(y => !SPECIAL_YEARS[y]);
  if (otherYear) patterns.push({ code: 'year', tier: 1, label: `Contains a year: ${otherYear}` });

  // repeated pairs: ABAB and doubled pairs (1122)
  let alt = null;
  for (let i = 0; i + 3 < n; i++) {
    if (digits[i] === digits[i + 2] && digits[i + 1] === digits[i + 3] && digits[i] !== digits[i + 1]) {
      alt = digits.slice(i, i + 4); break;
    }
  }
  if (alt) patterns.push({ code: 'alt-pair', tier: 2, label: `Alternating pair ${alt}` });

  const pairMatches = digits.match(/(\d)\1/g) || [];
  if (pairMatches.length >= 2) {
    patterns.push({ code: 'double-pairs', tier: 2, label: `Repeated pairs: ${pairMatches.join(' ')}` });
  } else if (pairMatches.length === 1) {
    patterns.push({ code: 'double', tier: 1, label: `A doubled digit: ${pairMatches[0]}` });
  }

  // birth year (set in settings): lifts the note to at least Rare
  const birthYear = opts.birthYear ? String(opts.birthYear) : '';
  const birthHit = !!birthYear && digits.includes(birthYear);
  if (birthHit) patterns.push({ code: 'birth-year', tier: 2, label: `Birth year: ${birthYear}` });

  // dedupe by code, keep the strongest tier per family
  const seen = new Map();
  patterns.forEach(p => {
    const prev = seen.get(p.code);
    if (!prev || p.tier > prev.tier) seen.set(p.code, p);
  });
  const list = [...seen.values()].sort((a, b) => b.tier - a.tier);
  const topTier = list.length ? Math.max(...list.map(p => p.tier)) : 0;

  out.patterns = list;
  out.grade = topTier >= 3 ? 'Mythic' : topTier === 2 ? 'Rare' : topTier === 1 ? 'Clean' : 'Common';
  if (list.length) {
    const shown = list.filter(p => p.tier === topTier).map(p => p.label);
    if (birthHit && !shown.some(l => l.startsWith('Birth year'))) shown.unshift(`Birth year: ${birthYear}`);
    out.reason = shown.slice(0, 2).join(' · ');
  }
  return out;
}

/* ---------- helpers ---------- */
const dayKey = ts => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const daysBetween = (a, b) => Math.round((new Date(dayKey(b)) - new Date(dayKey(a))) / 86400000);
const fmtDate = ts => new Date(ts).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }).toUpperCase();
const fmtDateFull = ts => new Date(ts).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase();
const fmtTime = ts => new Date(ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });
const fmtMoney = v => '₹' + Number(v).toLocaleString('en-IN');
const loggedAt = n => n.client_logged_at || n.ts;
const gapLabel = d => (d === 0 ? 'same day' : d === 1 ? '1 day' : d + ' days');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'n-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));

/* ---------- stats ---------- */
function computeStats(notes) {
  const total = notes.reduce((s, n) => s + n.denomination, 0);
  const perDenom = DENOMS.map(d => ({ denom: d, count: notes.filter(n => n.denomination === d).length }));
  const rarest = notes.slice().sort((a, b) => (GRADE_RANK[b.grade] - GRADE_RANK[a.grade]) || (loggedAt(b) - loggedAt(a)))[0] || null;

  // a note is "still in hand" if its serial was received and never spent after that receipt
  const inHand = notes.filter(n => {
    if (n.direction !== 'mila') return false;
    return !notes.some(m => m.serial === n.serial && m.direction === 'diya' && loggedAt(m) > loggedAt(n));
  });
  const oldest = inHand.slice().sort((a, b) => loggedAt(a) - loggedAt(b))[0] || null;

  // streak: consecutive days with at least one log, counting back from today
  const days = new Set(notes.map(n => n.day));
  let streak = 0;
  const cursor = new Date();
  if (!days.has(dayKey(cursor.getTime()))) cursor.setDate(cursor.getDate() - 1);
  while (days.has(dayKey(cursor.getTime()))) { streak += 1; cursor.setDate(cursor.getDate() - 1); }

  const uniques = new Set(notes.map(n => n.serial)).size;
  return { total, perDenom, rarest, oldest, streak, count: notes.length, uniques };
}

/* ---------- repeat detection ---------- */
async function findEarlier(serial) {
  const rows = await NoteStore.bySerial(serial);
  return rows;
}

/* ------------------------------------------------------------
   4. ui
   ------------------------------------------------------------ */
const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];

const state = {
  denom: null,
  flow: 'mila',
  tag: '',
  handle: HANDLE_DEFAULT,
  birthYear: '',
  notes: [],
  cardNote: null,
  busy: false,
  profile: null,
  cloudError: '',
  editingProfile: false,
  authMode: 'signin',
  isOwner: false,
  admin: null
};

/* ---------- small ui bits ---------- */
function toast(msg) {
  let el = $('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2200);
}

function setScreen(name) {
  ['log', 'vault', 'account', 'admin', 'settings'].forEach(s => {
    const el = $('#screen-' + s);
    if (el) el.classList.toggle('hidden', s !== name);
  });
  const tabName = name === 'admin' ? 'account' : name;
  $$('.tab').forEach(t => t.classList.toggle('is-active', t.dataset.tab === tabName));
  window.scrollTo(0, 0);
  if (name === 'vault') renderVault();
  if (name === 'settings') renderSettings();
  if (name === 'account') renderAccount();
  if (name === 'admin') renderAdmin();
}

/* terminal counter: digits scramble then settle */
function renderFlip(el, text, opts = {}) {
  el.textContent = '';
  const chars = [...text];
  chars.forEach((ch, i) => {
    const span = document.createElement('span');
    span.textContent = ch;
    span.style.display = 'inline-block';
    el.appendChild(span);
    if (!/[0-9A-Z]/.test(ch)) return;
    const glyphs = /[0-9]/.test(ch) ? '0123456789' : 'ABCDEFGHJKLMNPRSTUVWXYZ';
    let ticks = 0;
    const total = 5 + Math.floor(i / 2);
    const iv = setInterval(() => {
      ticks += 1;
      if (ticks >= total) { clearInterval(iv); span.textContent = ch; return; }
      span.textContent = glyphs[Math.floor(Math.random() * glyphs.length)];
    }, 26 + i * 6);
  });
  if (opts.sound !== false) {
    // subtle scale-in on the whole block
    el.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 220, easing: 'ease-out' });
  }
}

/* ---------- log screen ---------- */
function buildDenoms() {
  const grid = $('#denomGrid');
  grid.innerHTML = '';
  DENOMS.forEach(d => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'denom';
    b.dataset.denom = String(d);
    b.innerHTML = `<span class="cur">₹</span>${d}`;
    b.addEventListener('click', () => {
      state.denom = d;
      $$('.denom').forEach(x => x.classList.toggle('is-active', x.dataset.denom === String(d)));
    });
    grid.appendChild(b);
  });
}

function buildTags() {
  const row = $('#tagRow');
  row.innerHTML = '';
  TAG_SUGGESTIONS.forEach(t => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = t;
    b.addEventListener('click', () => {
      const input = $('#tagInput');
      if (state.tag === t) { state.tag = ''; input.value = ''; }
      else { state.tag = t; input.value = t; }
      $$('.chip').forEach(c => c.classList.toggle('is-active', c.textContent === state.tag));
    });
    row.appendChild(b);
  });
  $('#tagInput').addEventListener('input', e => {
    state.tag = e.target.value.trim();
    $$('.chip').forEach(c => c.classList.toggle('is-active', c.textContent === state.tag));
  });
}

function buildFlow() {
  $$('.flow-btn').forEach(b => b.addEventListener('click', () => {
    state.flow = b.dataset.flow;
    $$('.flow-btn').forEach(x => x.classList.toggle('is-active', x.dataset.flow === state.flow));
  }));
}

function serialInputValue() {
  return parseSerial($('#serialInput').value);
}

function validate(parsed) {
  const hint = $('#serialHint');
  if (!state.denom) { hint.textContent = 'pick a denomination first'; hint.classList.add('warn'); return false; }
  if (!parsed.number || parsed.number.length < 4) {
    hint.textContent = 'serial looks short, need at least 4 digits'; hint.classList.add('warn'); return false;
  }
  if (parsed.number.length !== 6) {
    hint.textContent = `graded on the last ${parsed.number.length} digits, usually it is six`;
    hint.classList.remove('warn');
    return true;
  }
  hint.textContent = 'prefix + 6 digits, exactly as printed';
  hint.classList.remove('warn');
  return true;
}

async function logNote() {
  if (state.busy) return;
  const raw = $('#serialInput').value.trim();
  const parsed = parseSerial(raw);
  if (!validate(parsed)) return;
  state.busy = true;
  $('#logBtn').disabled = true;

  const analysis = analyzeSerial(raw, { birthYear: state.birthYear });
  const earlier = await findEarlier(parsed.normalized);
  const now = Date.now();

  const note = {
    id: uid(),
    schema: SCHEMA,
    serial_raw: raw,
    serial: parsed.normalized,   // spaces/hyphens dropped, uppercased: the match key
    prefix: parsed.prefix,
    number: parsed.number,
    digits: parsed.number,
    denomination: state.denom,
    direction: state.flow,
    tag: state.tag || '',
    grade: analysis.grade,
    patterns: analysis.patterns.map(p => p.code),
    reason: analysis.reason,
    client_logged_at: now,       // when he tapped log; the vault report reads this
    ts: now,                     // local ordering key, kept equal to client_logged_at
    day: dayKey(now),
    repeat_of: earlier.length ? earlier[0].id : null,
    seen_count: earlier.length + 1,
    crossed_paths: [],           // reserved for the v1.1 "crossed paths" feature
    pending_sync: true,
    sync_state: 'local',
    updated_at: now,
    device_id: getDeviceId()
  };

  await NoteStore.put(note);
  state.notes = await NoteStore.all();

  showResult(note, earlier);
  $('#serialInput').value = '';
  $('#tagInput').value = '';
  state.tag = '';
  $$('.chip').forEach(c => c.classList.remove('is-active'));
  renderToday();
  state.busy = false;
  $('#logBtn').disabled = false;
  updateStatus();
}

function showResult(note, earlier) {
  const panel = $('#resultPanel');
  const gradeClass = 'g-' + note.grade.toLowerCase();
  const strong = note.grade === 'Rare' || note.grade === 'Mythic';
  panel.classList.remove('hidden');
  panel.classList.toggle('shake', strong);

  const dirLabel = note.direction === 'mila' ? 'MILA · received' : 'DIYA · spent';
  const timeline = earlier.length ? `
    <div class="returning">
      <div class="returning-head"><span class="pulse"></span>returning note · seen ${earlier.length + 1} times</div>
      <ul class="timeline">
        ${earlier.map(e => `<li><span class="tl-d">${fmtDateFull(loggedAt(e))} · ${fmtTime(loggedAt(e))}</span> <span class="tl-x">${e.direction === 'mila' ? 'mila' : 'diya'} · ₹${e.denomination}${e.tag ? ' · ' + escapeHtml(e.tag) : ''}</span></li>`).join('')}
        <li class="now"><span class="tl-d">${fmtDateFull(loggedAt(note))} · ${fmtTime(loggedAt(note))}</span> <span class="tl-x">${note.direction === 'mila' ? 'mila' : 'diya'} · ₹${note.denomination}${note.tag ? ' · ' + escapeHtml(note.tag) : ''}</span></li>
      </ul>
      <div class="meta-row">
        <span>first seen <b>${fmtDateFull(loggedAt(earlier[0]))}</b></span>
        <span>gap <b>${gapLabel(daysBetween(loggedAt(earlier[earlier.length - 1]), loggedAt(note)))}</b></span>
      </div>
    </div>` : '';

  panel.innerHTML = `
    <div class="result-top">
      <div>
        <div class="result-serial" id="resultSerial"></div>
        <div class="result-sub">${dirLabel} · ₹${note.denomination}${note.tag ? ' · ' + escapeHtml(note.tag) : ''}</div>
      </div>
      <div class="stamp ${gradeClass} ${strong ? 'slam' : ''}">${note.grade}</div>
    </div>
    <div class="reason"><span class="dot">▸</span>${escapeHtml(note.reason)}</div>
    <div class="meta-row">
      <span>${fmtDateFull(loggedAt(note))} · ${fmtTime(loggedAt(note))}</span>
      <span>logged <b>#${state.notes.length}</b></span>
    </div>
    ${timeline}
    <button type="button" class="card-link" id="resultCardBtn">MAKE NOTE CARD →</button>
  `;

  const holder = $('#resultSerial');
  holder.innerHTML = '';
  if (note.prefix) {
    const pfx = document.createElement('span');
    pfx.className = 'pfx';
    pfx.textContent = note.prefix;
    holder.appendChild(pfx);
  }
  const numEl = document.createElement('span');
  holder.appendChild(numEl);
  renderFlip(numEl, note.number || note.serial);
  $('#resultCardBtn').addEventListener('click', () => openCard(note));
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderToday() {
  const today = dayKey(Date.now());
  const todays = state.notes.filter(n => n.day === today);
  const sum = todays.reduce((s, n) => s + n.denomination, 0);
  $('#todayLine').textContent = todays.length
    ? `today · ${todays.length} note${todays.length === 1 ? '' : 's'} · ${fmtMoney(sum)}`
    : 'today · no notes yet';
}

function updateStatus() {
  const el = $('#statusLine');
  const pending = state.notes.filter(n => n.pending_sync).length;
  const mode = !Sync.enabled ? 'local' : (pending ? 'pending ' + pending : 'synced');
  el.innerHTML = `${state.notes.length} note${state.notes.length === 1 ? '' : 's'} · <b>${mode}</b>`;
  const notice = $('#logNotice');
  if (notice) {
    notice.textContent = Sync.enabled
      ? 'synced to your account · the vault owner can see all logs'
      : 'local to this browser until you sign in · the vault owner can see all logs';
  }
}

/* ---------- vault ---------- */
function renderVault() {
  const s = computeStats(state.notes);
  const grid = $('#statGrid');
  grid.innerHTML = `
    <div class="stat wide">
      <div class="k">total value handled</div>
      <div class="v mint">${fmtMoney(s.total)}</div>
      <div class="s">${s.count} log${s.count === 1 ? '' : 's'} · ${s.uniques} unique serial${s.uniques === 1 ? '' : 's'}</div>
    </div>
    <div class="stat"><div class="k">notes logged</div><div class="v">${s.count}</div><div class="s">all time</div></div>
    <div class="stat"><div class="k">streak</div><div class="v">${s.streak}<span style="font-size:11px;color:var(--muted)"> d</span></div><div class="s">${s.streak ? 'keep it alive' : 'log one today'}</div></div>
    <div class="stat wide"><div class="k">rarest note</div>
      <div class="v" style="font-size:15px">${s.rarest ? escapeHtml(s.rarest.serial) + ' <span class="stamp ' + 'g-' + s.rarest.grade.toLowerCase() + '" style="font-size:9px;padding:2px 5px;margin-left:6px">' + s.rarest.grade + '</span>' : 'none'}</div>
      <div class="s">${s.rarest ? escapeHtml(s.rarest.reason) : 'nothing logged yet'}</div>
    </div>
    <div class="stat wide"><div class="k">oldest still in hand</div>
      <div class="v" style="font-size:15px">${s.oldest ? escapeHtml(s.oldest.serial) + ' · ₹' + s.oldest.denomination : 'none'}</div>
      <div class="s">${s.oldest ? 'since ' + fmtDateFull(loggedAt(s.oldest)) : 'no notes in hand'}</div>
    </div>
  `;

  const maxCount = Math.max(1, ...s.perDenom.map(d => d.count));
  $('#denomBars').innerHTML = s.perDenom.map(d => `
    <div class="dbar">
      <span class="lb">₹${d.denom}</span>
      <span class="track"><span class="fill" style="width:${d.count ? Math.max(6, (d.count / maxCount) * 100) : 0}%"></span></span>
      <span class="n">${d.count}×</span>
    </div>`).join('');

  const list = $('#ledgerList');
  const rows = state.notes.slice().sort((a, b) => loggedAt(b) - loggedAt(a));
  $('#ledgerCount').textContent = rows.length ? rows.length + ' entries' : '';
  if (!rows.length) {
    list.innerHTML = '<div class="empty">no notes yet.<br>log one and it lands here.</div>';
  } else {
    list.innerHTML = rows.map(n => `
      <button type="button" class="ledger-item" data-id="${n.id}">
        <span class="li-d">₹${n.denomination}</span>
        <span>
          <span class="li-s">${escapeHtml(n.serial)}</span>
          <span class="li-t">${fmtDate(loggedAt(n))} · ${fmtTime(loggedAt(n))} · ${n.direction === 'mila' ? 'mila' : 'diya'}${n.tag ? ' · ' + escapeHtml(n.tag) : ''}${n.seen_count > 1 ? ' · seen ' + n.seen_count + '×' : ''}</span>
        </span>
        <span class="li-g g-${n.grade.toLowerCase()}">${n.grade}</span>
      </button>`).join('');
    list.querySelectorAll('.ledger-item').forEach(b => {
      b.addEventListener('click', () => {
        const note = state.notes.find(n => n.id === b.dataset.id);
        if (note) openCard(note);
      });
    });
  }
}

/* ---------- settings ---------- */
function renderSettings() {
  const st = $('#aboutStorage'), sy = $('#aboutSync');
  if (st) st.textContent = Sync.enabled ? 'IndexedDB + cloud' : 'IndexedDB · local';
  if (sy) sy.textContent = !Cloud.configured ? 'not set up' : (Sync.enabled ? (state.notes.some(n => n.pending_sync) ? 'pending' : 'on') : 'signed out');
  $('#handleInput').value = state.handle;
  $('#birthYearInput').value = state.birthYear || '';
  const bytes = state.notes.reduce((s, n) => s + JSON.stringify(n).length, 0);
  $('#dataHint').textContent = state.notes.length
    ? `${state.notes.length} notes · ~${(bytes / 1024).toFixed(1)} kb in this browser`
    : 'stored in this browser only';
}

/* ---------- downloads ---------- */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function exportCsv() {
  const rows = state.notes.slice().sort((a, b) => loggedAt(a) - loggedAt(b));
  const head = ['id', 'client_logged_at', 'logged_date', 'logged_time', 'serial', 'prefix', 'number',
    'denomination', 'direction', 'tag', 'grade', 'reason', 'seen_count', 'pending_sync'];
  const lines = [head.join(',')];
  rows.forEach(n => {
    const t = loggedAt(n);
    lines.push([n.id, new Date(t).toISOString(), dayKey(t), fmtTime(t), n.serial, n.prefix || '',
      n.number || n.digits || '', n.denomination, n.direction, n.tag || '', n.grade, n.reason,
      n.seen_count || 1, n.pending_sync ? 'true' : 'false'].map(csvCell).join(','));
  });
  downloadBlob(new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' }), `notevault-${dayKey(Date.now())}.csv`);
  toast('csv ready');
}

/* ---------- print / save as PDF report ---------- */
function buildPrintSheet() {
  const s = computeStats(state.notes);
  const rows = state.notes.slice().sort((a, b) => loggedAt(b) - loggedAt(a));
  const table = rows.map((n, i) => `
      <tr>
        <td>${rows.length - i}</td>
        <td>${fmtDateFull(loggedAt(n))}</td>
        <td>${fmtTime(loggedAt(n))}</td>
        <td>${escapeHtml(n.serial)}</td>
        <td>${n.denomination}</td>
        <td>${n.direction}</td>
        <td>${n.grade}</td>
        <td>${escapeHtml(n.tag || '')}</td>
      </tr>`).join('');

  $('#printSheet').innerHTML = `
    <div class="pr-head">
      <div class="pr-title">NOTE VAULT</div>
      <div class="pr-sub">vault report · ${fmtDateFull(Date.now())} · ${escapeHtml(state.handle)}</div>
    </div>
    <div class="pr-stats">
      <div><span>total value handled</span><b>${fmtMoney(s.total)}</b></div>
      <div><span>notes logged</span><b>${s.count}</b></div>
      <div><span>unique serials</span><b>${s.uniques}</b></div>
      <div><span>current streak</span><b>${s.streak} day${s.streak === 1 ? '' : 's'}</b></div>
      <div><span>rarest note</span><b>${s.rarest ? escapeHtml(s.rarest.serial) + ' · ' + s.rarest.grade : 'none'}</b></div>
      <div><span>oldest in hand</span><b>${s.oldest ? escapeHtml(s.oldest.serial) + ' · ' + fmtMoney(s.oldest.denomination) : 'none'}</b></div>
    </div>
    ${rows.length ? `<table class="pr-table">
      <thead><tr><th>#</th><th>date</th><th>time</th><th>serial</th><th>₹</th><th>flow</th><th>grade</th><th>tag</th></tr></thead>
      <tbody>${table}</tbody>
    </table>` : '<div class="pr-empty">No notes logged yet.</div>'}
    <div class="pr-foot">${rows.length} entries · generated ${new Date().toLocaleString('en-IN')} · notevault</div>
  `;
}

function printReport() {
  buildPrintSheet();
  document.body.classList.add('printing');
  setTimeout(() => window.print(), 80);
}

window.addEventListener('afterprint', () => document.body.classList.remove('printing'));

/* ---------- boot ---------- */
function getDeviceId() {
  let id = localStorage.getItem('nv-device');
  if (!id) { id = uid(); localStorage.setItem('nv-device', id); }
  return id;
}

async function boot() {
  buildDenoms();
  buildTags();
  buildFlow();
  state.handle = await NoteStore.getMeta('handle', HANDLE_DEFAULT);
  state.birthYear = await NoteStore.getMeta('birth_year', '');
  state.notes = await NoteStore.all();

  await bootCloud();

  $('#logBtn').addEventListener('click', logNote);
  $('#serialInput').addEventListener('keydown', e => { if (e.key === 'Enter') logNote(); });
  $$('.tab').forEach(t => t.addEventListener('click', () => setScreen(t.dataset.tab)));

  $('#handleInput').addEventListener('change', async e => {
    state.handle = e.target.value.trim() || HANDLE_DEFAULT;
    await NoteStore.setMeta('handle', state.handle);
    e.target.value = state.handle;
    toast('handle saved');
  });

  $('#birthYearInput').addEventListener('change', async e => {
    const v = e.target.value.trim();
    if (v && !/^(19|20)\d{2}$/.test(v)) { toast('use a four-digit year'); e.target.value = state.birthYear || ''; return; }
    state.birthYear = v;
    await NoteStore.setMeta('birth_year', v);
    e.target.value = v;
    toast(v ? 'birth year saved' : 'birth year cleared');
  });

  $('#exportBtn').addEventListener('click', async () => {
    const data = await NoteStore.exportAll();
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      `notevault-export-${dayKey(Date.now())}.json`);
    toast('export ready');
  });

  $('#csvBtn').addEventListener('click', exportCsv);
  $('#printBtn').addEventListener('click', printReport);
  $('#vaultPrintBtn').addEventListener('click', printReport);

  $('#clearBtn').addEventListener('click', async () => {
    if (!confirm('Clear every note in this vault? This cannot be undone.')) return;
    await NoteStore.clear();
    state.notes = [];
    state.handle = HANDLE_DEFAULT;
    $('#resultPanel').classList.add('hidden');
    renderVault(); renderToday(); updateStatus(); renderSettings();
    toast('vault cleared');
  });

  $('#cardClose').addEventListener('click', closeCard);
  $('#cardModal').addEventListener('click', e => { if (e.target.id === 'cardModal') closeCard(); });

  $('#adminBtn').addEventListener('click', () => setScreen('admin'));
  $('#adminBack').addEventListener('click', () => setScreen('account'));
  $('#adminFilter').addEventListener('change', () => renderAdmin());

  renderToday();
  updateStatus();
  setScreen('log');
}

document.addEventListener('DOMContentLoaded', boot);

/* ------------------------------------------------------------
   6. cloud: account, onboarding, admin
   ------------------------------------------------------------ */
function noteFromRow(row) {
  const t = Date.parse(row.client_logged_at) || Date.now();
  return {
    id: row.id,
    schema: SCHEMA,
    serial_raw: row.serial,
    serial: row.serial,
    prefix: row.prefix || '',
    number: row.number || '',
    digits: row.number || '',
    denomination: row.denomination,
    direction: row.direction,
    tag: row.tag || '',
    grade: row.grade,
    patterns: [],
    reason: row.reason,
    client_logged_at: t,
    ts: t,
    day: dayKey(t),
    repeat_of: null,
    seen_count: row.seen_count || 1,
    crossed_paths: [],
    pending_sync: false,
    sync_state: 'synced',
    updated_at: t,
    device_id: ''
  };
}

async function claimLocalCache() {
  const uid = Cloud.userId;
  if (!uid) return;
  const owner = await NoteStore.getMeta('owner', '');
  if (owner && owner !== uid) {
    // a different account on this device: never show it the last account's notes
    await NoteStore.clearNotes();
    state.notes = [];
    const panel = $('#resultPanel');
    if (panel) panel.classList.add('hidden');
  }
  await NoteStore.setMeta('owner', uid);
}

async function bootCloud() {
  Cloud.loadSession();
  const fresh = Cloud.captureRedirect();
  if (!Cloud.configured || !Cloud.signedIn) { state.profile = null; return; }
  try {
    await Cloud.fetchUser();
    await claimLocalCache();
    state.profile = await Cloud.getProfile();
    state.isOwner = await Cloud.amIOwner();
    if (state.profile && state.profile.birth_year && !state.birthYear) {
      state.birthYear = String(state.profile.birth_year);
      await NoteStore.setMeta('birth_year', state.birthYear);
    }
    await Sync.pull();
    await Sync.flush();
    state.cloudError = '';
  } catch (e) {
    state.cloudError = e.message || 'sync failed';
    if (e && e.status === 401) Cloud.saveSession(null);
  }
  if (fresh) toast(Cloud.signedIn ? 'signed in' : 'link expired, try again');
}

function profileFormHTML(p) {
  return `
    <label class="field-label" for="onName">name</label>
    <input id="onName" class="tag-input" type="text" maxlength="40" placeholder="your name" value="${escapeHtml((p && p.display_name) || '')}">
    <label class="field-label" for="onDob" style="margin-top:12px">date of birth</label>
    <input id="onDob" class="tag-input" type="date" value="${p && p.birth_year ? p.birth_year + '-01-01' : ''}">
    <label class="field-label" for="onCity" style="margin-top:12px">city</label>
    <input id="onCity" class="tag-input" type="text" maxlength="40" placeholder="city" value="${escapeHtml((p && p.city) || '')}">
    <button type="button" class="log-btn small" id="onSave" style="margin-top:12px">SAVE PROFILE</button>
    ${state.editingProfile ? '<button type="button" class="ghost-btn" id="onCancel" style="margin-top:8px">CANCEL</button>' : ''}
    <div class="hint" id="onHint">only the birth year is kept, it lifts a matching serial to Rare</div>`;
}

function wireProfileForm() {
  const save = $('#onSave');
  if (!save) return;
  save.addEventListener('click', async () => {
    const name = $('#onName').value.trim();
    const dob = $('#onDob').value;
    const city = $('#onCity').value.trim();
    const hint = $('#onHint');
    if (!name) { hint.textContent = 'a name, so the vault knows whose it is'; hint.classList.add('warn'); return; }
    const year = dob ? parseInt(dob.slice(0, 4), 10) : null;
    save.disabled = true;
    hint.classList.remove('warn');
    hint.textContent = 'saving...';
    try {
      const saved = await Cloud.saveProfile({
        display_name: name,
        birth_year: year || null,
        city: city || null
      });
      state.profile = saved || Object.assign({}, state.profile, { display_name: name, birth_year: year, city });
      if (year) { state.birthYear = String(year); await NoteStore.setMeta('birth_year', state.birthYear); }
      state.editingProfile = false;
      toast('profile saved');
      renderAccount();
    } catch (e) {
      hint.textContent = 'could not save: ' + (e.message || 'try again');
      hint.classList.add('warn');
      save.disabled = false;
    }
  });
  const cancel = $('#onCancel');
  if (cancel) cancel.addEventListener('click', () => { state.editingProfile = false; renderAccount(); });
}

function friendlyAuthError(msg) {
  const m = String(msg || '').toLowerCase();
  if (m.indexOf('invalid login') >= 0) return 'wrong email or password';
  if (m.indexOf('already registered') >= 0 || m.indexOf('already been registered') >= 0) return 'that email already has an account, sign in instead';
  if (m.indexOf('not confirmed') >= 0) return 'confirm your email first, the link is in your inbox';
  if (m.indexOf('password') >= 0) return 'password needs at least 6 characters';
  if (m.indexOf('rate limit') >= 0 || m.indexOf('too many') >= 0) return 'too many tries, wait a minute';
  return msg || 'something went wrong, try again';
}

function authFormHTML() {
  const signup = state.authMode === 'signup';
  return `
    <div class="auth-tabs">
      <button type="button" class="auth-tab ${signup ? '' : 'is-active'}" data-auth="signin">SIGN IN</button>
      <button type="button" class="auth-tab ${signup ? 'is-active' : ''}" data-auth="signup">CREATE ACCOUNT</button>
    </div>
    <label class="field-label" for="authEmail">email</label>
    <input id="authEmail" class="tag-input" type="email" inputmode="email" autocomplete="email" autocapitalize="off" placeholder="you@gmail.com">
    <label class="field-label" for="authPass" style="margin-top:12px">password</label>
    <input id="authPass" class="tag-input" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" placeholder="${signup ? 'at least 6 characters' : 'your password'}">
    <button type="button" class="log-btn small" id="authGo" style="margin-top:12px">${signup ? 'CREATE ACCOUNT' : 'SIGN IN'}</button>
    <div class="hint" id="authHint">${signup ? 'the address gets a confirmation email, then you can sign in' : 'your notes sync to this account'}</div>
    <button type="button" class="link-btn" id="magicBtn">email me a sign-in link instead</button>`;
}

function wireAuthForm() {
  $$('.auth-tab').forEach(t => t.addEventListener('click', () => {
    state.authMode = t.dataset.auth;
    renderAccount();
  }));

  const submit = async () => {
    const email = $('#authEmail').value.trim();
    const pass = $('#authPass').value;
    const hint = $('#authHint');
    const btn = $('#authGo');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      hint.textContent = 'that does not look like an email';
      hint.classList.add('warn');
      return;
    }
    if (pass.length < 6) {
      hint.textContent = 'password needs at least 6 characters';
      hint.classList.add('warn');
      return;
    }
    btn.disabled = true;
    hint.classList.remove('warn');
    hint.textContent = state.authMode === 'signup' ? 'creating the account...' : 'signing in...';
    try {
      if (state.authMode === 'signup') {
        const out = await Cloud.signUp(email, pass);
        if (!out.session) {
          state.authMode = 'signin';
          hint.textContent = 'account created. confirm ' + email + ', then sign in';
          btn.disabled = false;
          return;
        }
      } else {
        await Cloud.signInPassword(email, pass);
      }
      await afterSignIn();
      toast('signed in');
    } catch (e) {
      hint.textContent = friendlyAuthError(e.message);
      hint.classList.add('warn');
      btn.disabled = false;
    }
  };

  $('#authGo').addEventListener('click', submit);
  $('#authPass').addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });

  $('#magicBtn').addEventListener('click', async () => {
    const email = $('#authEmail').value.trim();
    const hint = $('#authHint');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      hint.textContent = 'type your email first, then tap this';
      hint.classList.add('warn');
      return;
    }
    hint.classList.remove('warn');
    hint.textContent = 'sending the link...';
    try {
      await Cloud.sendMagicLink(email);
      hint.textContent = 'link sent to ' + email + ', open it on this device';
    } catch (e) {
      hint.textContent = friendlyAuthError(e.message);
      hint.classList.add('warn');
    }
  });
}

async function afterSignIn() {
  state.cloudError = '';
  try {
    await Cloud.fetchUser();
    await claimLocalCache();
    state.profile = await Cloud.getProfile();
    state.isOwner = await Cloud.amIOwner();
    if (state.profile && state.profile.birth_year && !state.birthYear) {
      state.birthYear = String(state.profile.birth_year);
      await NoteStore.setMeta('birth_year', state.birthYear);
    }
    await Sync.pull();
    await Sync.flush();
  } catch (e) {
    state.cloudError = e.message || 'sync failed';
  }
  updateStatus();
  renderAccount();
}

function renderAccount() {
  const body = $('#accountBody');
  const sync = $('#syncBody');
  const adminPanel = $('#adminPanel');
  if (!body || !sync || !adminPanel) return;

  const notice = "<p class=\"notice\">Notes are saved to the vault owner's database once you sign in, and the owner can see all logs.</p>";
  const pending = state.notes.filter(n => n.pending_sync).length;

  if (!Cloud.configured) {
    adminPanel.classList.add('hidden');
    body.innerHTML = notice + `
      <div class="acct-state">sign-in is not set up yet</div>
      <div class="hint">the app works fully on this device. sync switches on as soon as the Supabase key is added.</div>`;
    sync.innerHTML = `
      <div class="acct-row"><span>mode</span><b>local only</b></div>
      <div class="acct-row"><span>notes on this device</span><b>${state.notes.length}</b></div>`;
    return;
  }

  if (!Cloud.signedIn) {
    adminPanel.classList.add('hidden');
    body.innerHTML = notice + authFormHTML();
    sync.innerHTML = `
      <div class="acct-row"><span>mode</span><b>local only</b></div>
      <div class="acct-row"><span>notes on this device</span><b>${state.notes.length}</b></div>
      <div class="hint">sign in and these notes move to your account. nothing is sent until you do.</div>`;
    wireAuthForm();
    return;
  }

  const p = state.profile || {};
  const complete = !!(p.display_name && p.city);
  adminPanel.classList.toggle('hidden', !state.isOwner);

  if (!complete || state.editingProfile) {
    body.innerHTML = notice + `
      <div class="acct-state">signed in as ${escapeHtml(p.email || Cloud.email || '')}</div>
      <div class="hint" style="margin-bottom:12px">one short form and the vault is yours.</div>` + profileFormHTML(p);
    wireProfileForm();
  } else {
    body.innerHTML = notice + `
      <div class="acct-row"><span>name</span><b>${escapeHtml(p.display_name)}</b></div>
      <div class="acct-row"><span>email</span><b>${escapeHtml(p.email || Cloud.email || '')}</b></div>
      <div class="acct-row"><span>born</span><b>${p.birth_year || 'not set'}</b></div>
      <div class="acct-row"><span>city</span><b>${escapeHtml(p.city)}</b></div>
      <button type="button" class="ghost-btn" id="editProfile" style="margin-top:10px">EDIT PROFILE</button>
      <button type="button" class="ghost-btn danger" id="signOutBtn">SIGN OUT</button>`;
    $('#editProfile').addEventListener('click', () => { state.editingProfile = true; renderAccount(); });
    $('#signOutBtn').addEventListener('click', async () => {
      await Cloud.signOut();
      state.profile = null;
      state.admin = null;
      state.isOwner = false;
      state.notes = await NoteStore.all();
      renderToday();
      updateStatus();
      renderAccount();
      toast('signed out, notes stay on this device');
    });
  }

  sync.innerHTML = `
    <div class="acct-row"><span>mode</span><b>${pending ? 'pending ' + pending : 'synced'}</b></div>
    <div class="acct-row"><span>notes on this device</span><b>${state.notes.length}</b></div>
    <div class="acct-row"><span>account</span><b>${escapeHtml(p.email || Cloud.email || '')}</b></div>
    ${state.cloudError || Cloud.lastError ? '<div class="hint warn">' + escapeHtml(state.cloudError || Cloud.lastError) + '</div>' : ''}
    <button type="button" class="ghost-btn" id="syncNow" style="margin-top:10px">SYNC NOW</button>`;
  $('#syncNow').addEventListener('click', async () => {
    const btn = $('#syncNow');
    btn.disabled = true;
    try {
      const out = await Sync.flush();
      await Sync.pull();
      state.cloudError = '';
      renderAccount();
      updateStatus();
      toast(out.failed ? 'some notes are still pending' : 'synced');
    } catch (e) {
      state.cloudError = e.message || 'sync failed';
      renderAccount();
      toast('sync failed, notes stay here');
    }
  });
}

async function renderAdmin() {
  const users = $('#adminUsers');
  const notes = $('#adminNotes');
  const filter = $('#adminFilter');
  const allowed = !!state.isOwner;

  if (!allowed) {
    $('#adminUserCount').textContent = '';
    $('#adminNoteCount').textContent = '';
    filter.innerHTML = '';
    filter.style.display = 'none';
    const fl = document.querySelector('label[for="adminFilter"]');
    if (fl) fl.style.display = 'none';
    users.innerHTML = '<div class="denied">access denied</div>';
    notes.innerHTML = '<div class="denied">this view belongs to the vault owner.</div>';
    return;
  }

  filter.style.display = '';
  const filterLabel = document.querySelector('label[for="adminFilter"]');
  if (filterLabel) filterLabel.style.display = '';
  users.innerHTML = '<div class="hint" style="margin:0">loading...</div>';
  try {
    const [profiles, rows] = await Promise.all([Cloud.adminProfiles(), Cloud.adminNotes()]);
    state.admin = { profiles: profiles || [], notes: rows || [] };
  } catch (e) {
    users.innerHTML = '<div class="denied">could not load: ' + escapeHtml(e.message || 'error') + '</div>';
    notes.innerHTML = '';
    return;
  }

  const { profiles, notes: allNotes } = state.admin;
  const counts = {};
  allNotes.forEach(r => { counts[r.user_id] = (counts[r.user_id] || 0) + 1; });

  users.innerHTML = profiles.length ? profiles.map(p => `
    <div class="admin-user">
      <span class="au-name">${escapeHtml(p.display_name || 'no name yet')}${p.email && String(p.email).toLowerCase() === String(Cloud.email || '').toLowerCase() ? '<span class="au-tag">owner</span>' : ''}</span>
      <span class="au-meta">${escapeHtml(p.email || '')} · ${p.city ? escapeHtml(p.city) : 'no city'} · ${counts[p.id] || 0} note${(counts[p.id] || 0) === 1 ? '' : 's'}</span>
    </div>`).join('') : '<div class="empty">no accounts yet.</div>';
  $('#adminUserCount').textContent = profiles.length + ' total';

  const current = filter.value || '';
  filter.innerHTML = '<option value="">all accounts</option>' + profiles.map(p =>
    `<option value="${p.id}">${escapeHtml(p.display_name || p.email || p.id)}</option>`).join('');
  filter.value = current;

  const label = id => {
    const p = profiles.find(x => x.id === id);
    return p ? (p.display_name || p.email || id) : id.slice(0, 8);
  };
  const shown = current ? allNotes.filter(r => r.user_id === current) : allNotes;
  $('#adminNoteCount').textContent = shown.length + ' entries';
  notes.innerHTML = shown.length ? shown.map(r => `
    <div class="admin-note">
      <span class="an-l">₹${r.denomination}</span>
      <span>
        <span class="li-s">${escapeHtml(r.serial)}</span>
        <span class="li-t">${escapeHtml(label(r.user_id))} · ${fmtDateFull(Date.parse(r.client_logged_at))} · ${r.direction}${r.tag ? ' · ' + escapeHtml(r.tag) : ''}</span>
      </span>
      <span class="li-g g-${String(r.grade).toLowerCase()}">${r.grade}</span>
    </div>`).join('') : '<div class="empty">no notes logged yet.</div>';
}

/* ------------------------------------------------------------
   5. note card — 1080 x 1920 canvas
   ------------------------------------------------------------ */
const CARD_W = 1080;
const CARD_H = 1920;
const GRADE_COLOR = { Common: '#5b6d5d', Clean: '#146b3f', Rare: '#9c5f0a', Mythic: '#b3125f' };
const MONO = '"Century Schoolbook L", "Bitstream Charter", Georgia, "Noto Serif", "DejaVu Serif", serif';

function spacedText(ctx, text, x, y, spacing, align = 'center') {
  const chars = [...text];
  const widths = chars.map(c => ctx.measureText(c).width);
  const total = widths.reduce((a, b) => a + b, 0) + spacing * (chars.length - 1);
  let cx = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
  chars.forEach((c, i) => { ctx.fillText(c, cx, y); cx += widths[i] + spacing; });
  return total;
}

function fitFont(ctx, text, maxWidth, startSize, weight = '700', spacing = 0) {
  let size = startSize;
  for (;;) {
    ctx.font = `${weight} ${size}px ${MONO}`;
    const w = [...text].reduce((s, c) => s + ctx.measureText(c).width, 0) + spacing * (text.length - 1);
    if (w <= maxWidth || size <= 30) return size;
    size -= 4;
  }
}

function wrapLines(ctx, text, maxWidth) {
  const words = String(text).split(' ');
  const lines = [];
  let line = '';
  words.forEach(w => {
    const test = line ? line + ' ' + w : w;
    if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = w; }
    else line = test;
  });
  if (line) lines.push(line);
  return lines;
}

function drawCard(note, handle) {
  const canvas = document.createElement('canvas');
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');

  const INK = '#0b3d2c';
  const INK2 = '#1a5a44';
  const PAPER = '#efe6cf';
  const MAG = '#b3125f';

  // paper ground
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  // paper fibres
  ctx.fillStyle = 'rgba(11,61,44,0.055)';
  for (let y = 0; y < CARD_H; y += 9) {
    for (let x = (y / 9) % 2 ? 4 : 0; x < CARD_W; x += 9) ctx.fillRect(x, y, 1.3, 1.3);
  }

  // guilloche hatching, both diagonals, with a magenta pass
  ctx.lineWidth = 1;
  for (let x = -CARD_H; x < CARD_W; x += 11) {
    ctx.strokeStyle = 'rgba(11,61,44,0.05)';
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + CARD_H, CARD_H); ctx.stroke();
  }
  for (let x = 0; x < CARD_W + CARD_H; x += 44) {
    ctx.strokeStyle = 'rgba(179,18,95,0.05)';
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x - CARD_H, CARD_H); ctx.stroke();
  }

  // aged edges
  const vg = ctx.createRadialGradient(CARD_W / 2, CARD_H * 0.34, 260, CARD_W / 2, CARD_H * 0.5, 1240);
  vg.addColorStop(0, 'rgba(255,255,255,0.20)');
  vg.addColorStop(1, 'rgba(120,86,32,0.11)');
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  // frames
  ctx.strokeStyle = INK;
  ctx.lineWidth = 3;
  ctx.strokeRect(44, 44, CARD_W - 88, CARD_H - 88);
  ctx.strokeStyle = 'rgba(11,61,44,0.45)';
  ctx.lineWidth = 1;
  ctx.strokeRect(56, 56, CARD_W - 112, CARD_H - 112);
  ctx.strokeStyle = 'rgba(11,61,44,0.30)';
  ctx.lineWidth = 3;
  ctx.strokeRect(66, 66, CARD_W - 132, CARD_H - 132);

  // security thread down the left inside the frame
  ctx.save();
  ctx.beginPath(); ctx.rect(76, 84, 12, CARD_H - 168); ctx.clip();
  for (let y = 84, i = 0; y < CARD_H - 84; y += 27, i++) {
    ctx.fillStyle = i % 2 ? '#e9c9d8' : MAG;
    ctx.fillRect(76, y, 12, i % 2 ? 5 : 22);
  }
  ctx.restore();

  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  // header
  ctx.font = `700 46px ${MONO}`;
  const t1 = 'NOTE', t2 = 'VAULT';
  ctx.font = `700 46px ${MONO}`;
  const w1 = [...t1].reduce((s, c) => s + ctx.measureText(c).width, 0) + 19 * (t1.length - 1);
  const w2 = [...t2].reduce((s, c) => s + ctx.measureText(c).width, 0) + 19 * (t2.length - 1);
  const hx = CARD_W / 2 - (w1 + w2) / 2;
  ctx.fillStyle = INK;
  spacedText(ctx, t1, hx, 262, 19, 'left');
  ctx.fillStyle = MAG;
  spacedText(ctx, t2, hx + w1, 262, 19, 'left');

  ctx.fillStyle = INK2;
  ctx.font = `400 19px ${MONO}`;
  spacedText(ctx, 'VAULT LEDGER · NOTE CARD', CARD_W / 2, 312, 8);

  // denomination
  ctx.fillStyle = INK2;
  ctx.font = `400 18px ${MONO}`;
  spacedText(ctx, 'DENOMINATION', CARD_W / 2, 470, 8);
  ctx.fillStyle = INK;
  ctx.font = `700 150px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.fillText('₹' + note.denomination, CARD_W / 2, 606);

  // serial
  ctx.fillStyle = INK2;
  ctx.font = `400 18px ${MONO}`;
  spacedText(ctx, 'SERIAL NUMBER', CARD_W / 2, 742, 8);
  const serialSize = fitFont(ctx, note.serial, 820, 92, '700', 14);
  ctx.fillStyle = INK;
  ctx.font = `700 ${serialSize}px ${MONO}`;
  spacedText(ctx, note.serial, CARD_W / 2, 848, 14);

  // grade stamp, double ruled, inked and tilted
  const gradeColor = GRADE_COLOR[note.grade] || INK2;
  ctx.save();
  ctx.translate(CARD_W / 2, 980);
  ctx.rotate(-6 * Math.PI / 180);
  ctx.font = `700 62px ${MONO}`;
  const gradeW = [...note.grade.toUpperCase()].reduce((s, c) => s + ctx.measureText(c).width, 0) + 6 * (note.grade.length - 1);
  const bw = gradeW + 100, bh = 140;
  ctx.strokeStyle = gradeColor;
  ctx.lineWidth = 6;
  ctx.strokeRect(-bw / 2, -bh / 2, bw, bh);
  ctx.lineWidth = 1.5;
  ctx.strokeRect(-bw / 2 + 14, -bh / 2 + 14, bw - 28, bh - 28);
  ctx.fillStyle = gradeColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  spacedText(ctx, note.grade.toUpperCase(), 0, 5, 6);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.restore();

  // reason
  ctx.fillStyle = '#12452f';
  ctx.font = `italic 400 30px ${MONO}`;
  const lines = wrapLines(ctx, note.reason, 780).slice(0, 3);
  const startY = 1136;
  lines.forEach((l, i) => {
    ctx.textAlign = 'center';
    ctx.fillText(l, CARD_W / 2, startY + i * 46);
  });

  // rule
  ctx.strokeStyle = 'rgba(11,61,44,0.45)';
  ctx.lineWidth = 2;
  ctx.setLineDash([3, 9]);
  ctx.beginPath(); ctx.moveTo(280, 1310); ctx.lineTo(CARD_W - 280, 1310); ctx.stroke();
  ctx.setLineDash([]);

  // when + flow + tag
  const flowTxt = note.direction === 'mila' ? 'mila' : 'diya';
  const when = fmtDateFull(loggedAt(note)) + ' · ' + fmtTime(loggedAt(note)) + ' · ' + flowTxt +
    (note.tag ? ' · ' + note.tag : '');
  ctx.fillStyle = INK2;
  ctx.font = `400 19px ${MONO}`;
  let whenSize = 19;
  while (ctx.measureText(when).width > 780 && whenSize > 13) {
    whenSize -= 1;
    ctx.font = `400 ${whenSize}px ${MONO}`;
  }
  ctx.textAlign = 'center';
  ctx.fillText(when, CARD_W / 2, 1366, 800);

  // grade scale: where this note sits in the ledger
  const scale = ['Common', 'Clean', 'Rare', 'Mythic'];
  const trackY = 1478;
  ctx.strokeStyle = 'rgba(11,61,44,0.22)';
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(180, trackY); ctx.lineTo(CARD_W - 180, trackY); ctx.stroke();
  ctx.font = `700 19px ${MONO}`;
  scale.forEach((g, i) => {
    const x = 180 + (i + 0.5) * ((CARD_W - 360) / 4);
    const active = g === note.grade;
    ctx.fillStyle = active ? GRADE_COLOR[g] : 'rgba(11,61,44,0.34)';
    spacedText(ctx, g.toUpperCase(), x, trackY - 26, 5);
    ctx.beginPath();
    ctx.arc(x, trackY, active ? 8 : 3.5, 0, Math.PI * 2);
    ctx.fill();
  });

  // serial fingerprint strip, derived from the serial itself
  let h = 0;
  for (const c of note.serial) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  ctx.fillStyle = 'rgba(11,61,44,0.26)';
  for (let i = 0; i < 46; i++) {
    h = (h * 1103515245 + 12345) >>> 0;
    const barH = 16 + (h % 42);
    ctx.fillRect(180 + i * 16, 1600 - barH, 6, barH);
  }

  // mark, handle, footer
  ctx.strokeStyle = 'rgba(11,61,44,0.4)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(240, 1682); ctx.lineTo(470, 1682); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(CARD_W - 470, 1682); ctx.lineTo(CARD_W - 240, 1682); ctx.stroke();
  ctx.fillStyle = 'rgba(11,61,44,0.55)';
  ctx.font = `400 22px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.fillText('❖', CARD_W / 2, 1690);

  ctx.fillStyle = INK;
  ctx.font = `700 40px ${MONO}`;
  spacedText(ctx, handle || HANDLE_DEFAULT, CARD_W / 2, 1762, 4);
  ctx.fillStyle = 'rgba(11,61,44,0.55)';
  ctx.font = `400 16px ${MONO}`;
  spacedText(ctx, 'NOTE VAULT · CURRENCY NOTE LEDGER', CARD_W / 2, 1808, 6);
  ctx.textAlign = 'left';

  return canvas;
}

function openCard(note) {
  state.cardNote = note;
  const wrap = $('#cardPreview');
  wrap.innerHTML = '';
  wrap.appendChild(drawCard(note, state.handle));
  $('#cardModal').classList.remove('hidden');
}

function closeCard() {
  $('#cardModal').classList.add('hidden');
  state.cardNote = null;
}

function cardBlob(note) {
  const canvas = drawCard(note, state.handle);
  return new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
}

document.addEventListener('DOMContentLoaded', () => {
  $('#cardDownload').addEventListener('click', async () => {
    if (!state.cardNote) return;
    const blob = await cardBlob(state.cardNote);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `notevault-${state.cardNote.serial}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('card saved');
  });

  $('#cardShare').addEventListener('click', async () => {
    if (!state.cardNote) return;
    const blob = await cardBlob(state.cardNote);
    const file = new File([blob], `notevault-${state.cardNote.serial}.png`, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file],
          text: `₹${state.cardNote.denomination} · ${state.cardNote.grade} · ${state.cardNote.serial}`
        });
      } catch (e) { /* user cancelled */ }
    } else {
      toast('sharing not supported, use download');
    }
  });
});
