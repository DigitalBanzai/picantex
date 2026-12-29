// Documento a più pagine: le immagini che l'utente mette da parte dall'editor per salvarle in un
// solo PDF o stamparle insieme. Le pagine stanno nell'archivio locale finché non le toglie lui.
import { download, encode, fileSize, pdfWeight, timeStamp, weighedPdf, weightNotice } from './export.js';
import { t } from './i18n.js';
import { linkListImages, linkListOn, linksOn } from './links.js';
import { POINTS_PER_CSS_PIXEL, imagesToPdf, paginate, sheetOf } from './pdf.js';
import { countSave } from './rating.js';
import { createReader, laneCount, timeLeft } from './pdf-reader.js';
import { clearPages, deletePage, keepOnlyPages, loadPages, loadSource, loadSources, orderPages, removePages, saveSource, savePage, savePages, setPageThumb } from './store.js';
import { addStamp, documentPdfInfo, drawStamp, embedStamp, sha256, stampLayout, stampWords, verifyEnabled } from './verify.js';
import { chooseFolder, clip, freeName, hostOf, quietDownload, safeName, writeFile } from './files.js';

const $ = (selector) => document.querySelector(selector);
// Misure massime delle miniature, in pixel: delle immagini lunghe si vede solo l'inizio
const THUMB_WIDTH = 440;
const THUMB_HEIGHT = 520;

const panel = $('#document');
const list = $('#doc-pages');
const fileInput = $('#doc-files');
// Le schede dell'editor aperte si avvisano a vicenda quando il documento cambia
const channel = new BroadcastChannel('document');

let editor; // ciò che serve dell'editor: vedi setupDocument
let pages = [];
let working = false;
let chosen = null; // mentre si scelgono le pagine da salvare: gli id di quelle spuntate

// La misura: «original» (ogni immagine com'è) o un foglio, «a4», «letter» o «legal» (US Letter e Legal dalla 1.12):
// PDF su quei fogli, immagini divise nei fogli tagliati fra le righe, stampa su quei fogli. Si sceglie nella tendina
// di Salva e vale per tutti i salvataggi, in ogni scheda.
const SHEET_LAYOUTS = ['a4', 'letter', 'legal'];
export const pageLayout = () => (SHEET_LAYOUTS.includes(localStorage.getItem('layout')) ? localStorage.getItem('layout') : 'original');
export const setPageLayout = (layout) => localStorage.setItem('layout', SHEET_LAYOUTS.includes(layout) ? layout : 'original');
// Il foglio scelto, oppure false con la misura originale
export const sheetLayout = () => (pageLayout() === 'original' ? false : pageLayout());
// Come si chiama il foglio nei testi (uguale in tutte le lingue)
export const SHEET_NAMES = { a4: 'A4', letter: 'Letter', legal: 'Legal' };

// Quante pagine ha il documento (per la scelta al salvataggio nell'editor)
export const pageCount = () => pages.length;

// Le parti della stessa cattura lunghissima (vedi savePart in background.js), nell'ordine della raccolta; null se
// l'immagine non è una parte, o se la sua cattura è rimasta di una parte sola
export function partsOf(id) {
  const page = pages.find((entry) => entry.id === id);
  if (!page?.group) return null;
  const parts = pages.filter((entry) => entry.group === page.group);
  return parts.length > 1 ? parts : null;
}

// «Tutta la cattura» dalla tendina di Salva: le sue parti, in un PDF o come immagini
export function saveCaptureParts(id, format) {
  const parts = partsOf(id);
  if (!parts) return undefined;
  return format === 'pdf' ? savePdf(parts, () => t('docSavedCapture', parts.length)) : saveImages(parts, format);
}

// options: ready() dice se c'è un'immagine; image() la restituisce com'è ora, annotazioni comprese;
// words() il testo della pagina che vi si legge; openPdf(file) apre un PDF nella pagina dei PDF;
// docPage() la pagina del documento riaperta nell'editor, se è una di queste; openPage(page) riapre
// una pagina nell'editor; unit() sono i suoi pixel per pixel CSS; meta() titolo e indirizzo della pagina di origine;
// toast e hideToast mostrano gli avvisi; relayout() va chiamata quando cambia lo spazio per l'immagine.
export async function setupDocument(options) {
  editor = options;
  panel.addEventListener('click', onClick);
  fileInput.addEventListener('change', () => {
    addFiles([...fileInput.files]);
    fileInput.value = '';
  });
  channel.addEventListener('message', refresh);
  editing.postMessage({ hello: true });
  // Finita una stampa, i fogli preparati non servono più
  window.addEventListener('afterprint', clearSheets);
  await refresh();
  // Aperto dal menu dell'icona per guardare il documento: il pannello si mostra in questa scheda soltanto,
  // senza diventare la scelta per le catture che verranno. Altrimenti si riapre se l'utente l'aveva lasciato aperto.
  if (location.hash === '#document') toggleDocument(true, false);
  else if (location.hash === '#clear') {
    // «Svuota…» dal menu dell'icona: la raccolta aperta, con la domanda già pronta
    window.history.replaceState(null, '', 'editor.html#document');
    toggleDocument(true, false);
    if (pages.length) askClear(true);
  }
  else if (localStorage.getItem('document') === 'open') toggleDocument(true);
}

// remember: la scelta vale anche per le prossime schede dell'editor
export function toggleDocument(open = panel.hidden, remember = true) {
  panel.hidden = !open;
  if (!open && chosen) stopChoosing();
  if (remember) localStorage.setItem('document', open ? 'open' : 'closed');
  $('[data-action="doc-toggle"]').classList.toggle('active', open);
  if (open) {
    shownOpen = null; // riaperto il pannello: si torna a mostrare l'immagine aperta
    markItems();
  }
  askClear(false);
  editor.relayout();
}

// Un'operazione lunga alla volta, con il suo avviso; gli errori finiscono in un avviso anche loro
async function work(message, task) {
  if (working) return;
  working = true;
  editor.toast(message, 60000);
  try {
    await task();
  } catch (error) {
    console.error(error);
    editor.toast(t('errorFailed', error.message), 7000);
  } finally {
    working = false;
  }
}

// --- Elenco delle pagine ---

async function refresh() {
  pages = await loadPages();
  drawDocument();
  closeUnusedReaders();
}

// Ridisegna il pannello; va richiamata anche quando cambia la lingua
export function drawDocument() {
  // In alto nell'editor: «Parte 1 di 5», se l'immagine aperta è una parte di una cattura lunghissima
  const open = partsOf(editor.docPage());
  const partOf = $('#part-of');
  partOf.hidden = !open;
  if (open) partOf.textContent = t('partOfCapture', open.findIndex((entry) => entry.id === editor.docPage()) + 1, open.length);
  for (const image of list.querySelectorAll('img')) if (image.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
  for (const item of list.children) lightThumbs.unobserve(item);
  list.replaceChildren(...pages.map(pageItem));
  const count = pages.length;
  $('#doc-count').textContent = count || '';
  $('#doc-title').textContent = count
    ? `${t('docTitle')} · ${t(count === 1 ? 'docPagesOne' : 'docPagesMany', count)}`
    : t('docTitle');
  $('#doc-empty').hidden = count > 0;
  syncAddButton();
  markItems();
  $('[data-doc="clear"]').disabled = count === 0;
  if (!count) askClear(false);
  // La scelta delle pagine da salvare: le spunte e il pulsante con quante sono
  panel.classList.toggle('choosing', Boolean(chosen));
  $('#doc-choose').hidden = !chosen;
  if (chosen) {
    for (const id of chosen) if (!pages.some((page) => page.id === id)) chosen.delete(id); // tolte nel frattempo
    $('[data-doc="save-chosen"]').textContent = t(chosenPurpose === 'print' ? 'docPrintChosen' : 'docSaveChosen', chosen.size);
    $('[data-doc="save-chosen"]').disabled = chosen.size === 0;
  }
}

// «Scegli le pagine…» dalla tendina di «Salva»: il pannello si apre con una spunta su ogni pagina; si salvano in un
// PDF solo quelle spuntate, nell'ordine del documento. Le altre restano dove sono. preselect: la pagina che c'è
// nell'editor, se è una di queste.
// format: 'pdf' (un PDF con le pagine scelte) oppure 'png' / 'jpeg' (un'immagine per pagina, vedi saveImages).
// purpose: 'save' oppure 'print' («Scegli le immagini…» dalla tendina di Stampa: si stampano solo quelle spuntate).
let chosenFormat = 'pdf';
let chosenPurpose = 'save';
export function choosePages(preselect = null, format = 'pdf', purpose = 'save') {
  chosenFormat = format;
  chosenPurpose = purpose;
  chosen = new Set(pages.some((page) => page.id === preselect) ? [preselect] : []);
  askClear(false);
  if (panel.hidden) toggleDocument(true, false);
  drawDocument();
}

function stopChoosing() {
  chosen = null;
  drawDocument();
}

function togglePick(id) {
  if (chosen.has(id)) chosen.delete(id);
  else chosen.add(id);
  drawDocument();
}

function pageItem(page, index) {
  const item = document.createElement('li');
  item.draggable = !chosen;
  item.dataset.id = page.id;
  item.title = chosen ? t('docPickTitle') : t('docDragTitle');

  const image = new Image();
  image.alt = '';
  image.draggable = false;
  if (page.thumb) {
    image.src = URL.createObjectURL(page.thumb);
  } else {
    // Pagina leggera non ancora disegnata: un foglio bianco della sua forma, finché la miniatura arriva
    image.className = 'waiting';
    image.src = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${page.width} ${page.height}"><rect width="100%" height="100%" fill="#fff"/></svg>`)}`;
    lightThumbs.observe(item);
  }
  const number = document.createElement('span');
  number.className = 'number';
  number.textContent = index + 1;
  const size = document.createElement('span');
  size.className = 'size';
  // Le parti di una cattura lunghissima lo dicono: «1423 × 29100 · parte 2/5»
  const parts = partsOf(page.id);
  size.textContent = `${page.width} × ${page.height}` + (parts ? ` · ${t('docPartOf', parts.indexOf(page) + 1, parts.length)}` : '');
  const remove = document.createElement('button');
  remove.className = 'remove';
  remove.dataset.doc = 'remove';
  remove.title = t('docRemoveTitle');
  remove.textContent = '✕';

  const mark = document.createElement('span');
  mark.className = 'edited-mark';
  mark.title = t('docEditedTitle');
  mark.hidden = true;
  mark.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 20l4-1 11-11-3-3L5 16z"/></svg>';

  item.append(image, number, remove, size, mark);
  if (chosen) {
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.className = 'pick';
    pick.checked = chosen.has(page.id);
    pick.tabIndex = -1; // si spunta cliccando la pagina intera
    pick.setAttribute('aria-label', t('docPickTitle'));
    item.classList.toggle('picked', pick.checked);
    item.append(pick);
  }
  return item;
}

// --- Pagine leggere dei PDF (1.10) ---
// Una pagina senza immagine (blob) viene da un PDF conservato una volta sola (source, vedi store.js): si
// disegna quando serve, con un lettore per ogni PDF (vedi pdf-reader.js), aperto alla prima richiesta.

const isLight = (page) => !page.blob && page.source;
const readers = new Map(); // id del PDF -> Promise del lettore

function readerFor(source) {
  if (!readers.has(source)) {
    readers.set(source, (async () => {
      const file = await loadSource(source);
      if (!file) throw new Error(t('docSourceMissing'));
      const reader = createReader();
      await reader.open(file.blob);
      return reader;
    })().catch((error) => {
      readers.delete(source);
      throw error;
    }));
  }
  return readers.get(source);
}

// I lettori dei PDF che non sono più nel documento si chiudono
function closeUnusedReaders() {
  const used = new Set(pages.filter(isLight).map((page) => page.source));
  for (const [source, reader] of readers) {
    if (used.has(source)) continue;
    readers.delete(source);
    reader.then((one) => one.close(), () => {});
  }
}

// Punti tipografici della larghezza di una pagina leggera (la sua misura in pixel è a PAGE_SCALE)
const pointsWide = (page) => (page.width * POINTS_PER_CSS_PIXEL) / page.unit;

// La pagina intera, con il suo testo: { bitmap, words } oppure, con png, { blob, words }
async function drawLight(page, { png = false } = {}) {
  const reader = await readerFor(page.source);
  return reader.render(page.number, { text: true, bitmap: !png });
}

// Miniatura di una pagina leggera, la prima volta che compare nel pannello; poi resta nell'archivio
const lightThumbs = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    lightThumbs.unobserve(entry.target);
    drawLightThumb(entry.target);
  }
}, { root: list, rootMargin: '600px 0px' }); // l'anticipo si misura sull'elenco che scorre, non sulla finestra

async function drawLightThumb(item) {
  const page = pages.find((entry) => entry.id === item.dataset.id);
  if (!page || page.thumb) return;
  try {
    const reader = await readerFor(page.source);
    const { blob } = await reader.render(page.number, { scale: THUMB_WIDTH / pointsWide(page), type: 'image/jpeg' });
    page.thumb = blob;
    await setPageThumb(page.id, blob);
    const image = item.querySelector('img');
    if (image) {
      image.src = URL.createObjectURL(blob);
      image.classList.remove('waiting');
    }
  } catch (error) {
    console.warn('miniatura', page.number, error);
  }
}

// Il documento è cambiato: lo sanno anche le altre schede dell'editor
async function changed() {
  channel.postMessage('changed');
  await refresh();
}

// «Tieni solo queste» dopo una cattura di più schede: si tolgono le pagine che il documento aveva prima
export async function removeOldPages(ids) {
  await removePages(ids);
  await changed();
}

// «Tieni solo queste»: restano nel documento solo le pagine indicate (quelle appena catturate)
export async function keepOnlyNew(ids) {
  const removed = await keepOnlyPages(ids);
  await changed();
  return removed;
}

// Trascinando una miniatura la si sposta tra le altre; al rilascio l'ordine viene salvato
let dragged = null;
list.addEventListener('dragstart', (e) => {
  dragged = e.target.closest('li');
  dragged.classList.add('dragging');
  // Lasciata nell'area di lavoro invece che nel pannello, la pagina si riapre nell'editor
  e.dataTransfer.setData(PAGE_TYPE, dragged.dataset.id);
  e.dataTransfer.effectAllowed = 'copyMove';
});
list.addEventListener('dragover', (e) => {
  if (!dragged) return;
  e.preventDefault();
  const over = e.target.closest('li');
  if (!over || over === dragged) return;
  const box = over.getBoundingClientRect();
  if (e.clientY > box.top + box.height / 2) over.after(dragged);
  else over.before(dragged);
});
list.addEventListener('dragend', async () => {
  if (!dragged) return;
  dragged.classList.remove('dragging');
  dragged = null;
  await orderPages([...list.children].map((item) => item.dataset.id));
  await changed();
});

// Una pagina trascinata nell'area di lavoro, o con un doppio clic, si riapre nell'editor
const PAGE_TYPE = 'application/x-picantex-page';
const stage = $('#stage');
stage.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes(PAGE_TYPE)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  stage.classList.add('drop');
});
stage.addEventListener('dragleave', (e) => {
  if (!stage.contains(e.relatedTarget)) stage.classList.remove('drop');
});
stage.addEventListener('drop', (e) => {
  const id = e.dataTransfer?.getData(PAGE_TYPE);
  if (!id) return;
  e.preventDefault();
  e.stopPropagation();
  stage.classList.remove('drop');
  reopen(id);
});
// Mentre si scelgono le pagine, un clic su una pagina la spunta o la toglie
list.addEventListener('click', (e) => {
  const item = e.target.closest('li');
  if (!chosen || !item || e.target.closest('[data-doc]')) return;
  e.preventDefault(); // la spunta la mette togglePick, non il clic sulla casella
  togglePick(item.dataset.id);
});
list.addEventListener('dblclick', (e) => {
  const item = e.target.closest('li');
  if (item && !chosen && !e.target.closest('[data-doc]')) reopen(item.dataset.id);
});

function reopen(id) {
  const page = pages.find((entry) => entry.id === id);
  if (!page) return undefined;
  if (!isLight(page)) return editor.openPage(page);
  // Una pagina leggera si disegna prima di aprirla
  return work(t('preparing'), async () => {
    const { blob, words } = await drawLight(page, { png: true });
    editor.hideToast();
    editor.openPage({ ...page, blob, words });
  });
}

// --- Azioni ---

function onClick(e) {
  const button = e.target.closest('[data-doc]');
  if (!button || button.disabled) return;
  const run = {
    close: () => toggleDocument(false),
    add: addPage,
    files: () => fileInput.click(),
    remove: () => removePage(button.closest('li').dataset.id),
    'add-new': addAsNew,
    'save-chosen': () => {
      const selection = pages.filter((page) => chosen?.has(page.id));
      if (chosenPurpose === 'print') {
        stopChoosing();
        return printPages(selection);
      }
      return chosenFormat === 'pdf' ? savePdf(selection) : saveImages(selection, chosenFormat);
    },
    'choose-cancel': stopChoosing,
    clear: () => askClear(true),
    'clear-no': () => askClear(false),
    'clear-yes': emptyDocument,
  };
  run[button.dataset.doc]();
}

// Miniatura dell'immagine: la parte alta, rimpicciolita
function thumbnail(canvas) {
  const scale = Math.min(1, THUMB_WIDTH / canvas.width);
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(canvas.width * scale));
  small.height = Math.max(1, Math.min(Math.round(canvas.height * scale), THUMB_HEIGHT));
  const ctx = small.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, small.width, small.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, canvas.width, small.height / scale, 0, 0, small.width, small.height);
  return new Promise((resolve) => small.toBlob(resolve, 'image/jpeg', 0.85));
}

// Mette una pagina in fondo al documento. image: l'immagine da cui fare la miniatura;
// blob: il file che la contiene; unit: i suoi pixel per pixel CSS; words: il testo che vi si legge,
// che nel PDF diventa cercabile; captured: quando è stata catturata o aperta (vedi verify.js).
// ads: quante pubblicità ha nascosto «Senza pubblicità» nella cattura (il timbro lo dichiara)
// links: i link che vi si vedono (vedi links.js)
async function appendPage(image, blob, unit, title = '', url = '', words = [], captured = Date.now(), ads = undefined, links = []) {
  const id = crypto.randomUUID();
  await savePage({
    id,
    order: Date.now(), // dopo tutte le altre, anche se sono state riordinate
    created: Date.now(),
    captured,
    ads,
    blob,
    thumb: await thumbnail(image),
    width: image.width,
    height: image.height,
    unit,
    title,
    url,
    words,
    links,
  });
  return id;
}

// Aggiunge in fondo alla raccolta l'immagine dell'editor, così come si vede in questo momento; da lì l'immagine aperta
// è quella della raccolta (Radu, 2/12): il pulsante diventa «Salva le modifiche nell'immagine N», spento finché non si
// cambia qualcosa. Se l'immagine aperta è già nella raccolta, ci salva le modifiche, al suo posto.
function addPage() {
  const reopened = pages.find((page) => page.id === editor.docPage());
  if (reopened) return updatePage(reopened);
  return appendOpenImage();
}

// «come nuova»: l'immagine aperta, con le sue modifiche, va in fondo come immagine nuova; quella di prima resta com'era
function addAsNew() {
  return appendOpenImage();
}

function appendOpenImage() {
  return work(t('docAdding'), async () => {
    const canvas = editor.image();
    const snapshot = editor.snapshot(); // lo stato che finisce nella raccolta
    const { title, url, captured, ads } = editor.meta();
    const id = await appendPage(canvas, await encode(canvas, 'png'), editor.unit(), title, url, editor.words(), captured, ads, editor.links());
    await editor.linkPage(id);
    editor.markSaved(snapshot); // l'immagine annotata è al sicuro nella raccolta
    await changed();
    list.lastElementChild?.scrollIntoView({ block: 'nearest' });
    editor.toast(t('docAdded', pages.length));
  });
}

function updatePage(page) {
  return work(t('docAdding'), async () => {
    const canvas = editor.image();
    const snapshot = editor.snapshot();
    await savePage({
      ...page,
      blob: await encode(canvas, 'png'),
      thumb: await thumbnail(canvas),
      width: canvas.width,
      height: canvas.height,
      unit: editor.unit(),
      words: editor.words(),
      links: editor.links(),
    });
    editor.markSaved(snapshot);
    await changed();
    editor.toast(t('docPageUpdated', pages.findIndex((entry) => entry.id === page.id) + 1));
  });
}

// Il pulsante dell'immagine aperta. Già nella raccolta: «Salva le modifiche nell'immagine N», acceso solo quando ci
// sono modifiche da salvare (e allora, accanto, «come nuova»); in ogni istante si vede se c'è qualcosa da salvare.
// Fuori dalla raccolta: «Aggiungi questa immagine». La chiama anche l'editor a ogni modifica (vedi announceEditing).
export function syncAddButton() {
  const add = $('[data-doc="add"]');
  const asNew = $('[data-doc="add-new"]');
  // Mentre l'immagine dell'indirizzo si sta ancora caricando, il pulsante non si mostra: comparirebbe per un attimo
  // «Aggiungi questa immagine» e poi «Salva le modifiche nell'immagine N» (Radu, 2/12)
  add.style.visibility = !editor.ready() && new URLSearchParams(location.search).has('id') ? 'hidden' : '';
  const index = pages.findIndex((page) => page.id === editor.docPage());
  if (index >= 0) {
    const edited = editor.edited();
    add.querySelector('span').textContent = t('docSaveChanges', index + 1);
    add.disabled = !edited;
    asNew.hidden = !edited;
  } else {
    add.querySelector('span').textContent = t('docAdd');
    add.disabled = !editor.ready();
    asNew.hidden = true;
  }
}

// Chi sta modificando che cosa: ogni scheda dell'editor dice alle altre quale immagine della raccolta ha aperta e se ha
// modifiche non ancora salvate. Nella raccolta l'immagine aperta qui ha il bordo, e ogni immagine con modifiche in
// sospeso, in questa o in un'altra scheda, ha il segno della matita.
const editing = new BroadcastChannel('editing');
const tabId = crypto.randomUUID();
const others = new Map(); // scheda -> { page, dirty }
let announced = '';
export function announceEditing() {
  if (!editor) return; // l'editor non ha ancora preparato la raccolta
  const page = pages.some((entry) => entry.id === editor.docPage()) ? editor.docPage() : null;
  const dirty = Boolean(page) && editor.edited();
  const now = JSON.stringify({ page, dirty });
  if (now !== announced) {
    announced = now;
    editing.postMessage({ tab: tabId, page, dirty });
  }
  syncAddButton();
  markItems();
}
editing.addEventListener('message', ({ data }) => {
  if (data.hello) {
    announced = '';
    return announceEditing();
  }
  if (data.gone || !data.page) others.delete(data.tab);
  else others.set(data.tab, data);
  return markItems();
});
window.addEventListener('pagehide', () => editing.postMessage({ tab: tabId, gone: true }));

// Il pannello mostra l'immagine aperta: quando cambia (editor appena aperto, doppio clic, «come nuova») ci scorre da
// solo, così «Salva le modifiche nell'immagine 5» ha subito la sua immagine 5 davanti, con il bordo (Radu, 2/12)
let shownOpen = null;
function markItems() {
  const open = editor.docPage();
  const mine = open && editor.edited();
  for (const item of list.children) {
    const id = item.dataset.id;
    const edited = (mine && id === open) || [...others.values()].some((other) => other.dirty && other.page === id);
    item.classList.toggle('open', id === open);
    item.classList.toggle('edited', edited);
    const mark = item.querySelector('.edited-mark');
    if (mark) mark.hidden = !edited;
  }
  const item = open && [...list.children].find((entry) => entry.dataset.id === open);
  if (item && open !== shownOpen && !panel.hidden) {
    shownOpen = open;
    item.scrollIntoView({ block: 'nearest' });
  }
}

// Aggiunge come pagine, nell'ordine in cui arrivano, le immagini scelte o trascinate dal computer.
// Ogni file resta com'è: non viene ricodificato.
function addFiles(files) {
  // Di un PDF si scelgono le pagine nella pagina dei PDF, da cui si aggiungono al documento
  const isPdf = (file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  for (const pdf of files.filter(isPdf)) editor.openPdf(pdf);
  files = files.filter((file) => !isPdf(file));
  if (!files.length) return undefined;
  return work(t('docAdding'), async () => {
    let added = 0;
    for (const file of files) {
      const bitmap = await createImageBitmap(file).catch(() => null);
      if (!bitmap) continue; // non è un'immagine che il browser sa aprire
      // Come per le immagini aperte nell'editor, vale la densità dello schermo
      await appendPage(bitmap, file, window.devicePixelRatio || 1, file.name);
      bitmap.close();
      added++;
    }
    if (added) await changed();
    list.lastElementChild?.scrollIntoView({ block: 'nearest' });
    const skipped = files.length - added;
    editor.toast(t('docFilesAdded', added) + (skipped ? ` · ${t('docFilesSkipped', skipped)}` : ''), skipped ? 7000 : 3500);
  });
}

// I file trascinati sul pannello diventano pagine; altrove nell'editor verrebbero aperti come immagine
const carriesFiles = (e) => e.dataTransfer?.types.includes('Files');
panel.addEventListener('dragover', (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  $('#stage').classList.remove('drop');
  panel.classList.add('drop');
});
panel.addEventListener('dragleave', (e) => {
  if (!panel.contains(e.relatedTarget)) panel.classList.remove('drop');
});
panel.addEventListener('drop', (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  panel.classList.remove('drop');
  addFiles([...e.dataTransfer.files]);
});

async function removePage(id) {
  await deletePage(id);
  await changed();
}

// Svuotare la raccolta: prima si chiede conferma, lì accanto, dicendo che cosa succede all'immagine aperta. Se fa
// parte della raccolta (una sua immagine, o una parte di una cattura lunga) se ne va anche lei e l'editor resta vuoto;
// se no resta, e si può ancora salvare (Radu, 1/12: svuotata la raccolta, «Salva» salvava solo la parte 1).
function askClear(asking) {
  $('#doc-confirm').hidden = !asking;
  $('[data-doc="clear"]').hidden = asking;
  if (asking) $('#doc-confirm-text').textContent = `${t('docClearAsk')} ${clearDetail()}`;
}

export const openInCollection = () => pages.some((page) => page.id === editor.docPage());

function clearDetail() {
  const count = pages.length;
  if (!editor.ready()) return count === 1 ? t('docClearPlainOne') : t('docClearPlain', count);
  if (!openInCollection()) return count === 1 ? t('docClearKeepOne') : t('docClearKeep', count);
  const parts = partsOf(editor.docPage());
  const what = parts ? t('docClearWithCapture', count, parts.length) : count === 1 ? t('docClearOnlyOpen') : t('docClearWithOpen', count);
  return editor.edited() ? `${what} ${t('docClearLosesEdits')}` : what;
}

// Per 15 secondi dopo lo svuotamento, «Annulla» rimette tutto com'era, anche l'immagine aperta; intanto si può
// continuare a lavorare. Nell'archivio la raccolta è già vuota, ma questa scheda tiene i riferimenti alle immagini (non
// le immagini: quelle restano nei file dell'archivio, che Chrome cancella solo quando nessuno le usa più). Allo
// scadere dei 15 secondi la scheda li lascia andare tutti, e da lì Chrome cancella davvero i file: per chi lavora su
// un computer non suo, niente deve restare più del necessario.
const UNDO_SECONDS = 15;
async function emptyDocument() {
  askClear(false);
  let kept = await loadPages();
  let sources = await loadSources();
  let putBack = openInCollection() ? editor.setAside() : null;
  await clearPages();
  await changed();
  let left = UNDO_SECONDS;
  let timer = null;
  const forget = () => {
    clearInterval(timer);
    kept = null;
    sources = null;
    putBack = null;
  };
  const undo = {
    label: t('docClearUndo'),
    run: async () => {
      if (!kept) return; // tempo scaduto: non c'è più niente da rimettere
      const pagesBack = kept;
      const sourcesBack = sources;
      const editorBack = putBack;
      forget();
      editor.hideToast();
      for (const source of sourcesBack) await saveSource(source);
      await savePages(pagesBack);
      await changed();
      editorBack?.();
      editor.toast(t('docClearUndone'));
    },
  };
  const tick = () => {
    if (left <= 0) {
      if (!editor.toastOther(undo)) editor.hideToast();
      forget();
      return;
    }
    // Subito al posto di qualunque avviso; se dopo ne arriva un altro (per esempio «Copiato») il conto continua, e si
    // rivede quando quello sparisce
    if (left === UNDO_SECONDS || !editor.toastOther(undo)) editor.toast(t('docClearedUndo', left), 2000, undo);
    left -= 1;
  };
  tick();
  timer = setInterval(tick, 1000);
}

// Ciò che esce dalla raccolta è ciò che si vede (Radu, 29/12/2026: una copertura messa e non ancora salvata con «Salva le
// modifiche» mancava nel PDF, e il nome sotto si leggeva). L'immagine aperta esce con le sue modifiche, senza salvarle nella
// raccolta: la matita arancione resta. Le pagine si riprendono sempre dall'elenco di adesso: l'avviso «Salva più leggero» può
// arrivare dopo altre modifiche.
function asSeen(selection) {
  return selection.map((one) => pages.find((page) => page.id === one.id)).filter(Boolean).map((page) => {
    if (page.id !== editor.docPage() || !editor.edited()) return page;
    const seen = editor.image();
    return { ...page, source: undefined, seen, width: seen.width, height: seen.height, unit: editor.unit(), words: editor.words(), links: editor.links() };
  });
}

// Le modifiche in sospeso in un'altra scheda qui non ci sono: lo si dice prima, e non esce niente finché non si sceglie
function letOut(selection, go) {
  const missing = pages.flatMap((page, index) => (selection.some((one) => one.id === page.id)
    && [...others.values()].some((other) => other.dirty && other.page === page.id) ? [index + 1] : []));
  if (!missing.length) return go(asSeen(selection));
  return editor.toast(t(missing.length === 1 ? 'docEditedElsewhereOne' : 'docEditedElsewhere', missing.join(', ')), 60000, {
    label: t('docGoWithout'),
    run: () => {
      editor.hideToast();
      go(asSeen(selection));
    },
  });
}

// Immagine di una pagina, pronta per il PDF o la stampa; viene preparata solo quando serve.
// stamped: con il timbro della pagina sotto l'immagine (vedi verify.js), anche nel testo del PDF.
function sourceOf(page, stamped = false) {
  const layout = stamped && stampLayout(page.width, page.unit, { url: page.url, title: page.title, captured: page.captured ?? page.created, ads: page.ads });
  if (isLight(page)) {
    // Il testo di una pagina leggera arriva con la sua immagine
    let words = [];
    return {
      pixelsPerPoint: page.unit / POINTS_PER_CSS_PIXEL,
      words: async () => (layout ? [...words, ...stampWords(layout, page.height)] : words),
      canvas: async () => {
        const drawn = await drawLight(page);
        words = drawn.words;
        const canvas = document.createElement('canvas');
        canvas.width = drawn.bitmap.width;
        canvas.height = drawn.bitmap.height;
        canvas.getContext('2d', { willReadFrequently: true }).drawImage(drawn.bitmap, 0, 0);
        drawn.bitmap.close();
        return layout ? drawStamp(canvas, layout, page.unit) : canvas;
      },
    };
  }
  return {
    pixelsPerPoint: page.unit / POINTS_PER_CSS_PIXEL,
    words: layout ? [...(page.words || []), ...stampWords(layout, page.height)] : page.words,
    links: linksOn() ? page.links || [] : [],
    canvas: async () => {
      const image = page.seen || await createImageBitmap(page.blob); // seen: com'è adesso nell'editor (vedi asSeen)
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext('2d', { willReadFrequently: true }).drawImage(image, 0, 0);
      if (!page.seen) image.close();
      return layout ? drawStamp(canvas, layout, page.unit) : canvas;
    },
  };
}

// Mette nel documento l'immagine dell'editor (o aggiorna la pagina riaperta); la usa anche "Continua da qui"
export function addToDocument() {
  return addPage();
}

// Salva tutte le pagine in un PDF; la usano anche l'editor (scelta al salvataggio) e l'avviso delle catture a tappe
export function saveDocumentPdf() {
  return savePdf();
}

// La raccolta come immagini (PNG o JPEG), un file ciascuna, in una cartella nuova con data e ora (come «Salva tutto
// come file» della cattura di più schede, vedi files.js). Con «Misura delle pagine: A4» ogni pagina si divide nei
// fogli A4 del PDF, tagliati fra una riga di testo e l'altra: immagini che si leggono su un telefono, in una chat o
// in un documento; con «Originale» le pagine restano come sono. Con gli strumenti di verifica accesi ogni immagine ha
// il suo timbro e alla fine c'è il file con le impronte.
export function saveDocumentImages(format) {
  return saveImages(pages, format);
}

function saveImages(selection, format) {
  if (!selection.length) return undefined;
  return letOut(selection, (seen) => imagesOut(seen, format));
}

function imagesOut(selection, format) {
  const sources = ahead(selection.map((page) => sourceOf(page)));
  return saveImageItems(selection.map((page, index) => ({
    canvas: () => sources[index].canvas(),
    unit: page.unit,
    meta: { url: page.url, title: page.title, captured: page.captured ?? page.created, ads: page.ads },
  })), format, sheetLayout());
}

// L'immagine dell'editor divisa nei fogli scelti, un file ciascuno (vedi la tendina di Salva con «Misura»).
// saved(): quando i file sono salvati, per dire all'editor che l'immagine è al sicuro.
export function saveImageSheets(canvas, unit, meta, format, saved, sheet = 'a4') {
  return saveImageItems([{ canvas: async () => canvas, unit, meta }], format, sheet, saved);
}

// Il lavoro comune: items [{ canvas(), unit, meta }], ognuno intero o diviso nei fogli (sheet: 'a4', 'letter',
// 'legal', oppure false)
function saveImageItems(items, format, sheet, saved = null) {
  if (!items.length) return undefined;
  return work(t('preparing'), async () => {
    // La finestra della cartella si apre solo subito dopo il clic: prima di tutto il resto
    const picked = await chooseFolder('picantex-collection');
    if (picked === null) return editor.hideToast(); // finestra chiusa senza scegliere
    const verify = await verifyEnabled();
    const stamp = timeStamp();
    let save;
    let where;
    if (picked) {
      const folder = await picked.getDirectoryHandle(await freeName(picked, `${t('docFileName')} ${stamp}`), { create: true });
      save = (blob, file) => writeFile(folder, blob, file);
      where = `${picked.name}/${folder.name}`;
    } else {
      const folder = `Picantex/${t('docFileName')} ${stamp}`;
      save = (blob, file) => quietDownload(blob, `${folder}/${file}`);
      where = folder;
    }
    const extension = format === 'jpeg' ? 'jpg' : 'png';
    let stopped = false;
    const stop = { label: t('pdfStop'), run: () => { stopped = true; } };
    const fingerprints = [];
    let count = 0;
    for (const [index, item] of items.entries()) {
      if (stopped) break;
      editor.toast(t('docSavingImages', index + 1, items.length), 60000, stop);
      const canvas = await item.canvas();
      // I fogli della pagina, oppure la pagina intera
      const pieces = sheet
        ? paginate(canvas, item.unit / POINTS_PER_CSS_PIXEL, sheet).slices.map(({ top, rows }) => {
          const piece = document.createElement('canvas');
          piece.width = canvas.width;
          piece.height = rows;
          piece.getContext('2d').drawImage(canvas, 0, top, canvas.width, rows, 0, 0, canvas.width, rows);
          return piece;
        })
        : [canvas];
      const { meta } = item;
      for (let image of pieces) {
        if (stopped) break;
        if (verify) ({ canvas: image } = addStamp(image, meta, item.unit));
        let blob = await encode(image, format, item.unit);
        if (verify) blob = await embedStamp(blob, format, meta);
        count++;
        const number = String(count).padStart(2, '0');
        const name = verify && meta.url ? clip(`${number} ${safeName(hostOf(meta.url))} ${safeName(meta.title)}`, 120) : number;
        const file = `${name}.${extension}`;
        const result = await save(blob, file);
        if (result.cancelled) {
          stopped = true;
          count--;
          break;
        }
        if (verify) fingerprints.push(`${await sha256(blob)}  ${result.name || file}`);
      }
    }
    if (fingerprints.length) await save(new Blob([`${fingerprints.join('\n')}\n`], { type: 'application/octet-stream' }), 'impronte.sha256');
    editor.toast(stopped ? t('docImagesStopped', count, where) : t('docImagesSaved', count, where), 10000);
    if (count) countSave();
    if (count && !stopped) saved?.(count);
  });
}

// Le immagini delle pagine successive si preparano mentre si lavora su quella corrente: con le pagine leggere i
// lettori dei PDF disegnano così in parallelo (vedi pdf-reader.js). k: quante pagine avanti.
function ahead(images, k = laneCount()) {
  const started = new Map();
  const start = (index) => {
    if (index < images.length && !started.has(index)) {
      const ready = images[index].canvas();
      ready.catch(() => {}); // se ci si ferma prima, l'errore di una pagina preparata in anticipo non conta
      started.set(index, ready);
    }
    return started.get(index);
  };
  return images.map((image, index) => ({
    ...image,
    canvas: () => {
      for (let next = index + 1; next <= index + k; next++) start(next);
      const ready = start(index);
      started.delete(index);
      return ready;
    },
  }));
}

// selection: le pagine da salvare (di serie tutte), nell'ordine del documento. Con molte pagine l'avviso dice a che
// punto è e quanto manca, e ha «Ferma»; una pagina leggera che non si riesce a disegnare ferma il salvataggio.
// done(): il testo dell'avviso a salvataggio riuscito, se diverso da quello di serie. weight: il peso del PDF
// ('full', 'light', 'email', di serie quello della tendina di Salva; vedi weighedPdf e weightNotice in export.js)
function savePdf(selection = pages, done = null, weight = pdfWeight()) {
  if (!selection.length) return undefined;
  return letOut(selection, (seen) => pdfOut(seen, done, weight));
}

function pdfOut(selection, done, weight) {
  if (!selection.length) return undefined;
  const numberOf = (page) => pages.findIndex((one) => one.id === page.id) + 1;
  return work(t('preparing'), async () => {
    const verify = await verifyEnabled();
    const stamped = verify && editor.stamp();
    let started = Date.now();
    let stopped = false;
    let current = 0;
    const stop = { label: t('pdfStop'), run: () => { stopped = true; } };
    const onImage = (index) => {
      if (stopped) throw new Error('stopped');
      current = index;
      if (selection.length < 4) return;
      const eta = index >= 8 && selection.length > 10 ? timeLeft(((Date.now() - started) / index) * (selection.length - index)) : '';
      editor.toast(eta ? t('docPreparingEta', index + 1, selection.length, eta) : t('docPreparing', index + 1, selection.length), 60000, stop);
    };
    let made;
    try {
      // «Per email» può rifarlo una seconda volta con meno pixel: ogni giro riparte con le sue immagini
      made = await weighedPdf((options) => {
        started = Date.now();
        // In fondo, se si vuole, l'elenco dei link di tutte le immagini, divisi per immagine (vedi links.js)
        const list = linkListOn() ? linkListImages(selection.map((page) => ({
          label: t('linkListImage', String(numberOf(page))), links: page.links || [],
        })), linksOn()) : [];
        return imagesToPdf([...ahead(selection.map((page) => sourceOf(page, stamped))), ...list], sheetLayout(),
          stamped ? documentPdfInfo() : null, { ...options, onImage });
      }, weight);
    } catch (error) {
      if (error.message === 'stopped') return editor.toast(t('docSaveStopped'), 5000);
      if (error.message === 'stuck') return editor.toast(t('docPageStuck', numberOf(selection[current])), 10000);
      throw error;
    }
    const pdf = made.blob;
    // Da qui in poi è aperta la finestra di salvataggio: l'avviso "preparo il file" non serve più
    editor.hideToast();
    const name = await download(pdf, `${t('docFileName')}_${timeStamp()}.pdf`); // raccolta_2026-11-30_10-15-00.pdf
    const said = done ? done() : t(selection.length === pages.length ? 'docSaved' : 'docSavedChosen', selection.length);
    const notice = name && weightNotice(pdf.size, weight, made.shrunk, (next) => savePdf(selection, done, next));
    if (notice) editor.toast(`${said} · ${fileSize(pdf.size)} · ${notice.note}`, notice.action ? 30000 : 12000, notice.action);
    else if (name) editor.toast(`${said} · ${fileSize(pdf.size)}`, 8000);
    if (name) countSave();
    else editor.toast(t('saveCancelled'));
    if (name && chosen) stopChoosing();
    if (name && verify) editor.fingerprint({ name, hash: await sha256(pdf), saved: Date.now() });
  });
}

// --- Stampa ---

function clearSheets() {
  const area = $('#print-area');
  for (const image of area.querySelectorAll('img')) URL.revokeObjectURL(image.src);
  area.replaceChildren();
}

// Dalla tendina di Stampa: tutta la raccolta, le parti di una cattura, le immagini scelte (senza timbro: sourceOf
// vuole come secondo valore il timbro, non la posizione che darebbe map)
function printPages(selection) {
  if (!selection.length) return undefined;
  return letOut(selection, (seen) => printImages(ahead(seen.map((page) => sourceOf(page)))));
}
export const printDocument = () => printPages(pages);
export const printCaptureParts = (id) => printPages(partsOf(id) || []);

// Stampa le immagini sui fogli scelti nella tendina di Salva (A4 se la misura è «Originale»: si stampa su fogli),
// impaginate come nel PDF: [{ canvas, pixelsPerPoint }]
export function printImages(images) {
  return work(t('printing'), async () => {
    clearSheets();
    const sheet = sheetLayout() || 'a4';
    const paper = sheetOf(sheet);
    // La misura del foglio per Chrome e per ogni foglio della stampa (vedi @page in editor.css)
    let size = document.getElementById('print-size');
    if (!size) {
      size = document.createElement('style');
      size.id = 'print-size';
      document.head.append(size);
    }
    size.textContent = `@page { size: ${paper.width}pt ${paper.height}pt; margin: 0; }
      @media print { .sheet { width: ${paper.width}pt; height: ${paper.height}pt; padding: ${paper.margin}pt; } }`;
    for (const image of images) {
      const canvas = typeof image.canvas === 'function' ? await image.canvas() : image.canvas;
      const { scale, slices } = paginate(canvas, image.pixelsPerPoint, sheet);
      for (const { top, rows } of slices) {
        const piece = new OffscreenCanvas(canvas.width, rows);
        piece.getContext('2d').drawImage(canvas, 0, -top);
        const picture = new Image();
        picture.src = URL.createObjectURL(await piece.convertToBlob());
        picture.style.width = `${canvas.width * scale}pt`;
        picture.style.height = `${rows * scale}pt`;
        const sheet = document.createElement('div');
        sheet.className = 'sheet';
        sheet.append(picture);
        $('#print-area').append(sheet);
        await picture.decode();
      }
    }
    editor.hideToast();
    window.print();
  });
}
