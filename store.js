// Archivio locale delle catture (IndexedDB), condiviso tra service worker ed editor.
// Non ha il limite di 10 MB di chrome.storage e non richiede permessi.
const DB_NAME = 'picantex';
const STORE = 'captures';
// Pagine del documento: a differenza delle catture, restano finché non le toglie l'utente
const PAGES = 'pages';
// Dossier, e il materiale di ciascuno (immagini con il testo che contengono): restano anch'essi
const DOSSIERS = 'dossiers';
const ASSETS = 'assets';
// PDF da cui vengono pagine «leggere» del documento (1.10): il file una volta sola, le pagine si disegnano quando
// servono (vedi document.js). Un PDF se ne va quando nel documento non resta nessuna sua pagina.
const SOURCES = 'sources';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 4);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of [STORE, PAGES, DOSSIERS, SOURCES]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(ASSETS)) db.createObjectStore(ASSETS, { keyPath: 'id' }).createIndex('dossier', 'dossier');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Esegue un'operazione in una transazione sull'archivio indicato e ne restituisce il risultato
async function run(mode, operation, name = STORE) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode);
      const request = operation(tx.objectStore(name));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function saveCapture(capture) {
  return run('readwrite', (store) => store.put(capture));
}

export function loadCapture(id) {
  return run('readonly', (store) => store.get(id));
}

// Elimina gli archivi rimasti da versioni precedenti che usavano un altro nome (non quello che dà un nome
// alla sessione in incognito, che vive solo in incognito)
export async function removeStaleDatabases() {
  for (const { name } of await indexedDB.databases()) {
    if (name !== DB_NAME && name !== 'picantex-incognito') indexedDB.deleteDatabase(name);
  }
}

// Elimina le catture più vecchie di un giorno, per non lasciare schermate in giro
export function purgeOldCaptures() {
  const limit = Date.now() - MAX_AGE_MS;
  return run('readwrite', (store) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.value.created < limit) cursor.delete();
      cursor.continue();
    };
    return request;
  });
}

// Svuota subito l'archivio delle catture, senza aspettare le 24 ore (dalla pagina Aiuto): restituisce
// quante erano. Le pagine del documento e i dossier restano.
export async function clearCaptures() {
  const count = await run('readonly', (store) => store.count());
  await run('readwrite', (store) => store.clear());
  return count;
}

// --- Documento a più pagine ---

export function savePage(page) {
  return run('readwrite', (store) => store.put(page), PAGES);
}

// Più pagine in una volta sola (le pagine leggere di un PDF: anche centinaia)
export function savePages(pages) {
  return run('readwrite', (store) => { for (const page of pages) store.put(page); return store.count(); }, PAGES);
}

// Pagine del documento, nell'ordine scelto dall'utente
export async function loadPages() {
  const pages = await run('readonly', (store) => store.getAll(), PAGES);
  return pages.sort((a, b) => a.order - b.order);
}

export function countPages() {
  return run('readonly', (store) => store.count(), PAGES);
}

export async function deletePage(id) {
  await run('readwrite', (store) => store.delete(id), PAGES);
  await pruneSources();
}

// Toglie dal documento tutte le pagine tranne quelle indicate (vedi «Tieni solo queste»); dice quante ne ha tolte
export async function keepOnlyPages(ids) {
  const keep = new Set(ids);
  const old = (await loadPages()).filter((page) => !keep.has(page.id));
  await run('readwrite', (store) => { for (const page of old) store.delete(page.id); return store.count(); }, PAGES);
  await pruneSources();
  return old.length;
}

// Identificativi delle pagine del documento, senza caricarne le immagini
export function pageIds() {
  return run('readonly', (store) => store.getAllKeys(), PAGES);
}

// Toglie dal documento le pagine indicate (quelle che c'erano prima di una cattura di più schede)
export async function removePages(ids) {
  const count = await run('readwrite', (store) => { for (const id of ids) store.delete(id); return store.count(); }, PAGES);
  await pruneSources();
  return count;
}

export async function clearPages() {
  await run('readwrite', (store) => store.clear(), PAGES);
  await run('readwrite', (store) => store.clear(), SOURCES);
}

// La miniatura di una pagina leggera, disegnata la prima volta che la si guarda
export function setPageThumb(id, thumb) {
  return run('readwrite', (store) => {
    const found = store.get(id);
    found.onsuccess = () => found.result && store.put({ ...found.result, thumb });
    return found;
  }, PAGES);
}

// --- PDF delle pagine leggere ---

export function saveSource(source) {
  return run('readwrite', (store) => store.put(source), SOURCES);
}

export function loadSource(id) {
  return run('readonly', (store) => store.get(id), SOURCES);
}

// Tutti i PDF delle pagine leggere (per «Annulla» dopo aver svuotato la raccolta)
export function loadSources() {
  return run('readonly', (store) => store.getAll(), SOURCES);
}

// Toglie i PDF di cui nel documento non resta nessuna pagina leggera
export async function pruneSources() {
  const used = new Set((await loadPages()).filter((page) => !page.blob && page.source).map((page) => page.source));
  const ids = await run('readonly', (store) => store.getAllKeys(), SOURCES);
  const unused = ids.filter((id) => !used.has(id));
  if (unused.length) await run('readwrite', (store) => { for (const id of unused) store.delete(id); return store.count(); }, SOURCES);
}

// Dà alle pagine l'ordine in cui compaiono gli identificativi
export function orderPages(ids) {
  return run('readwrite', (store) => {
    ids.forEach((id, order) => {
      const found = store.get(id);
      found.onsuccess = () => found.result && store.put({ ...found.result, order });
    });
    return store.count();
  }, PAGES);
}

