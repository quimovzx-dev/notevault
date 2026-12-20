'use strict';
/* ============================================================
   NOTE VAULT — cloud transport
   ------------------------------------------------------------
   Supabase over plain fetch: no SDK, no CDN, no build step.

     auth   POST /auth/v1/otp              email magic link
            POST /auth/v1/token           refresh
            GET  /auth/v1/user            current user
            POST /auth/v1/logout
     data   /rest/v1/<table>              PostgREST, anon key + RLS

   The anon key is the only key here. Row level security decides
   what each signed-in user can read and write.
   ============================================================ */

const SESSION_KEY = 'nv-session';

const Cloud = {
  session: null,
  lastError: '',

  get configured() {
    return !!(NV_CONFIG.SUPABASE_URL && NV_CONFIG.SUPABASE_ANON_KEY);
  },
  get signedIn() {
    return !!(this.session && this.session.access_token);
  },
  get userId() {
    return this.session && this.session.user ? this.session.user.id : null;
  },
  get email() {
    return this.session && this.session.user ? this.session.user.email : '';
  },

  /* ---------- session ---------- */
  loadSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      this.session = raw ? JSON.parse(raw) : null;
    } catch (e) {
      this.session = null;
    }
    if (this.session && !this.session.user) this.session.user = { id: null, email: '' };
    return this.session;
  },
  saveSession(s) {
    this.session = s;
    try {
      if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
      else localStorage.removeItem(SESSION_KEY);
    } catch (e) { /* private mode */ }
  },

  /* magic link lands back with #access_token=... ; keep it, then clean the url */
  captureRedirect() {
    const h = location.hash || '';
    if (h.indexOf('access_token=') === -1) return false;
    const p = new URLSearchParams(h.slice(1));
    const access = p.get('access_token');
    if (!access) return false;
    const expires = parseInt(p.get('expires_in') || '3600', 10);
    this.saveSession({
      access_token: access,
      refresh_token: p.get('refresh_token') || '',
      expires_at: Date.now() + expires * 1000 - 5000,
      user: { id: null, email: '' }
    });
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* file:// */ }
    return true;
  },

  /* ---------- auth ---------- */
  async authPost(path, body, bearer) {
    const headers = { apikey: NV_CONFIG.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' };
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    const res = await fetch(NV_CONFIG.SUPABASE_URL + path, {
      method: 'POST', headers, body: JSON.stringify(body || {})
    });
    return this._json(res, 'auth');
  },

  async _json(res, tag) {
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
    if (!res.ok) {
      const msg = (data && (data.msg || data.error_description || data.message || data.error || data.hint)) || (tag + ' ' + res.status);
      const err = new Error(String(msg));
      err.status = res.status;
      throw err;
    }
    return data;
  },

  _setSessionFromAuth(data) {
    this.saveSession({
      access_token: data.access_token,
      refresh_token: data.refresh_token || '',
      expires_at: Date.now() + (data.expires_in || 3600) * 1000 - 5000,
      user: data.user ? { id: data.user.id, email: data.user.email } : { id: null, email: '' }
    });
  },

  async signInPassword(email, password) {
    const data = await this.authPost('/auth/v1/token?grant_type=password', { email, password });
    this._setSessionFromAuth(data);
    return data;
  },

  /* returns { session: true } when signed in, { session: false } when the
     project still wants the address confirmed by email first */
  async signUp(email, password) {
    const data = await this.authPost('/auth/v1/signup', { email, password });
    if (data && data.access_token) {
      this._setSessionFromAuth(data);
      return { session: true, user: data.user || null };
    }
    return { session: false, user: (data && data.user) || null };
  },

  async sendMagicLink(email) {
    const redirect = NV_CONFIG.AUTH_REDIRECT || (location.origin + location.pathname);
    const q = '?redirect_to=' + encodeURIComponent(redirect);
    return this.authPost('/auth/v1/otp' + q, {
      email: email,
      create_user: true,
      options: { email_redirect_to: redirect }
    });
  },

  async refreshIfNeeded() {
    if (!this.signedIn) throw new Error('not signed in');
    const s = this.session;
    if (s.expires_at && s.expires_at > Date.now() + 30000) return;
    if (!s.refresh_token) { this.saveSession(null); throw new Error('session expired'); }
    try {
      const data = await this.authPost('/auth/v1/token?grant_type=refresh_token', { refresh_token: s.refresh_token });
      this.saveSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token || s.refresh_token,
        expires_at: Date.now() + (data.expires_in || 3600) * 1000 - 5000,
        user: data.user ? { id: data.user.id, email: data.user.email } : s.user
      });
    } catch (e) {
      this.saveSession(null);
      throw e;
    }
  },

  async fetchUser() {
    await this.refreshIfNeeded();
    const res = await fetch(NV_CONFIG.SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: NV_CONFIG.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + this.session.access_token }
    });
    const user = await this._json(res, 'user');
    if (user && user.id) {
      this.session.user = { id: user.id, email: user.email || '' };
      this.saveSession(this.session);
    }
    return user;
  },

  async signOut() {
    const token = this.session && this.session.access_token;
    this.saveSession(null);
    if (!token) return;
    try {
      await fetch(NV_CONFIG.SUPABASE_URL + '/auth/v1/logout', {
        method: 'POST',
        headers: { apikey: NV_CONFIG.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token }
      });
    } catch (e) { /* offline is fine, the token is already dropped here */ }
  },

  /* ---------- data ---------- */
  async rest(path, opts = {}) {
    await this.refreshIfNeeded();
    const headers = Object.assign({
      apikey: NV_CONFIG.SUPABASE_ANON_KEY,
      Authorization: 'Bearer ' + this.session.access_token,
      'Content-Type': 'application/json'
    }, opts.headers || {});
    const res = await fetch(NV_CONFIG.SUPABASE_URL + '/rest/v1' + path, Object.assign({}, opts, { headers }));
    return this._json(res, 'rest');
  },

  async getProfile() {
    const uid = this.userId;
    if (!uid) return null;
    const rows = await this.rest('/' + NV_CONFIG.TABLES.profiles + '?select=*&id=eq.' + encodeURIComponent(uid));
    return (rows && rows[0]) || null;
  },

  async saveProfile(patch) {
    const uid = this.userId;
    if (!uid) throw new Error('not signed in');
    const rows = await this.rest('/' + NV_CONFIG.TABLES.profiles + '?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify([Object.assign({ id: uid }, patch)])
    });
    return (rows && rows[0]) || null;
  },

  async pushNotes(rows) {
    if (!rows.length) return [];
    return this.rest('/' + NV_CONFIG.TABLES.notes + '?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(rows)
    });
  },

  async pullNotes() {
    const uid = this.userId;
    if (!uid) return [];
    return this.rest('/' + NV_CONFIG.TABLES.notes + '?select=*&user_id=eq.' + encodeURIComponent(uid) +
      '&order=client_logged_at.asc');
  },

  /* the owner allowlist lives in the database, not in the client */
  async amIOwner() {
    if (!this.signedIn) return false;
    try {
      return (await this.rest('/rpc/is_owner', { method: 'POST', body: '{}' })) === true;
    } catch (e) {
      return false;
    }
  },

  async adminProfiles() {
    return this.rest('/' + NV_CONFIG.TABLES.profiles + '?select=*&order=created_at.asc');
  },

  async adminNotes() {
    return this.rest('/' + NV_CONFIG.TABLES.notes + '?select=*&order=client_logged_at.desc');
  }
};
