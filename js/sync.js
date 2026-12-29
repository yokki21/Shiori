// Cuentas y sincronización en la nube con Firebase (Authentication + Firestore).
//
// La biblioteca vive en el dispositivo (IndexedDB) y funciona sin conexión;
// con la sesión iniciada, cada cambio se copia a la cuenta y los cambios de
// otros dispositivos llegan en tiempo real.
//
// Datos en Firestore:
//   users/{uid}/comics/{id}    un documento por cómic (borrados: { deleted: true })
//   users/{uid}/series/{key}   datos de serie (total de tomos, terminada)
//   users/{uid}                perfil: nombre de usuario y foto (reducida, en el propio documento)
//   usernames/{nombre}         { uid }: reserva el nombre para que sea único
// Conflictos: gana la versión con `updatedAt` más reciente (la hora del cambio en el dispositivo).
// Al abrir la app solo se descargan los cambios desde la última vez, según `syncedAt`: la hora del
// servidor al recibir el cambio. Con `updatedAt` se perdían los cambios hechos sin conexión y subidos
// días después, porque llegaban con una fecha anterior a la última sincronización de los demás.
// Lo que falta por subir se apunta en `pending` hasta que el servidor lo confirma, y cada pocos días
// se compara la colección entera por si acaso.

import { FIREBASE_CONFIG } from './config.js';

const SDK = 'https://www.gstatic.com/firebasejs/10.12.2';
const MARGIN = 5 * 60 * 1000;
const DAY = 24 * 3600 * 1000;
const FULL_EVERY = 3 * DAY; // cada cuánto se compara la colección entera
const BATCH_DOCS = 100;     // las fotos de portada pesan: lotes pequeños para no pasar del máximo de Firestore

export const syncAvailable = !!(FIREBASE_CONFIG && FIREBASE_CONFIG.apiKey);

let fb = null;
let auth = null;
let fs = null;
let user = null;
let hooks = {};
let unsubs = [];

export async function initSync(h) {
  hooks = h;
  if (!syncAvailable) return;
  try {
    const [app, a, f] = await Promise.all([
      import(`${SDK}/firebase-app.js`),
      import(`${SDK}/firebase-auth.js`),
      import(`${SDK}/firebase-firestore.js`),
    ]);
    fb = { ...app, ...a, ...f };
    const instance = fb.initializeApp(FIREBASE_CONFIG);
    auth = fb.getAuth(instance);
    fs = fb.getFirestore(instance);
    fb.onAuthStateChanged(auth, async (u) => {
      stopListening();
      user = u;
      if (u) await hooks.beforeSync?.(u);
      hooks.onUser?.(u);
      if (u) loadProfile().then((p) => p && hooks.onProfile?.(p)).catch(() => {});
      if (u) await startSync();
    });
  } catch (e) {
    console.warn('No se ha podido cargar Firebase', e);
    hooks.onStatus?.('No se ha podido conectar con el servidor de cuentas.');
  }
}

// ---------- Acceso ----------
const AUTH_ERRORS = {
  'auth/invalid-email': 'Ese correo no es válido.',
  'auth/missing-password': 'Escribe la contraseña.',
  'auth/weak-password': 'La contraseña tiene que tener al menos 6 caracteres.',
  'auth/email-already-in-use': 'Ya hay una cuenta con ese correo. Pulsa «Entrar».',
  'auth/invalid-credential': 'Correo o contraseña incorrectos.',
  'auth/wrong-password': 'Correo o contraseña incorrectos.',
  'auth/user-not-found': 'No hay ninguna cuenta con ese correo. Pulsa «Crear cuenta».',
  'auth/too-many-requests': 'Demasiados intentos. Espera un poco y vuelve a probar.',
  'auth/network-request-failed': 'Sin conexión. Inténtalo cuando tengas internet.',
  'auth/popup-closed-by-user': 'Has cerrado la ventana de Google antes de terminar.',
  'auth/popup-blocked': 'El navegador ha bloqueado la ventana de Google. Usa correo y contraseña.',
  'auth/operation-not-supported-in-this-environment': 'Aquí no se puede entrar con Google. Usa correo y contraseña.',
};
export const authMessage = (e) => AUTH_ERRORS[e?.code] || 'No se ha podido completar. Vuelve a intentarlo.';

export const signUp = (email, pass) => fb.createUserWithEmailAndPassword(auth, email, pass);
export const signIn = (email, pass) => fb.signInWithEmailAndPassword(auth, email, pass);
export const signInGoogle = () => fb.signInWithPopup(auth, new fb.GoogleAuthProvider());
export const resetPassword = (email) => fb.sendPasswordResetEmail(auth, email);
export async function signOutUser() {
  stopListening();
  await fb.signOut(auth);
}

// ---------- Perfil: nombre de usuario único y foto ----------
export const USERNAME_RE = /^[a-z0-9_.]{3,20}$/;
const userDoc = () => fb.doc(fs, 'users', user.uid);
const nameDoc = (n) => fb.doc(fs, 'usernames', n);

export async function loadProfile() {
  if (!user) return null;
  const snap = await fb.getDoc(userDoc());
  const d = snap.exists() ? snap.data() : {};
  return { username: d.username || '', photo: d.photo || '' };
}

export async function usernameFree(name) {
  const snap = await fb.getDoc(nameDoc(name));
  return !snap.exists() || snap.data().uid === user?.uid;
}

// Reserva el nombre y libera el anterior en una sola operación: si otro lo coge a la vez, falla
export async function claimUsername(name, old) {
  if (!user) throw Object.assign(new Error('Sin sesión'), { code: 'no-user' });
  if (!USERNAME_RE.test(name)) throw Object.assign(new Error('Formato'), { code: 'bad-name' });
  await fb.runTransaction(fs, async (tx) => {
    const cur = await tx.get(nameDoc(name));
    if (cur.exists() && cur.data().uid !== user.uid) throw Object.assign(new Error('Cogido'), { code: 'taken' });
    if (!cur.exists()) tx.set(nameDoc(name), { uid: user.uid });
    if (old && old !== name) tx.delete(nameDoc(old));
    tx.set(userDoc(), { username: name, updatedAt: Date.now() }, { merge: true });
  });
}

export async function savePhoto(photo) {
  if (!user) return;
  await fb.setDoc(userDoc(), { photo: photo || '', updatedAt: Date.now() }, { merge: true });
}

// ---------- Sincronización ----------
const clean = (o) => JSON.parse(JSON.stringify(o)); // Firestore no acepta undefined
const comicsCol = () => fb.collection(fs, 'users', user.uid, 'comics');
const seriesCol = () => fb.collection(fs, 'users', user.uid, 'series');
const seriesId = (key) => encodeURIComponent(key).slice(0, 700) || '_';

const millis = (v) => (v?.toMillis ? v.toMillis() : v || 0);
const stamped = (val) => ({ ...clean(val), syncedAt: fb.serverTimestamp() });

async function startSync(force = false) {
  hooks.onStatus?.('Sincronizando…');
  const uid = user.uid;
  const last = await hooks.getLastSync(uid);          // { at: última hora del servidor vista, full: última comparación entera }
  const full = force || !last.at || Date.now() - (last.full || 0) > FULL_EVERY;
  const q = full ? comicsCol() : fb.query(comicsCol(), fb.where('syncedAt', '>', fb.Timestamp.fromMillis(last.at - MARGIN)));
  let first = true;
  let newest = last.at || 0;
  let queue = Promise.resolve();

  async function handle(snap) {
    // Sin conexión, Firestore responde con una copia vacía: no es la nube, se espera a la de verdad
    if (first && snap.metadata?.fromCache) {
      hooks.onStatus?.('Sin conexión con tu cuenta. Los cambios se guardan en el móvil y se subirán después.');
      return;
    }
    try {
      const local = hooks.getLocal();
      const localById = new Map(local.comics.map((c) => [c.id, c]));
      let down = 0;
      const docs = first ? snap.docs : snap.docChanges().filter((ch) => ch.type !== 'removed').map((ch) => ch.doc);
      if (!first && !docs.length) return;
      for (const doc of docs) {
        if (doc.metadata?.hasPendingWrites) continue; // es un cambio nuestro que aún no ha llegado
        const { syncedAt, ...r } = doc.data();
        newest = Math.max(newest, millis(syncedAt));
        const l = localById.get(doc.id);
        const tomb = local.deleted[doc.id];
        if (tomb && tomb >= (r.updatedAt || 0)) continue;
        if (l && (l.updatedAt || 0) >= (r.updatedAt || 0)) continue;
        if (r.deleted) { if (l) { await hooks.applyDelete(doc.id); down++; } } else { await hooks.applyComic(r); down++; }
      }
      if (first) {
        // Sube lo que falte: lo apuntado como pendiente y, si se compara todo, lo que la nube no tenga o tenga más viejo
        const writes = [];
        const remote = new Map(snap.docs.map((d) => [d.id, d.data()]));
        const pending = hooks.getPending();
        for (const l of local.comics) {
          if (!full && !pending[l.id]) continue;
          const r = remote.get(l.id);
          if (!r || (l.updatedAt || 0) > (r.updatedAt || 0)) writes.push([l.id, l, l.updatedAt || 0]);
        }
        for (const [id, t] of Object.entries(local.deleted)) {
          if (localById.has(id)) continue;
          const r = remote.get(id);
          if (r ? !r.deleted && t > (r.updatedAt || 0) : pending[id]) writes.push([id, { deleted: true, updatedAt: t }, t]);
        }
        for (let i = 0; i < writes.length; i += BATCH_DOCS) {
          const part = writes.slice(i, i + BATCH_DOCS);
          const batch = fb.writeBatch(fs);
          for (const [id, val] of part) batch.set(fb.doc(comicsCol(), id), stamped(val));
          await batch.commit();
          await hooks.clearPending(part.map(([id, , t]) => [id, t]));
        }
        await syncSeries();
        first = false;
        // Lo pendiente que la nube ya tenía igual o más nuevo deja de estarlo
        await hooks.clearPending(Object.keys(pending).filter((id) => remote.has(id)).map((id) => [id, remote.get(id).updatedAt || 0]));
        hooks.onSynced?.({ down, up: writes.length });
        hooks.onStatus?.('Todo guardado en tu cuenta.');
        // Cuentas de antes de `syncedAt`: se parte de ayer, con margen de sobra para relojes mal puestos
        if (!newest) newest = Date.now() - DAY;
        await hooks.setLastSync(uid, { at: newest, full: full ? Date.now() : last.full });
        return;
      }
      if (down) hooks.onStatus?.('Cambios recibidos de otro dispositivo.');
      const cur = await hooks.getLastSync(uid);
      if (newest > (cur.at || 0)) await hooks.setLastSync(uid, { ...cur, at: newest });
    } catch (e) {
      console.warn('Error al sincronizar', e);
      hooks.onStatus?.(e?.code === 'permission-denied'
        ? 'El servidor ha rechazado los datos: revisa las reglas de Firestore.'
        : 'No se ha podido sincronizar. Se reintentará al volver a abrir la app.');
    }
  }

  // Un solo listener: su primera respuesta son los cambios desde la última vez, y las siguientes, lo que se
  // cambie en otros dispositivos con la app abierta. Se atienden de una en una para que no se pisen.
  let live = true;
  const un = fb.onSnapshot(q, { includeMetadataChanges: true }, (snap) => { queue = queue.then(() => live && handle(snap)); },
    () => hooks.onStatus?.('Sin conexión con tu cuenta. Los cambios se guardan en el móvil y se subirán después.'));
  unsubs.push(() => { live = false; un(); });
}

// «Sincronizar ahora»: vuelve a comparar la colección entera
export async function resync() {
  if (!user) return;
  stopListening();
  await startSync(true);
}

// Las series son pocas: se comparan enteras
async function syncSeries() {
  const local = hooks.getLocal();
  const snap = await fb.getDocs(seriesCol());
  const remote = new Map(snap.docs.map((d) => [d.data().key, d.data()]));
  for (const [key, r] of remote) {
    const l = local.series.get(key);
    if (!l || (r.updatedAt || 0) > (l.updatedAt || 0)) await hooks.applySeries(r);
  }
  for (const [key, l] of local.series) {
    const r = remote.get(key);
    if (!r || (l.updatedAt || 0) > (r.updatedAt || 0)) await fb.setDoc(fb.doc(seriesCol(), seriesId(key)), clean({ ...l, updatedAt: l.updatedAt || Date.now() }));
  }
}

function stopListening() {
  unsubs.forEach((u) => u());
  unsubs = [];
}

function write(ref, val, sent) {
  if (!user) return;
  fb.setDoc(ref, val).then(() => sent?.()).catch((e) => {
    console.warn('No se ha podido guardar en la nube', e);
    hooks.onStatus?.('Hay cambios sin subir a tu cuenta. Se subirán al volver a abrir la app.');
  });
}
export function pushComic(c) { if (user) write(fb.doc(comicsCol(), c.id), stamped(c), () => hooks.clearPending([[c.id, c.updatedAt || 0]])); }
export function pushDelete(id, at) { if (user) write(fb.doc(comicsCol(), id), stamped({ deleted: true, updatedAt: at }), () => hooks.clearPending([[id, at]])); }
export function pushSeries(meta) { if (user) write(fb.doc(seriesCol(), seriesId(meta.key)), clean(meta)); }
