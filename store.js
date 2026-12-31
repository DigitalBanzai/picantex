// Archivio locale delle catture (IndexedDB), condiviso tra service worker ed editor.
// Non ha il limite di 10 MB di chrome.storage e non richiede permessi.
const DB_NAME = 'picantex';
const STORE = 'captures';
// Pagine del documento: a differenza delle catture, restano finché non le toglie l'utente
const PAGES = 'pages';
// I segni e il ritaglio delle immagini della raccolta (1.14), a parte: l'immagine nell'archivio è sempre l'originale e non si
// riscrive più, così una modifica pesa pochi byte e si salva subito. { id: quello della pagina, objects, crop, at: quando,
// thumb: la miniatura con i segni, thumbAt: a quale "at" corrisponde (se è un altro, è da rifare), session: in quale sessione di
// Chrome ci si è lavorato l'ultima volta }
const MARKS = 'marks';
// Il cestino (1.14): ciò che si toglie dalla raccolta, con i suoi segni, per un giorno. Sta a parte, così chi legge la raccolta
// (salvataggi, ricerca, conteggi) non lo vede. { id: quello della pagina, page, marks, binned: quando }
const TRASH = 'trash';
// Dossier, e il materiale di ciascuno (immagini con il testo che contengono): restano anch'essi
const DOSSIERS = 'dossiers';
const ASSETS = 'assets';
// PDF da cui vengono pagine «leggere» del documento (1.10): il file una volta sola, le pagine si disegnano quando
// servono (vedi document.js). Un PDF se ne va quando nel documento non resta nessuna sua pagina.
const SOURCES = 'sources';
// Le note a fianco durante un aggiornamento di Picantex, che svuota la memoria (vedi carryNotes in background.js): { id: 'notes', notes }.
// Qui e non in chrome.storage.local, che Fantasma non riesce a ripulire davvero (Radu, 30/12/2026)
const CARRIED = 'carried';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 7);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of [STORE, PAGES, MARKS, TRASH, DOSSIERS, SOURCES, CARRIED]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(ASSETS)) db.createObjectStore(ASSETS, { keyPath: 'id' }).createIndex('dossier', 'dossier');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Esegue un'operazione in una transazione sull'archivio indicato (o su più d'uno, con name un elenco: allora l'operazione li
// riceve nello stesso ordine) e ne restituisce il risultato
async function run(mode, operation, name = STORE) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode);
      const request = operation(...[name].flat().map((one) => tx.objectStore(one)));
      tx.oncomplete = () => resolve(request?.result);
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

function dropCaptures(which) {
  return run('readwrite', (store) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (which(cursor.value)) cursor.delete();
      cursor.continue();
    };
    return request;
  });
}

// Elimina le catture più vecchie di un giorno, per non lasciare schermate in giro, e ciò che è nel cestino da un giorno
export async function purgeOldCaptures() {
  const limit = Date.now() - MAX_AGE_MS;
  await dropCaptures((capture) => capture.created < limit);
  await purgeTrash();
}

// Segna su una cattura che cosa ne è finito nella raccolta, così se ne va con lui (vedi eraseTrash). copyOf: gli id delle immagini;
// source: il PDF delle pagine leggere
export function linkCapture(id, { copyOf = [], source }) {
  return run('readwrite', (store) => {
    const found = store.get(id);
    found.onsuccess = () => {
      const capture = found.result;
      if (capture) store.put({ ...capture, copyOf: [...(capture.copyOf || []), ...copyOf], source: source ?? capture.source });
    };
    return found;
  });
}

export const deleteCapture = (id) => run('readwrite', (store) => store.delete(id));

// --- Le note durante un aggiornamento ---

export const saveCarried = (notes) => run('readwrite', (store) => (notes.length ? store.put({ id: 'notes', notes }) : store.clear()), CARRIED);
export const loadCarried = async () => (await run('readonly', (store) => store.get('notes'), CARRIED))?.notes || [];

// --- Fantasma (vedi vanish.js) ---

// Tutto ciò che si è catturato; i dossier no, sono salvati di proposito
const VANISHING = [STORE, PAGES, MARKS, TRASH, SOURCES, CARRIED];

// Quante cose ci sono: { captures, pages, marks, trash, sources, carried }
export async function countAll() {
  const counts = await Promise.all(VANISHING.map((name) => run('readonly', (store) => store.count(), name)));
  return Object.fromEntries(VANISHING.map((name, index) => [name, counts[index]]));
}

// Cancella tutto. Svuotare non basta: testi, titoli e indirizzi restano leggibili nei file di Chrome (LevelDB) anche dopo averlo
// riaperto. overwrite: si riempie due volte di dati a caso e si svuota, così Chrome riscrive quei file (provato con 300 immagini,
// 30/12/2026). Riempimento e svuotamento stanno nella stessa transazione: se Chrome si chiude a metà, nella raccolta non compare niente.
const PIECES = 196; // per ogni magazzino
const PIECE = 60000;
export async function eraseAll({ overwrite }) {
  await run('readwrite', (...stores) => stores.map((store) => store.clear())[0], VANISHING);
  for (let time = 0; overwrite && time < 2; time++) {
    await run('readwrite', (...stores) => {
      // In ogni magazzino, metà dei nomi prima e metà dopo tutti gli altri: i dati vecchi stanno in mezzo
      for (let i = 0; i < PIECES; i++) {
        for (const store of stores) store.put({ id: `${i % 2 ? '0' : 'z'}-${i}`, noise: crypto.getRandomValues(new Uint8Array(PIECE)) });
      }
      return stores.map((store) => store.clear())[0];
    }, VANISHING);
  }
}

// --- Documento a più pagine ---

// L'ora con le frazioni di millesimo: due modifiche di fila non hanno mai la stessa
const exactNow = () => performance.timeOrigin + performance.now();
const atWithThumb = (at = exactNow()) => ({ at, thumbAt: at });

// marks: { objects, crop, thumb }, se l'immagine arriva già con dei segni. oldThumb: la miniatura è di prima dell'ultima
// modifica, e va rifatta
export function savePage(page, marks = null, { oldThumb = false } = {}) {
  return run('readwrite', (store, kept) => {
    if (marks) kept.put({ ...marks, id: page.id, ...atWithThumb(), ...(oldThumb && { thumbAt: 0 }) });
    return store.put(page);
  }, [PAGES, MARKS]);
}

// Una pagina cambiata, che di segni non ne ha: se ne va anche un elenco rimasto vuoto (vedi trimPart in background.js)
export function savePlainPage(page) {
  return run('readwrite', (store, kept) => { kept.delete(page.id); return store.put(page); }, [PAGES, MARKS]);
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

export function loadPage(id) {
  return run('readonly', (store) => store.get(id), PAGES);
}

export async function deletePage(id) {
  await deletePages([id]);
}

// Una pagina se ne va con i suoi segni; dice quante ne restano
async function deletePages(ids) {
  const count = await run('readwrite', (store, kept) => {
    for (const id of ids) {
      store.delete(id);
      kept.delete(id);
    }
    return store.count();
  }, [PAGES, MARKS]);
  await pruneSources();
  return count;
}

// Identificativi delle pagine del documento, senza caricarne le immagini
export function pageIds() {
  return run('readonly', (store) => store.getAllKeys(), PAGES);
}

// Toglie tutto, anche dal cestino: lo usano le prove automatiche, per ricominciare da capo
export async function clearPages() {
  await run('readwrite', (store, kept, trash) => { kept.clear(); trash.clear(); return store.clear(); }, [PAGES, MARKS, TRASH]);
  await run('readwrite', (store) => store.clear(), SOURCES);
}

// --- Cestino ---

// Le immagini indicate vanno dalla raccolta al cestino, con i loro segni: tutte o nessuna
export function toTrash(ids) {
  const binned = Date.now();
  return run('readwrite', (store, kept, trash) => {
    for (const id of ids) {
      const page = store.get(id);
      const marks = kept.get(id);
      marks.onsuccess = () => {
        if (!page.result) return; // tolta intanto da un'altra scheda
        trash.put({ id, page: page.result, marks: marks.result || null, binned });
        store.delete(id);
        kept.delete(id);
      };
    }
    return store.count();
  }, [PAGES, MARKS, TRASH]);
}

// Tornano nella raccolta, al loro posto (vedi orderPages) e con i segni ancora da cambiare. Dà gli id di quelle rimesse: una può non
// esserci più, o averla già rimessa un'altra scheda
export async function putBack(ids) {
  const back = [];
  await run('readwrite', (store, kept, trash) => {
    for (const id of ids) {
      const found = trash.get(id);
      found.onsuccess = () => {
        if (!found.result) return;
        const { page, marks } = found.result;
        store.put(page);
        if (marks) kept.put(marks);
        trash.delete(id);
        back.push(id);
      };
    }
    return trash.count();
  }, [PAGES, MARKS, TRASH]);
  return back;
}

// Ciò che c'è nel cestino, dalle ultime messe; fra loro nell'ordine della raccolta
export async function loadTrash() {
  const binned = await run('readonly', (store) => store.getAll(), TRASH);
  return binned.sort((a, b) => b.binned - a.binned || a.page.order - b.page.order);
}

// Elimina davvero: le immagini, i loro segni e le copie rimaste nell'archivio delle catture (ogni volta che se ne apre una se ne fa
// un'altra); solo quelle, le altre catture restano. Di un PDF se ne va il file, quando non ne resta
// nessuna pagina. Dà quante ne ha eliminate: una può averla già rimessa un'altra scheda.
export async function eraseTrash(ids) {
  if (!ids.length) return 0;
  await run('readwrite', (store) => { for (const id of ids) store.delete(id); return store.count(); }, TRASH);
  const alive = new Set([...await pageIds(), ...await run('readonly', (store) => store.getAllKeys(), TRASH)]);
  const gone = new Set(ids.filter((id) => !alive.has(id))); // una può essere appena tornata nella raccolta
  const sources = new Set(await pruneSources());
  await dropCaptures(({ docPage, copyOf = [], source }) => gone.has(docPage) || sources.has(source)
    || (copyOf.some((id) => gone.has(id)) && !copyOf.some((id) => alive.has(id))));
  return gone.size;
}

// Dopo un giorno nel cestino, si elimina da sé
export const trashEnd = ({ binned }) => binned + MAX_AGE_MS;
export async function purgeTrash() {
  await eraseTrash((await loadTrash()).filter((one) => trashEnd(one) <= Date.now()).map((one) => one.id));
}

// --- Segni delle immagini della raccolta ---

// Tutti i segni, per identificativo della pagina
export async function loadAllMarks() {
  return new Map((await run('readonly', (store) => store.getAll(), MARKS)).map((one) => [one.id, one]));
}

export function loadMarks(id) {
  return run('readonly', (store) => store.get(id), MARKS);
}

// Una connessione che resta aperta, nell'editor: così una modifica parte subito, nello stesso istante in cui la si fa, e
// arriva all'archivio anche se la scheda si chiude un attimo dopo. Si chiude da sé se l'archivio deve cambiare versione.
let line = null;
export async function openLine() {
  if (line) return;
  const db = await openDb();
  if (line) return db.close();
  db.onversionchange = () => { db.close(); line = null; };
  db.onclose = () => { line = null; };
  line = db;
}

// Salva i segni di una pagina e dà ciò che ha scritto, o null se intanto la pagina è stata tolta dalla raccolta
// after: l'ora dei segni di prima. I nuovi vengono sempre dopo, anche se l'orologio del computer è tornato indietro: se no le altre
// schede li scarterebbero come vecchi (trovato da Pepe, 29/12/2026)
export async function saveMarks(marks) {
  if (!line) await openLine();
  const { after = 0, ...rest } = marks;
  const kept = { ...rest, at: Math.max(exactNow(), after + 0.01) };
  const found = await new Promise((resolve, reject) => {
    const tx = line.transaction([PAGES, MARKS], 'readwrite');
    const page = tx.objectStore(PAGES).getKey(marks.id);
    tx.objectStore(MARKS).put(kept);
    tx.oncomplete = () => resolve(page.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
    tx.commit(); // non aspetta altro da questa scheda
  });
  if (found) return kept;
  await run('readwrite', (store) => store.delete(marks.id), MARKS);
  return null;
}

// La miniatura con i segni: solo se intanto i segni non sono cambiati
export function setMarksThumb(id, at, thumb) {
  return run('readwrite', (store) => {
    const found = store.get(id);
    found.onsuccess = () => found.result?.at === at && store.put({ ...found.result, thumb, thumbAt: at });
    return found;
  }, MARKS);
}

// La miniatura di un'immagine nel cestino, che poi torna con lei nella raccolta. at: i segni che mostra (intanto può essere stata rimessa, cambiata e tolta di nuovo)
export function setTrashThumb(id, at, thumb) {
  return run('readwrite', (store) => {
    const found = store.get(id);
    found.onsuccess = () => {
      const one = found.result;
      if (one && one.marks?.at === at) store.put(one.marks ? { ...one, marks: { ...one.marks, thumb, thumbAt: one.marks.at } } : { ...one, page: { ...one.page, thumb } });
    };
    return found;
  }, TRASH);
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

// Toglie i PDF di cui nella raccolta e nel cestino non resta nessuna pagina leggera; dice quali
export async function pruneSources() {
  const used = new Set([...await loadPages(), ...(await loadTrash()).map((one) => one.page)].filter((page) => !page.blob && page.source).map((page) => page.source));
  const ids = await run('readonly', (store) => store.getAllKeys(), SOURCES);
  const unused = ids.filter((id) => !used.has(id));
  if (unused.length) await run('readwrite', (store) => { for (const id of unused) store.delete(id); return store.count(); }, SOURCES);
  return unused;
}

// Dà alle pagine l'ordine in cui compaiono gli identificativi. Quelle nel cestino restano dietro all'immagine che avevano prima:
// rimesse, tornano lì
export async function orderPages(ids) {
  const binned = await loadTrash();
  const before = [...await loadPages(), ...binned.map((one) => one.page)].sort((a, b) => a.order - b.order).map((page) => page.id);
  const away = new Set(binned.map((one) => one.id));
  const all = [...ids];
  before.forEach((id, index) => { if (away.has(id)) all.splice(index ? all.indexOf(before[index - 1]) + 1 : 0, 0, id); });
  return run('readwrite', (store, trash) => {
    all.forEach((id, order) => {
      const found = (away.has(id) ? trash : store).get(id);
      found.onsuccess = () => {
        if (!found.result) return;
        if (away.has(id)) trash.put({ ...found.result, page: { ...found.result.page, order } });
        else store.put({ ...found.result, order });
      };
    });
    return store.count();
  }, [PAGES, TRASH]);
}

