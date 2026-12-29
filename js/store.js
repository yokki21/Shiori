// Estado de la biblioteca, guardado local (IndexedDB) y nube (Firebase).

import { db } from './db.js';
import { initSync, pushComic, pushDelete, pushSeries } from './sync.js';
import { today, seriesKey } from './util.js';

export const state = {
  comics: [],
  seriesMeta: new Map(), // clave de serie → { key, name, total, finished, updatedAt }
  deleted: {}, // id → fecha de borrado (para que los borrados lleguen a la nube)
  settings: { autoAdd: true, lastType: 'manga', sort: 'recent', googleKey: '' },
  user: null,
  profile: { username: '', photo: '' }, // de la cuenta: nombre de usuario único y foto
  syncStatus: '',
};

// Índices para no recorrer la colección entera en cada búsqueda
const idx = { byId: new Map(), byIsbn: new Map() };
let version = 0;
const listeners = new Set();

export const getVersion = () => version;
export const onChange = (fn) => listeners.add(fn);
function changed() {
  version++;
  listeners.forEach((fn) => fn());
}
function reindex() {
  idx.byId = new Map(state.comics.map((c) => [c.id, c]));
  idx.byIsbn = new Map(state.comics.filter((c) => c.isbn).map((c) => [c.isbn, c]));
}
function indexOne(c) {
  idx.byId.set(c.id, c);
  if (c.isbn) idx.byIsbn.set(c.isbn, c);
}
function unindex(c) {
  if (!c) return;
  idx.byId.delete(c.id);
  if (c.isbn && idx.byIsbn.get(c.isbn) === c) idx.byIsbn.delete(c.isbn);
}

// Cambios que la nube aún no ha confirmado: { id: updatedAt }. Se guarda en el dispositivo, así que si se
// cierra la app sin conexión se suben la próxima vez.
let pending = {};
const savePending = () => db.setKv('pending', pending);
function markPending(id, at) { pending[id] = at; return savePending(); }
async function clearPending(list) {
  let n = 0;
  for (const [id, at] of list) if (pending[id] && pending[id] <= at) { delete pending[id]; n++; }
  if (n) await savePending();
}

export const byId = (id) => idx.byId.get(id);
export const byIsbn = (code) => idx.byIsbn.get(code);

// Cómic que ya está en Shiori (en la colección o en deseados) con el mismo ISBN o serie y número
export function findAny(it) {
  if (it.isbn && byIsbn(it.isbn)) return byIsbn(it.isbn);
  const k = seriesKey(it.series || '');
  if (!k || it.number == null) return null;
  return state.comics.find((c) => c.number === it.number && seriesKey(c.series || '') === k) || null;
}
export const byIssue = (issn, n) => state.comics.find((c) => c.issn === issn && c.number === n && c.status !== 'deseo');

let ownedCache = { v: -1, list: [] };
// La colección (los cómics de la antigua lista «Lo quiero» se guardan pero no se muestran)
export function owned() {
  if (ownedCache.v !== version) ownedCache = { v: version, list: state.comics.filter((c) => c.status !== 'deseo') };
  return ownedCache.list;
}

let wantedCache = { v: -1, list: [] };
// Deseados: cómics que quieres y aún no tienes (estado «deseo»)
export function wanted() {
  if (wantedCache.v !== version) wantedCache = { v: version, list: state.comics.filter((c) => c.status === 'deseo') };
  return wantedCache.list;
}

export async function loadStore() {
  const [comics, series, settings, deleted] = await Promise.all([
    db.all('comics'), db.all('series'), db.getKv('settings'), db.getKv('deleted'),
  ]);
  // Ajustes de versiones anteriores, guardados por separado
  const legacy = settings ? {} : {
    autoAdd: await db.getKv('autoAdd'), lastType: await db.getKv('lastType'),
    sort: await db.getKv('sort'), googleKey: await db.getKv('googleKey'),
  };
  Object.assign(state.settings, Object.fromEntries(Object.entries({ ...legacy, ...(settings || {}) }).filter(([, v]) => v != null)));
  state.comics = comics.map(migrate);
  for (const s of series) state.seriesMeta.set(s.key, s);
  state.deleted = deleted || {};
  pending = (await db.getKv('pending')) || {};
  Object.assign(state.profile, (await db.getKv('profile')) || {});
  reindex();
  // Guarda las migraciones que haya hecho falta
  const fixed = state.comics.filter((c, i) => c !== comics[i]);
  if (fixed.length) await db.putMany('comics', fixed);
  changed();
}

// Lectura simplificada a leído / sin leer; ISSN que se guardó como ISBN en versiones viejas
function migrate(c) {
  let out = c;
  if (c.reading === 'leyendo') out = { ...out, reading: 'pendiente' };
  if (/^977\d{10}$/.test(c.isbn || '')) out = { ...out, barcode: c.isbn, isbn: '' };
  return out;
}

export async function setSetting(key, value) {
  state.settings[key] = value;
  await db.setKv('settings', state.settings);
}

export async function saveComic(c) {
  c.updatedAt = Date.now();
  if (!c.reading) c.reading = 'pendiente';
  if (!c.status) c.status = 'coleccion';
  await db.put('comics', c);
  const i = state.comics.findIndex((x) => x.id === c.id);
  if (i >= 0) { unindex(state.comics[i]); state.comics[i] = c; } else state.comics.push(c);
  indexOne(c);
  if (state.deleted[c.id]) { delete state.deleted[c.id]; db.setKv('deleted', state.deleted); }
  await markPending(c.id, c.updatedAt);
  pushComic(c);
  requestPersistence();
  changed();
  return c;
}

export async function removeComic(id) {
  const c = byId(id);
  await db.del('comics', id);
  state.comics = state.comics.filter((x) => x.id !== id);
  unindex(c);
  const at = Date.now();
  state.deleted[id] = at;
  db.setKv('deleted', state.deleted);
  await markPending(id, at);
  pushDelete(id, at);
  changed();
}

export async function setRead(c, read) {
  return saveComic({ ...c, reading: read ? 'leido' : 'pendiente', readAt: read ? (c.readAt || today()) : null });
}

// Un deseado que ya tienes: pasa a la colección con la fecha de compra de hoy
export async function wishToOwned(c) {
  const now = Date.now();
  return saveComic({ ...c, status: 'coleccion', purchaseDate: today(), createdAt: now });
}

export async function setProfile(p) {
  Object.assign(state.profile, p);
  await db.setKv('profile', state.profile);
  changed();
}

export async function saveSeriesMeta(meta) {
  meta.updatedAt = Date.now();
  await db.put('series', meta);
  state.seriesMeta.set(meta.key, meta);
  pushSeries(meta);
  changed();
}

// Borra la biblioteca SOLO de este dispositivo (la nube no se toca)
export async function wipeLocal() {
  await Promise.all([db.clear('comics'), db.clear('series')]);
  await db.setKv('deleted', {});
  await db.setKv('owner', null);
  await db.setKv('lastSync', null);
  await db.setKv('sync2', null);
  pending = {};
  await savePending();
  state.comics = [];
  state.seriesMeta.clear();
  state.deleted = {};
  state.profile = { username: '', photo: '' };
  await db.setKv('profile', null);
  reindex();
  changed();
}

let persistAsked = false;
function requestPersistence() {
  if (persistAsked || !navigator.storage?.persist) return;
  persistAsked = true;
  navigator.storage.persist().catch(() => {});
}

// ---------- Copia de seguridad ----------
export function backupFile() {
  const data = { app: 'shiori', version: 2, exportedAt: new Date().toISOString(), comics: state.comics, series: [...state.seriesMeta.values()] };
  return new File([JSON.stringify(data)], `shiori-${today()}.json`, { type: 'application/json' });
}

export function parseBackup(text) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || data.app !== 'shiori' || !Array.isArray(data.comics)) return null;
  return data;
}

// Se queda con la versión más reciente de cada cómic: una copia vieja no deshace cambios nuevos
export async function importBackup(data) {
  let added = 0, updated = 0, kept = 0;
  const writes = [];
  for (const raw of data.comics) {
    if (!raw || typeof raw.id !== 'string') continue;
    const c = migrate({ ...raw });
    const cur = byId(c.id) || (c.isbn ? byIsbn(c.isbn) : null);
    if (cur) {
      if ((c.updatedAt || 0) <= (cur.updatedAt || 0)) { kept++; continue; }
      c.id = cur.id;
      updated++;
    } else {
      if (state.deleted[c.id] && state.deleted[c.id] >= (c.updatedAt || 0)) { kept++; continue; }
      added++;
    }
    writes.push(c);
  }
  await db.putMany('comics', writes);
  for (const c of writes) {
    const i = state.comics.findIndex((x) => x.id === c.id);
    if (i >= 0) state.comics[i] = c; else state.comics.push(c);
    pending[c.id] = c.updatedAt || 0;
    pushComic(c);
  }
  await savePending();
  for (const s of data.series || []) {
    if (!s?.key) continue;
    const cur = state.seriesMeta.get(s.key);
    if (cur && (cur.updatedAt || 0) >= (s.updatedAt || 0)) continue;
    await db.put('series', s);
    state.seriesMeta.set(s.key, s);
    pushSeries(s);
  }
  reindex();
  changed();
  return { added, updated, kept };
}

// ---------- Nube ----------
export function startCloud({ onUser, onStatus, onSynced, onProfile }) {
  return initSync({
    getLocal: () => ({ comics: state.comics, series: state.seriesMeta, deleted: state.deleted }),
    // Los datos del móvil pertenecen a una cuenta: si entra otra, no se mezclan
    async beforeSync(user) {
      const owner = await db.getKv('owner');
      if (owner && owner !== user.uid) await wipeLocal();
      await db.setKv('owner', user.uid);
    },
    getLastSync: async (uid) => ((await db.getKv('sync2')) || {})[uid] || {},
    setLastSync: async (uid, v) => { const m = (await db.getKv('sync2')) || {}; m[uid] = v; await db.setKv('sync2', m); },
    getPending: () => pending,
    clearPending,
    async applyComic(c) {
      const m = migrate(c);
      await db.put('comics', m);
      const i = state.comics.findIndex((x) => x.id === m.id);
      if (i >= 0) { unindex(state.comics[i]); state.comics[i] = m; } else state.comics.push(m);
      indexOne(m);
      if (state.deleted[m.id]) { delete state.deleted[m.id]; db.setKv('deleted', state.deleted); }
      changed();
    },
    async applyDelete(id) {
      const c = byId(id);
      if (!c) return;
      await db.del('comics', id);
      state.comics = state.comics.filter((x) => x.id !== id);
      unindex(c);
      changed();
    },
    async applySeries(meta) {
      await db.put('series', meta);
      state.seriesMeta.set(meta.key, meta);
      changed();
    },
    onUser(u) {
      state.user = u;
      if (!u) { state.profile = { username: '', photo: '' }; db.setKv('profile', null); }
      onUser?.(u);
    },
    async onProfile(p) { await setProfile(p); onProfile?.(p); },
    onStatus(t) { state.syncStatus = t; onStatus?.(t); },
    onSynced,
  });
}
