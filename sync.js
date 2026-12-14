// Cloud sync via Supabase (Postgres). The app stays offline-first (localStorage is the working copy);
// this file mirrors it row-by-row to the tables in schema.sql.
//
// How it works: after each sync we remember a snapshot of every row as the server has it. A sync cycle is
//   1. push  - rows that differ from the snapshot are upserted; rows missing locally are soft-deleted
//   2. pull  - rows the server changed since our cursor are merged in (never over a local unpushed edit)
// Conflicts are per row: if two devices edit the same row, the one that syncs last wins.
import { supabaseConfig } from './supabase-config.js';

const $ = id => document.getElementById(id);
const bridge = () => window.plannerBridge;
const SDK = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
const PAGE = 1000;

// app state <-> table rows
const TABLES = [
  { name: 'chit_funds', key: 'id', cols: ['id', 'name', 'start_month', 'amounts', 'stop_month', 'position'],
    rows: s => s.chits.map((c, i) => ({ id: c.id, name: c.name, start_month: c.start, amounts: c.amounts.map(Number), stop_month: c.stop || '', position: i })) },
  { name: 'fixed_spends', key: 'id', cols: ['id', 'name', 'start_month', 'end_month', 'history', 'position'],
    rows: s => s.fixed.map((f, i) => ({ id: f.id, name: f.name, start_month: f.start || '', end_month: f.end || '', history: f.history.map(h => ({ from: h.from, amount: Number(h.amount) })), position: i })) },
  { name: 'salary_history', key: 'from_month', cols: ['from_month', 'amount'],
    rows: s => s.salary.map(e => ({ from_month: e.from, amount: Number(e.amount) })) },
  { name: 'expenses', key: 'id', cols: ['id', 'month', 'description', 'amount'],
    rows: s => s.extras.map(e => ({ id: e.id, month: e.month, description: e.desc, amount: Number(e.amount) })) },
];

function buildState(maps) {
  const list = t => [...maps[t].values()];
  const byPos = (a, b) => a.position - b.position || (a.id < b.id ? -1 : 1);
  return {
    chits: list('chit_funds').sort(byPos).map(r => ({ id: r.id, name: r.name, start: r.start_month, amounts: r.amounts, stop: r.stop_month })),
    fixed: list('fixed_spends').sort(byPos).map(r => ({ id: r.id, name: r.name, start: r.start_month, end: r.end_month, history: r.history })),
    salary: list('salary_history').sort((a, b) => (a.from_month < b.from_month ? -1 : 1)).map(r => ({ from: r.from_month, amount: r.amount })),
    extras: list('expenses').map(r => ({ id: r.id, month: r.month, desc: r.description, amount: r.amount })),
  };
}

// a row as the server returned it -> just our columns, in a comparable shape
const pick = (r, T) => Object.fromEntries(T.cols.map(c => [c, c === 'amount' ? Number(r[c]) : r[c]]));
// JSON with sorted keys, so rows compare equal however Postgres (jsonb) reorders them
const stable = v => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const localMaps = () => {
  const s = bridge().get();
  return Object.fromEntries(TABLES.map(T => [T.name, new Map(T.rows(s).map(r => [String(r[T.key]), r]))]));
};
const toSnap = maps => Object.fromEntries(TABLES.map(T => [T.name, Object.fromEntries([...maps[T.name]].map(([k, r]) => [k, stable(r)]))]));
const countRows = maps => TABLES.reduce((n, T) => n + maps[T.name].size, 0);
const ok = res => { if (res.error) throw res.error; return res.data; };
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));

if (supabaseConfig.url && supabaseConfig.anonKey && bridge()) init();

function setStatus(kind, text) {
  $('syncDot').className = 'dot' + (kind ? ' ' + kind : '');
  $('syncLabel').textContent = text;
  $('syncState').textContent = { ok: 'Everything is saved to your account.', busy: 'Syncing…', err: text }[kind] || '';
}

async function init() {
  $('btnSync').hidden = false;

  let sb;
  try {
    const { createClient } = await import(SDK);
    sb = createClient(new URL(supabaseConfig.url).origin, supabaseConfig.anonKey); // origin only: ignores a pasted /rest/v1/ suffix
  } catch (e) { // offline and the library isn't cached yet: try again when the connection returns
    setStatus('busy', 'Offline');
    window.addEventListener('online', init, { once: true });
    return;
  }

  let user = null, snap = null, cursor = {}, channel = null;
  let running = false, again = false, linking = false, timer = null;

  const storeKey = () => 'expense-planner-sync-' + user.id;
  const saveMeta = () => { try { localStorage.setItem(storeKey(), JSON.stringify({ snap, cursor })); } catch (e) {} };
  const loadMeta = () => { try { const m = JSON.parse(localStorage.getItem(storeKey())); return m && m.snap ? m : null; } catch (e) { return null; } };

  // ----- status + dialog -----
  function idleStatus() {
    if (!user) return setStatus('', 'Sync');
    if (!navigator.onLine) return setStatus('busy', 'Offline');
    setStatus('ok', 'Synced');
  }
  function renderDialog() {
    $('syncOut').hidden = !!user; $('syncIn').hidden = !user;
    $('syncUser').textContent = user ? user.email : '';
    $('aErr').textContent = '';
    $('saveNote').textContent = user ? 'Data is saved on this device and synced to your account.' : 'Data is saved on this device.';
  }
  $('btnSync').onclick = () => { renderDialog(); $('syncDlg').showModal(); };
  $('aClose').onclick = $('sClose').onclick = () => $('syncDlg').close();

  function fail(e) {
    const m = String((e && e.message) || e);
    if (!navigator.onLine || /fetch|network/i.test(m)) setStatus('busy', 'Offline');
    else setStatus('err', 'Sync error: ' + m);
  }

  // ----- reading from the server -----
  async function fetchRows(T, { since, liveOnly }) {
    const out = [];
    for (let from = 0; ; from += PAGE) {
      let q = sb.from(T.name).select('*').order('updated_at', { ascending: true }).order(T.key).range(from, from + PAGE - 1);
      if (since) q = q.gte('updated_at', since); // >= so rows sharing the cursor's timestamp aren't missed
      if (liveOnly) q = q.is('deleted_at', null);
      const data = ok(await q);
      out.push(...data);
      if (data.length < PAGE) return out;
    }
  }
  async function fetchAllLive() {
    const maps = {};
    for (const T of TABLES) maps[T.name] = new Map((await fetchRows(T, { liveOnly: true })).map(r => [String(r[T.key]), pick(r, T)]));
    return maps;
  }

  // ----- one sync cycle -----
  async function cycle() {
    // 1. push local changes
    const local = localMaps();
    for (const T of TABLES) {
      const L = local[T.name], S = (snap[T.name] = snap[T.name] || {});
      const up = [...L].filter(([k, r]) => S[k] !== stable(r)).map(([, r]) => r);
      const del = Object.keys(S).filter(k => !L.has(k));
      for (const part of chunks(up, 500)) {
        ok(await sb.from(T.name).upsert(part.map(r => ({ ...r, user_id: user.id, deleted_at: null })), { onConflict: 'user_id,' + T.key }));
        part.forEach(r => { S[r[T.key]] = stable(r); });
      }
      for (const part of chunks(del, 200)) {
        ok(await sb.from(T.name).update({ deleted_at: new Date().toISOString() }).eq('user_id', user.id).in(T.key, part));
        part.forEach(k => { delete S[k]; });
      }
      saveMeta();
    }

    // 2. pull what other devices changed
    const incoming = {};
    for (const T of TABLES) incoming[T.name] = await fetchRows(T, { since: cursor[T.name] });

    // merge into the app's CURRENT data (it may have been edited while we waited on the network)
    const now = localMaps();
    let changed = false;
    for (const T of TABLES) {
      const S = snap[T.name], M = now[T.name];
      for (const r of incoming[T.name]) {
        const k = String(r[T.key]);
        if (r.updated_at > (cursor[T.name] || '')) cursor[T.name] = r.updated_at;
        const editedHere = M.has(k) ? S[k] !== stable(M.get(k)) : k in S; // unpushed edit, or unpushed delete
        if (editedHere) continue; // ours wins; it is pushed on the next cycle
        if (r.deleted_at) {
          if (M.delete(k)) changed = true;
          delete S[k];
        } else {
          const row = pick(r, T), str = stable(row);
          if (!M.has(k) || stable(M.get(k)) !== str) { M.set(k, row); changed = true; }
          S[k] = str;
        }
      }
    }
    saveMeta();
    if (changed) bridge().replace(buildState(now));
  }

  async function syncNow() {
    if (!user || !snap) return;
    if (running) { again = true; return; }
    running = true;
    try {
      do { again = false; setStatus('busy', 'Syncing…'); await cycle(); } while (again);
      idleStatus();
    } catch (e) { fail(e); } finally { running = false; }
  }
  const schedule = (ms = 700) => { clearTimeout(timer); timer = setTimeout(kick, ms); };
  const kick = () => (snap ? syncNow() : user && link());

  // ----- first sign-in on this device -----
  function choose(remote, local) {
    const d = m => `${m.chit_funds.size} chit funds, ${m.fixed_spends.size} fixed spends, ${m.expenses.size} extra spends`;
    $('conflictMsg').textContent = `This device has ${d(local)}. Your account has ${d(remote)}. What should happen?`;
    const dlg = $('conflictDlg');
    dlg.oncancel = e => e.preventDefault(); // must pick one
    return new Promise(resolve => {
      for (const side of ['Merge', 'Cloud', 'Local']) $('use' + side).onclick = () => { dlg.close(); resolve(side.toLowerCase()); };
      dlg.showModal();
    });
  }

  async function link() {
    if (linking || !user) return;
    linking = true;
    const u = user;
    try {
      const meta = loadMeta();
      if (meta) { snap = meta.snap; cursor = meta.cursor || {}; }
      else {
        setStatus('busy', 'Syncing…');
        const remote = await fetchAllLive(), local = localMaps();
        let s = {}; // empty snapshot = "merge": push everything here, pull everything there
        if (countRows(remote) && countRows(local) && stable(toSnap(remote)) !== stable(toSnap(local))) {
          const side = await choose(remote, local);
          if (user !== u) return;
          if (side === 'cloud') { bridge().replace(buildState(remote)); s = toSnap(remote); }
          else if (side === 'local') s = toSnap(remote); // cloud-only rows then look "deleted here" and get removed
        }
        snap = s; cursor = {}; saveMeta();
      }
      subscribe();
      await syncNow();
    } catch (e) { snap = null; fail(e); } finally { linking = false; }
  }

  // ----- triggers -----
  function subscribe() {
    if (channel) sb.removeChannel(channel);
    channel = sb.channel('planner-' + user.id);
    for (const T of TABLES) channel.on('postgres_changes', { event: '*', schema: 'public', table: T.name, filter: 'user_id=eq.' + user.id }, () => schedule(200));
    channel.subscribe();
  }
  window.addEventListener('planner:saved', () => { if (user) { setStatus('busy', 'Syncing…'); schedule(); } });
  window.addEventListener('online', () => { idleStatus(); if (user) schedule(0); });
  window.addEventListener('offline', idleStatus);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && user) schedule(0); });
  setInterval(() => { if (!document.hidden && user && navigator.onLine) schedule(0); }, 60000); // safety net if realtime drops

  // ----- sign in / out -----
  function end() {
    if (channel) sb.removeChannel(channel);
    clearTimeout(timer);
    channel = null; user = null; snap = null; cursor = {};
  }
  sb.auth.onAuthStateChange((_event, session) => {
    const u = session && session.user;
    if ((u && u.id) === (user && user.id)) return; // token refresh etc.
    setTimeout(() => { end(); if (u) { user = u; link(); } idleStatus(); renderDialog(); }, 0); // not inside the callback (supabase-js would deadlock)
  });

  const msg = (text, good) => { $('aErr').className = good ? 'msg-ok' : 'msg-err'; $('aErr').textContent = text; };
  const friendly = e => (/fetch|network/i.test(e.message) ? 'No internet connection.' : e.message);
  const creds = () => ({ email: $('aEmail').value.trim(), password: $('aPass').value });
  $('authForm').onsubmit = async e => {
    e.preventDefault(); msg('');
    const { error } = await sb.auth.signInWithPassword(creds());
    if (error) return msg(friendly(error));
    $('aPass').value = ''; $('syncDlg').close();
  };
  $('aCreate').onclick = async () => {
    if (!$('authForm').reportValidity()) return;
    msg('');
    const { data, error } = await sb.auth.signUp(creds());
    if (error) return msg(friendly(error));
    if (!data.session) return msg('Account created. Check your email to confirm it, then press Sign in.', true);
    $('aPass').value = ''; $('syncDlg').close();
  };
  $('sOut').onclick = async () => { await sb.auth.signOut(); $('syncDlg').close(); };
  $('sNow').onclick = () => kick();

  idleStatus();
}
