// Documento a più pagine: le immagini che l'utente mette da parte dall'editor per salvarle in un
// solo PDF o stamparle insieme. Le pagine stanno nell'archivio locale finché non le toglie lui.
import { compose, download, encode, fileSize, pdfWeight, timeStamp, weighedPdf, weightNotice } from './export.js';
import { t } from './i18n.js';
import { linkListImages, linkListOn, linksOn } from './links.js';
import { POINTS_PER_CSS_PIXEL, imagesToPdf, paginate, sheetOf } from './pdf.js';
import { countSave } from './rating.js';
import { PAGE_SCALE, createReader, laneCount, timeLeft } from './pdf-reader.js';
import { eraseTrash, loadAllMarks, loadMarks, loadPage, loadPages, loadSource, loadTrash, openLine, orderPages, purgeTrash, putBack, saveMarks, savePage, setMarksThumb, setPageThumb, setTrashThumb, toTrash, trashEnd } from './store.js';
import { addStamp, documentPdfInfo, drawStamp, embedStamp, sha256, stampLayout, stampWords, verifyEnabled } from './verify.js';
import { lookOf, visibleLinks, visibleWords } from './visible.js';
import { chooseFolder, clip, freeName, draggedFrom, hostOf, originOf, quietDownload, safeName, writeFile } from './files.js';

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
let pages = []; // le immagini della raccolta con i loro segni (vedi withMarks)
let working = false;
// Questa sessione di Chrome (vedi chromeSession): le immagini su cui si è lavorato da quando è aperto hanno la matita gialla
let session = '';
// Le immagini nell'elenco: in mezzo ci sono le righe con i siti (vedi siteRow), che non sono immagini
const items = () => [...list.querySelectorAll('li')];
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

// --- Le immagini e i loro segni (1.14) ---
// Una pagina della raccolta è l'immagine originale con il suo testo; segni e ritaglio stanno a parte (vedi MARKS in
// store.js), si salvano da soli a ogni modifica e si disegnano quando servono: aprendola, in un PDF, stampando. Qui le due
// cose si uniscono: blob, words, links e unit sono dell'originale, width e height quelle dell'immagine ritagliata.
// raw: la pagina com'è nell'archivio. marked: ha dei segni o un ritaglio.
function withMarks(raw, kept) {
  // Un'immagine tenuta modificabile prima che i segni avessero il loro posto: l'originale è dentro editable
  const { editable, ...page } = raw;
  const before = editable && {
    blob: editable.original, unit: editable.unit, words: editable.text, links: editable.links,
  };
  const found = kept || editable;
  const marks = found && { objects: found.objects, crop: found.crop };
  if (!marks) return { ...page, raw, marks: null, marked: false };
  const { objects, crop } = marks;
  // La misura di una pagina di PDF è calcolata, quella dell'immagine disegnata può avere un pixel di differenza
  const whole = !editable && !crop.x && !crop.y && Math.abs(crop.w - page.width) <= 1 && Math.abs(crop.h - page.height) <= 1;
  return {
    ...page, ...before, raw, marks,
    marked: Boolean(objects.length || !whole),
    thumb: kept?.thumb || page.thumb,
    // La miniatura è di prima dell'ultima modifica: si rifà appena si può (vedi lazyThumb)
    oldThumb: Boolean(kept) && kept.thumbAt !== kept.at,
    at: kept?.at,
    session: kept?.session,
    width: crop.w, height: crop.h,
    span: wholePart(page, { width: crop.w, height: crop.h }),
  };
}

// Il testo, i link e lo sguardo della ricerca (vedi visible.js) di una pagina della raccolta
const sceneOf = (page) => ({ ...page.marks, text: page.words || [], links: page.links || [] });
const wordsOf = (page) => (page.marks ? visibleWords(sceneOf(page)) : page.words || []);
const linksOf = (page) => (page.marks ? visibleLinks(sceneOf(page)) : page.links || []);

// Una pagina della raccolta: { blob, unit, words, … } dell'originale, e marks
export const pageOf = (id) => pages.find((page) => page.id === id);
// Una scheda riaperta su un'immagine che è nel cestino: non si mostra (la cattura da cui viene non ha i suoi segni, nemmeno le
// coperture), e quando la si rimette l'avviso sparisce
export function isBinned(id) {
  if (!trash.some((one) => one.id === id)) return false;
  gone = id;
  return true;
}

// options: ready() dice se c'è un'immagine; base() è l'originale su una tela, original() lo stesso da mettere nella raccolta, con il
// testo; snapshot() i segni e il ritaglio di adesso, edited() se sono da salvare, touched() se non sono solo quelli di un file riaperto; openPdf(file, from) apre un PDF nella pagina dei PDF;
// editableFile(file, from) riconosce un file modificabile (vedi editablePage in editor.js);
// docPage() la pagina del documento riaperta nell'editor, se è una di queste; openPage(page) riapre una pagina nell'editor;
// cover(box, unit) la copertura di una parola trovata; goneFromList() lo stesso perché è stata tolta dalla raccolta, backInList() quando ci torna; busy() dice se si sta preparando un file; settle() mette al sicuro tutto, anche un testo a metà; letGo(id) toglie l'immagine dallo
// schermo, perché ora è aperta in un'altra scheda; toast e hideToast mostrano gli avvisi; relayout() va chiamata quando cambia lo spazio per l'immagine.
export async function setupDocument(options) {
  editor = options;
  panel.addEventListener('click', onClick);
  fileInput.addEventListener('change', () => {
    addFiles([...fileInput.files]);
    fileInput.value = '';
  });
  // { marks: id }: sono cambiati solo i segni di un'immagine; se no, la raccolta
  channel.addEventListener('message', ({ data }) => (data?.marks ? refreshMarks(data.marks) : refresh()));
  editing.postMessage({ hello: true });
  session = await chromeSession();
  openLine().catch(() => {}); // riprova saveMarks, e se non va lo dice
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

// Il nome di questa sessione di Chrome: chrome.storage.session si svuota quando Chrome si chiude. Con un «lock», perché due schede
// aperte insieme non ne facciano due
function chromeSession() {
  return navigator.locks.request('session', async () => {
    const kept = (await chrome.storage.session.get('session')).session;
    if (kept) return kept;
    const fresh = crypto.randomUUID();
    await chrome.storage.session.set({ session: fresh });
    return fresh;
  }).catch(() => crypto.randomUUID());
}

// Aprire un'immagine della raccolta ricarica l'editor: l'elenco torna dov'era (Radu, 28/12/2026). sessionStorage: vale
// solo per questa scheda
let scrollBack = sessionStorage.getItem('docScroll') === null ? null : Number(sessionStorage.getItem('docScroll'));
sessionStorage.removeItem('docScroll');
window.addEventListener('pagehide', () => {
  if (!panel.hidden) sessionStorage.setItem('docScroll', list.scrollTop);
});

// remember: la scelta vale anche per le prossime schede dell'editor
export function toggleDocument(open = panel.hidden, remember = true) {
  panel.hidden = !open;
  if (!open && chosen) stopChoosing();
  if (!open && trashOpen) showTrash(false);
  if (remember) localStorage.setItem('document', open ? 'open' : 'closed');
  $('[data-action="doc-toggle"]').classList.toggle('active', open);
  drawInvite();
  if (open) {
    if (scrollBack !== null) list.scrollTop = scrollBack;
    scrollBack = null;
    shownOpen = null; // riaperto il pannello: si torna a mostrare l'immagine aperta
    markItems();
  }
  askClear(false);
  editor.relayout();
}

// L'invito dell'editor vuoto (Radu, 30/12/2026): con delle immagini nella raccolta dice che si può aprire anche una di quelle. Se la
// colonna è chiusa, «raccolta» la apre
function drawInvite() {
  const invite = $('#open-prompt');
  if (!pages.length) {
    invite.textContent = t('openPrompt');
    return;
  }
  const word = document.createElement(panel.hidden ? 'button' : 'span');
  word.textContent = t('openPromptLink');
  if (panel.hidden) {
    word.className = 'link';
    word.dataset.action = 'doc-toggle';
  }
  const [before, after] = t('openPromptPick', '\n').split('\n');
  invite.replaceChildren(before, word, after);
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

// «Continua da qui» finito (Radu, 28/12/2026): Picantex torna nella scheda che ha già aperta quella cattura (vedi
// backToEditor in background.js). L'immagine aperta resta, con le sue modifiche; si aggiorna solo la raccolta, e arriva
// l'avviso con le parti aggiunte.
const resumed = new BroadcastChannel('resumed');
let news = null; // l'avviso arrivato, da mostrare quando la raccolta è aggiornata
let seen = Date.now(); // quando questa scheda è stata guardata l'ultima volta
document.addEventListener('visibilitychange', () => { seen = Date.now(); });
resumed.addEventListener('message', async ({ data }) => {
  if (!editor || !(data.ask || data.take)) return;
  const { id: tab } = await chrome.tabs.getCurrent();
  if (data.ask) {
    const open = editor.ready() && pages.find((page) => page.id === editor.docPage());
    // Quella da cui la ripresa è partita (home) va bene anche se intanto mostra un'altra immagine
    if (open?.group === data.group || (tab === data.home && editor.ready())) resumed.postMessage({ here: data.ask, tab, seen });
  } else if (data.tab === tab) {
    news = data.news;
    resumed.postMessage({ took: data.take, tab });
  }
});

// Porta davanti, nell'elenco, un'immagine della raccolta
export function showInList(id) {
  items().find((item) => item.dataset.id === id)?.scrollIntoView({ block: 'nearest' });
}

// La striscia in cima alla raccolta: una cattura fermata a metà si può continuare finché la sua pagina è aperta, anche
// dopo che l'avviso è sparito (Radu, 28/12/2026). Vale per una cattura che ha delle parti nella raccolta, o che è
// aperta qui; se sono più d'una, quella dell'immagine aperta, poi l'ultima fermata.
let pending = null; // { tabId, url, from, reach, group, … }
async function drawPending() {
  const kept = await chrome.storage.session.get(null).catch(() => ({}));
  const open = pages.find((page) => page.id === editor.docPage())?.group || editor.stoppedGroup();
  pending = Object.entries(kept)
    .filter(([key, one]) => /^resume:\d+$/.test(key) && one?.group && (one.group === open || pages.some((page) => page.group === one.group)))
    .map(([key, one]) => ({ ...one, tabId: Number(key.slice(7)) }))
    .sort((a, b) => (b.group === open) - (a.group === open) || (b.at || 0) - (a.at || 0))[0] || null;
  $('#doc-resume').hidden = !pending;
  if (!pending) return;
  $('#doc-resume-page').textContent = pending.title || pending.url;
  $('#doc-resume-page').title = pending.title || pending.url;
  $('#doc-resume-lost').hidden = !pending.lost;
  $('[data-doc="resume"]').hidden = Boolean(pending.lost);
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (editor && area === 'session' && Object.keys(changes).some((key) => key.startsWith('resume:'))) drawPending();
});

// Una lettura alla volta, e da capo se intanto è cambiato un segno: una lettura vecchia che finisce per ultima farebbe uscire
// nei PDF un'immagine senza la sua ultima copertura
let reading = Promise.resolve();
let touches = 0; // quante volte sono cambiati i segni di un'immagine (vedi redrawPage)
function readAll() {
  reading = reading.catch(() => {}).then(async () => {
    let before;
    do {
      before = touches;
      const [all, kept, away] = await Promise.all([loadPages(), loadAllMarks(), loadTrash()]);
      trash = away;
      pages = all.map((page) => withMarks(page, kept.get(page.id)));
    } while (touches !== before);
  });
  return reading;
}

let reloading = false; // la pagina sta per ricaricarsi: non si ricomincia
let gone = null; // l'immagine che era aperta qui e che un'altra scheda ha tolto dalla raccolta
async function refresh() {
  const was = editor.ready() && openInCollection() ? editor.docPage() : null;
  await readAll();
  if (gone && pageOf(gone)) { // rimessa: l'avviso non vale più
    gone = null;
    editor.backInList();
  }
  // Tolta dalla raccolta in un'altra scheda: via anche da qui, se no resterebbe sullo schermo ciò che di là si è eliminato. Non se ha
  // delle modifiche che non sono al sicuro, o se se ne sta preparando un file
  if (was && editor.docPage() === was && !pageOf(was) && !editor.edited() && !inUse()) {
    gone = was;
    editor.goneFromList();
    leavePage(was);
    announceEditing();
  }
  // Rimessa mentre qui si continuava a modificarla: vale ciò che c'è qui
  if (!was && editor.ready() && openInCollection() && editor.edited()) keepMarks();
  // Continuando la cattura, la parte aperta qui è stata accorciata all'ultima riga intera (vedi trimPart in background.js)
  const shown = pages.find((page) => page.id === editor.docPage());
  const arrived = news;
  news = null;
  if (!reloading && shown?.span?.trimmed && !shown.span.edited && editor.ready() && !editor.edited() && editor.height() > shown.height) {
    reloading = true;
    editor.reload(shown, arrived); // l'avviso lo mostra la pagina ricaricata
  }
  drawDocument();
  if (arrived && !reloading) editor.longNotice(arrived);
  closeUnusedReaders();
}

// I segni di una sola immagine, cambiati in un'altra scheda: si rifà solo la sua miniatura
async function refreshMarks(id) {
  touches += 1;
  const kept = await loadMarks(id);
  const page = pageOf(id);
  if (!page || !kept || kept.at < page.at) return; // tolta, o intanto ce ne sono di più nuovi
  redrawPage(id, kept);
  editor.collectionChanged();
}

function redrawPage(id, kept) {
  const index = pages.findIndex((page) => page.id === id);
  if (index < 0) return;
  touches += 1;
  pages[index] = withMarks(pages[index].raw, kept);
  const item = items().find((one) => one.dataset.id === id);
  if (!item || item === dragged) return;
  const image = item.querySelector('img');
  if (image.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
  lazyThumbs.unobserve(item);
  item.replaceWith(pageItem(pages[index], index));
  markItems();
}

// Ridisegna il pannello; va richiamata anche quando cambia la lingua
export function drawDocument() {
  // In alto nell'editor: «Parte 1 di 5», se l'immagine aperta è una parte di una cattura lunghissima
  const open = partsOf(editor.docPage());
  const partOf = $('#part-of');
  partOf.hidden = !open;
  if (open) partOf.textContent = t('partOfCapture', open.findIndex((entry) => entry.id === editor.docPage()) + 1, open.length);
  for (const image of list.querySelectorAll('img')) if (image.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
  for (const item of items()) lazyThumbs.unobserve(item);
  const scrolled = list.scrollTop;
  // Una riga con il sito quando cambia rispetto all'immagine di prima (Radu, 29/12/2026): l'ordine resta quello scelto
  list.replaceChildren(...pages.flatMap((page, index) => {
    const row = index && siteOf(page) === siteOf(pages[index - 1]) ? [] : [siteRow(page)];
    return [...row, pageItem(page, index)];
  }));
  list.scrollTop = scrolled;
  drawPending();
  drawInvite();
  editor.collectionChanged();
  const count = pages.length;
  $('#doc-count').textContent = count || '';
  $('#doc-title').textContent = count
    ? `${t('docTitle')} · ${t(count === 1 ? 'docPagesOne' : 'docPagesMany', count)}`
    : t('docTitle');
  $('#doc-empty').hidden = count > 0;
  drawTrash();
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
  trashOpen = false;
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

// Una miniatura di prima dell'ultima modifica non si mostra: dopo «Copri» in tutta la raccolta farebbe rivedere il nome appena coperto
// (Brace, 30/12/2026). Quella dell'immagine aperta sì: si rifà subito, e a ogni segno lampeggerebbe
function showThumb(image, page) {
  if (page.thumb && (!page.oldThumb || (editor.ready() && page.id === editor.docPage()))) {
    image.src = URL.createObjectURL(page.thumb);
  } else {
    // Un foglio bianco della sua forma, finché la miniatura arriva
    const height = isLight(page) && !page.marks ? page.height : Math.min(page.height, (THUMB_HEIGHT * Math.max(THUMB_WIDTH, page.width)) / THUMB_WIDTH);
    image.className = 'waiting';
    image.src = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${page.width} ${height}"><rect width="100%" height="100%" fill="#fff"/></svg>`)}`;
  }
}

// Da dove viene un'immagine: il sito, o «Dal computer». from: l'indirizzo di un file aperto da una scheda di Chrome; sta a parte
// perché url è ciò che il timbro dichiara come pagina catturata. Le pagine dei PDF aggiunte prima della 1.14 non lo dicono.
function siteOf(page) {
  const address = page.url || page.from;
  if (!address && isLight(page)) return 'PDF';
  const { kind, name } = originOf(address, page.title);
  return kind === 'computer' ? t('siteComputer') : kind === 'clipboard' ? t('siteClipboard') : name;
}

function siteRow(page) {
  const row = document.createElement('div');
  row.className = 'site';
  row.textContent = siteOf(page);
  row.title = row.textContent;
  return row;
}

// Il titolo, su una riga; per intero, con l'indirizzo se è di un sito, passandoci sopra. null se non dice niente di più della riga
function titleLine(page) {
  if (!page.title || page.title === siteOf(page)) return null;
  const line = document.createElement('span');
  line.className = 'title';
  line.textContent = page.title;
  const address = page.url || page.from;
  line.title = /^https?:/i.test(address) ? `${page.title}\n${address}` : page.title;
  return line;
}

function pageItem(page, index) {
  const item = document.createElement('li');
  item.draggable = !chosen;
  item.dataset.id = page.id;
  item.title = chosen ? t('docPickTitle') : t('docDragTitle');

  const image = new Image();
  image.alt = '';
  image.draggable = false;
  // Il posto della miniatura si tiene da subito: se l'elenco si allungasse mentre le immagini arrivano, quella aperta
  // scivolerebbe fuori vista (Radu, 28/12/2026). Quando l'immagine c'è, valgono le sue misure
  image.width = THUMB_WIDTH;
  const tall = Math.round((page.height * THUMB_WIDTH) / page.width) || 1;
  image.height = isLight(page) && !page.marks ? tall : Math.min(tall, Math.round(THUMB_HEIGHT * Math.max(1, THUMB_WIDTH / page.width)));
  showThumb(image, page);
  if (!page.thumb || page.oldThumb) lazyThumbs.observe(item);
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
  mark.textContent = '!';

  // Un bollino solo (Radu, 29/12/2026). Matita gialla: l'immagine ha dei segni o un ritaglio, e ci si è lavorato da quando Chrome è
  // aperto; azzurra: i segni sono di prima. Si possono sempre cambiare. Il punto esclamativo arancione, per le modifiche che non si
  // è riusciti a salvare, copre la matita.
  const editable = document.createElement('span');
  editable.className = 'editable-mark';
  const now = page.session === session;
  editable.classList.toggle('now', now);
  editable.title = t(now ? 'docWorkedMark' : 'docEditableMark');
  editable.hidden = !page.marked;
  editable.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 20l4-1 11-11-3-3L5 16z"/></svg>';

  item.append(...[image, number, remove, titleLine(page), size, mark, editable].filter(Boolean));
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
  const used = new Set([...pages, ...(trashOpen ? trash.map((one) => one.page) : [])].filter(isLight).map((page) => page.source));
  for (const [source, reader] of readers) {
    if (used.has(source)) continue;
    readers.delete(source);
    reader.then((one) => one.close(), () => {});
  }
}

// Punti tipografici della larghezza di una pagina leggera (la sua misura in pixel è a PAGE_SCALE)
const pointsWide = (page) => (page.width * POINTS_PER_CSS_PIXEL) / page.unit;

// Le immagini della raccolta, per cercarvi (vedi find.js): il testo c'è già; quello di una pagina leggera si legge dal
// suo PDF con read(), che dà { words, turned } (turned: c'è anche del testo ruotato, che non si può cercare; una pagina di PDF già
// disegnata lo tiene scritto)
// words: tutte le parole dell'originale; look(): che cosa se ne legge ancora sotto i segni (null: tutto). Le parole di una pagina
// leggera hanno le misure della pagina intera, anche se l'immagine si disegna piccola: è lì che stanno i segni.
// named(): il titolo, l'indirizzo e i link che si vedono ancora, dove un nome coperto può restare scritto (vedi coverAll in find.js)
export const searchable = () => pages.map((page) => ({
  id: page.id,
  look: () => (page.marks ? lookOf(page.marks) : null),
  named: () => [page.title, page.url, ...linksOf(page).map((link) => link.href)].filter(Boolean),
  ...(isLight(page)
    ? { read: async () => (await readerFor(page.source)).render(page.number, { text: true, scale: 0.2, textScale: PAGE_SCALE, type: 'image/jpeg' }) }
    : { words: page.words || [], turned: page.turned }),
}));

// La pagina intera, con il suo testo: { bitmap, words } oppure, con png, { blob, words }
async function drawLight(page, { png = false } = {}) {
  const reader = await readerFor(page.source);
  return reader.render(page.number, { text: true, bitmap: !png });
}

// L'immagine originale di una pagina, da chiudere dopo l'uso, con il suo testo
async function drawOriginal(page) {
  if (isLight(page)) return drawLight(page);
  return { bitmap: await createImageBitmap(page.blob), words: page.words || [] };
}

// Miniature che mancano o non sono aggiornate: si fanno quando nel pannello si arriva lì, una alla volta, e restano
// nell'archivio. Mancano quelle delle pagine leggere mai guardate; sono vecchie quelle di un'immagine lasciata subito dopo
// averla modificata (il segno è già salvato, la miniatura viene dopo: vedi thumbSoon).
const lazyThumbs = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    lazyThumbs.unobserve(entry.target);
    lazyThumb(entry.target.dataset.id);
  }
}, { root: list, rootMargin: '600px 0px' }); // l'anticipo si misura sull'elenco che scorre, non sulla finestra

let marksThumbs = Promise.resolve();
function lazyThumb(id) {
  const page = pages.find((entry) => entry.id === id);
  if (!page || (page.thumb && !page.oldThumb)) return undefined;
  if (!page.marks) return drawLightThumb(page);
  // Se è aperta, qui o in un'altra scheda, ci pensa chi la sta modificando
  if (id === editor.docPage()) return thumbSoon();
  if ([...others.values()].some((other) => other.page === id)) return undefined;
  marksThumbs = marksThumbs.then(() => drawMarksThumb(id)).catch((error) => console.warn('miniatura', id, error));
  return marksThumbs;
}

async function lightThumb(page) {
  const reader = await readerFor(page.source);
  return (await reader.render(page.number, { scale: THUMB_WIDTH / pointsWide(page), type: 'image/jpeg' })).blob;
}

async function drawLightThumb(page) {
  try {
    const blob = await lightThumb(page);
    page.thumb = blob;
    page.raw.thumb = blob;
    await setPageThumb(page.id, blob);
    const image = items().find((item) => item.dataset.id === page.id)?.querySelector('img');
    if (image) {
      image.src = URL.createObjectURL(blob);
      image.classList.remove('waiting');
    }
  } catch (error) {
    console.warn('miniatura', page.number, error);
  }
}

async function drawMarksThumb(id) {
  const page = pages.find((entry) => entry.id === id);
  if (!page || (page.thumb && !page.oldThumb)) return; // tolta intanto, o già fatta
  await keepThumb(id, page.at, await originalThumb(page));
}

async function originalThumb(page) {
  const { bitmap } = await drawOriginal(page);
  const thumb = await marksThumb(bitmap, page.marks);
  bitmap.close();
  return thumb;
}

// Lo stesso nel cestino: ci finisce anche un'immagine che nella raccolta non si era ancora guardata
const trashThumbs = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    trashThumbs.unobserve(entry.target);
    const { id } = entry.target.dataset;
    marksThumbs = marksThumbs.then(() => drawTrashThumb(id)).catch((error) => console.warn('miniatura', id, error));
  }
}, { root: $('#trash-pages'), rootMargin: '600px 0px' });

async function drawTrashThumb(id) {
  const one = trash.find((entry) => entry.id === id);
  const page = one && withMarks(one.page, one.marks);
  if (!trashOpen || !page || (page.thumb && !page.oldThumb)) return; // rimessa o eliminata intanto, o già fatta
  const thumb = page.marks ? await originalThumb(page) : await lightThumb(page);
  await setTrashThumb(id, page.at, thumb);
  if (one.marks) Object.assign(one.marks, { thumb, thumbAt: one.marks.at });
  else one.page.thumb = thumb;
  const image = [...$('#trash-pages').children].find((item) => item.dataset.id === id)?.querySelector('img');
  if (!image) return;
  image.src = URL.createObjectURL(thumb);
  image.classList.remove('waiting');
}

// La cima dell'immagine con i segni: quanto serve per la miniatura
const topOf = (base, { objects, crop }) => compose({ base, objects, crop }, (THUMB_HEIGHT * Math.max(THUMB_WIDTH, crop.w)) / THUMB_WIDTH);
const marksThumb = (base, marks) => thumbnail(topOf(base, marks));

async function keepThumb(id, at, thumb) {
  if (!at) return; // segni di prima della 1.14: la miniatura della pagina va già bene
  await setMarksThumb(id, at, thumb);
  const page = pageOf(id);
  if (page?.at !== at) return; // intanto i segni sono cambiati: ce ne sarà un'altra
  redrawPage(id, { ...page.marks, at, thumb, thumbAt: at, session: page.session });
  channel.postMessage({ marks: id });
}

// Il documento è cambiato: lo sanno anche le altre schede dell'editor
async function changed() {
  channel.postMessage('changed');
  await refresh();
}

// «Tieni solo queste»: le altre vanno nel cestino. ids: quelle da tenere (appena catturate); old: oppure quelle da togliere, che
// c'erano prima di una cattura di più schede
export async function keepOnlyNew(ids, old = null) {
  await readAll();
  const away = pages.map((page) => page.id).filter((id) => (old ? old.includes(id) : !ids.includes(id)));
  if (!away.length) return editor.toast(t('keptOnlyNew'), 5000);
  return bin(away, `${t('keptOnlyNew')} `);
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
  await orderPages(items().map((item) => item.dataset.id));
  await changed();
});

// Una pagina trascinata nell'area di lavoro, o con un clic, si riapre nell'editor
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
// Un clic su una pagina la apre nell'editor (Radu, 27/12/2026; prima ne servivano due). Il clic arriva al rilascio, e
// dopo un trascinamento Chrome non lo manda: trascinando si riordina e basta. Il secondo clic di chi ne fa due non conta,
// e l'immagine già aperta resta com'è. Mentre si scelgono le pagine, il clic mette o toglie la spunta.
list.addEventListener('click', (e) => {
  const item = e.target.closest('li');
  if (!item || e.target.closest('[data-doc]')) return;
  if (chosen) {
    e.preventDefault(); // la spunta la mette togglePick, non il clic sulla casella
    togglePick(item.dataset.id);
  } else if (e.detail < 2 && item.dataset.id !== editor.docPage()) reopen(item.dataset.id);
});

export async function reopen(id) {
  const page = pages.find((entry) => entry.id === id);
  if (!page || covering) return undefined; // aprendola l'editor si ricarica, e «Copri» si fermerebbe a metà
  if (!isLight(page)) return editor.openPage(page);
  // Una pagina leggera si disegna prima di aprirla
  return work(t('preparing'), async () => {
    const { blob, words } = await drawLight(page, { png: true });
    editor.hideToast();
    editor.openPage({ ...page, blob, words });
  });
}

// --- Un'immagine si modifica in una scheda sola ---
// Le modifiche si salvano da sole: con la stessa immagine aperta in due schede, la seconda rimetterebbe i segni di quando
// l'aveva aperta, e una copertura messa nella prima sparirebbe (Radu, 29/12/2026: si modifica in una sola). Chi apre
// un'immagine la prende con un «lock» di Chrome, che si libera da solo quando la scheda si chiude o ne apre un'altra.
// L'immagine si apre dove si clicca: la scheda che la teneva prima salva tutto, poi la lascia (vedi takeOver e giveUp).
const lockOf = (id) => `page:${id}`;
const holds = new Map(); // le immagini di questa scheda -> la funzione che le lascia

// Vero se adesso è di questa scheda. Ricaricando la pagina, quella di prima può impiegare un attimo a lasciarla
export function holdPage(id) {
  return new Promise((resolve) => {
    navigator.locks.request(lockOf(id), { signal: AbortSignal.timeout(1000) }, () => {
      resolve(true);
      return new Promise((leave) => { holds.set(id, leave); }); // fino alla chiusura, o finché un'altra scheda la chiede
    }).catch(() => resolve(false));
  });
}

// Un'immagine appena presa: con i segni di adesso. Fra la lettura della raccolta e il «lock» un'altra scheda può averne coperto
// qualcosa (vedi changeMarks), e questa lo rimetterebbe com'era
export async function freshPage(id) {
  await refreshMarks(id);
  return pageOf(id);
}

function leavePage(id) {
  holds.get(id)?.();
  holds.delete(id);
}

const heldElsewhere = async (id) => !holds.has(id) && (await navigator.locks.query()).held.some((lock) => lock.name === lockOf(id));

// Chiede l'immagine alla scheda che la tiene. Vero se è libera; se no non si forza: è quella scheda a venire davanti, perché le
// ultime modifiche potrebbero essere solo lì.
const GIVE_MS = 2000; // quanto le si lascia per salvare e rispondere
let asking = null; // { id, stop } l'immagine che si sta chiedendo, una alla volta
export async function takeOver(id) {
  if (asking) return false; // un altro clic mentre si aspetta
  if (!(await heldElsewhere(id))) return true;
  const stop = new AbortController();
  asking = { id, stop };
  const late = setTimeout(() => stop.abort('late'), GIVE_MS + 500);
  editing.postMessage({ give: id, before: Date.now() + GIVE_MS });
  const free = await navigator.locks.request(lockOf(id), { signal: stop.signal }, () => true).catch(() => false);
  clearTimeout(late);
  asking = null;
  if (!free && stop.signal.reason === 'late') {
    editing.postMessage({ show: id });
    editor.toast(t('docStillBusy'), 6000);
  }
  return free;
}

// Un'altra scheda chiede l'immagine aperta qui: si salva tutto, anche un testo a metà, e solo dopo la si lascia e la si dimentica
// (i file salvati da qui devono avere i segni nuovi, non quelli di questo schermo: vedi asSeen). Se il salvataggio non riesce, o se
// qui si sta ancora preparando un file, resta qui.
const inUse = () => working || editor.busy();
async function giveUp(id, before) {
  if (id !== editor.docPage() || !editor.ready() || Date.now() > before) return;
  const safe = !inUse() && await editor.settle();
  if (Date.now() > before) return; // di là non si aspetta più: arriva «show»
  if (!safe || inUse() || editor.docPage() !== id || editor.edited()) {
    editing.postMessage({ stays: id });
    showMe();
    return;
  }
  editor.letGo(id);
  leavePage(id);
  announceEditing();
}

// «Riportala qui e chiudi le altre schede di Picantex» (Radu, 29/12/2026). Ogni scheda dell'editor si chiude da sola, e solo se non
// si perde niente: salva, e se non può chiudersi risponde perché. La guida e la pagina dei PDF restano.
const CLOSE_MS = GIVE_MS + 500;
let answers = null; // { ask, why: scheda -> motivo } finché si aspettano le risposte
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function closeOthers() {
  const ask = crypto.randomUUID();
  const tab = await chrome.tabs.getCurrent();
  const left = async () => (await chrome.runtime.getContexts({ contextTypes: ['TAB'] }))
    .filter((one) => one.tabId !== tab.id && new URL(one.documentUrl).pathname === '/editor.html').length;
  answers = { ask, why: new Map() };
  editing.postMessage({ close: ask, before: Date.now() + CLOSE_MS });
  const end = Date.now() + CLOSE_MS + 300; // chi si chiude all'ultimo momento
  let open = await left();
  while (open > answers.why.size && Date.now() < end) {
    await sleep(150);
    open = await left();
  }
  const why = [...answers.why.values()];
  answers = null;
  if (!open) return;
  while (editor.toastOther(null)) await sleep(500); // prima un avviso con dei pulsanti, che aspetta una risposta
  editor.toast(open > 1 ? t('docTabsKept', String(open)) : t(why[0] === 'new' ? 'docTabKeptNew' : 'docTabKeptBusy'), 10000);
}

async function closeMe(ask, before) {
  const stay = (why) => editing.postMessage({ kept: ask, tab: tabId, why });
  const waiting = () => inUse() || editor.toastOther(null); // un avviso con dei pulsanti aspetta una risposta
  if (waiting() || editor.loading()) return stay('busy');
  if (editor.ready()) {
    const safe = await editor.settle();
    if (!openInCollection()) return stay('new');
    if (!safe || editor.edited() || waiting()) return stay('busy');
  }
  if (Date.now() > before) return undefined; // di là si è già detto che resta aperta
  return chrome.tabs.remove((await chrome.tabs.getCurrent()).id);
}

// Questa scheda viene davanti, e dice perché. Un avviso con dei pulsanti non si copre: è «Non riesco a salvare…», o un file che si
// sta preparando, con «Ferma»
async function showMe() {
  const tab = await chrome.tabs.getCurrent();
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  if (!editor.toastOther(null)) editor.toast(t('docStayedHere'), 8000);
}

// --- Azioni ---

function onClick(e) {
  const button = e.target.closest('[data-doc]');
  if (!button || button.disabled) return;
  const run = {
    close: () => toggleDocument(false),
    add: () => addToDocument(),
    files: () => fileInput.click(),
    remove: () => bin([button.closest('li').dataset.id]).catch(failed),
    trash: () => showTrash(true),
    'trash-close': () => showTrash(false),
    'trash-back': () => takeBack([button.closest('li').dataset.id]).catch(failed),
    'trash-all': () => takeBack(trash.map((one) => one.id)).catch(failed),
    'trash-erase': () => erase([button.closest('li').dataset.id]).catch(failed),
    'trash-empty': () => askEmpty(true),
    'trash-no': () => askEmpty(false),
    'trash-yes': () => {
      askEmpty(false);
      return erase(trash.map((one) => one.id)).catch(failed);
    },
    duplicate: () => duplicate(),
    'keep-again': () => keepMarks(),
    'save-chosen': () => {
      const selection = pages.filter((page) => chosen?.has(page.id));
      if (chosenPurpose === 'print') {
        stopChoosing();
        return printPages(selection);
      }
      return chosenFormat === 'pdf' ? savePdf(selection) : saveImages(selection, chosenFormat);
    },
    'choose-cancel': stopChoosing,
    resume: () => pending && editor.resume(pending),
    // Come dal menu dell'icona: si toglie la proposta, le parti restano
    'resume-skip': () => {
      editor.hideToast();
      return pending && chrome.storage.session.remove(`resume:${pending.tabId}`);
    },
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
// blob: il file dell'originale, largo width e alto height; unit: i suoi pixel per pixel CSS; words: il testo che vi si legge,
// che nel PDF diventa cercabile; captured: quando è stata catturata o aperta (vedi verify.js).
// ads: quante pubblicità ha nascosto «Senza pubblicità» nella cattura (il timbro lo dichiara)
// links: i link della pagina (vedi links.js)
// from: da dove viene un file aperto da una scheda (vedi siteOf)
// locked: viene da un file modificabile con la password (vedi askSaveEditable in editor.js)
// turned: c'è del testo ruotato, che la ricerca non conosce (vedi searchable)
// marks: { objects, crop, session }, i segni che ha già
async function appendPage(image, page, marks = null) {
  const id = crypto.randomUUID();
  const thumb = await thumbnail(image);
  await savePage({
    id,
    order: Date.now(), // dopo tutte le altre, anche se sono state riordinate
    created: Date.now(),
    captured: Date.now(),
    title: '',
    url: '',
    words: [],
    links: [],
    ...page,
    thumb,
  }, marks && { ...marks, thumb });
  return id;
}

// Aggiunge in fondo alla raccolta l'immagine dell'editor, l'originale con i suoi segni; da lì l'immagine aperta è quella
// della raccolta (Radu, 2/12), e ogni modifica si salva da sola (Radu, 29/12/2026). Se c'è già, si mette al sicuro e basta.
export async function addToDocument() {
  if (openInCollection()) return keepMarks();
  return work(t('docAdding'), async () => {
    const snapshot = editor.snapshot(); // lo stato che finisce nella raccolta: mentre si salva si può continuare a disegnare
    const marks = JSON.parse(snapshot);
    const id = await appendPage(topOf(editor.base(), marks), await editor.original(), editor.hasMarks() ? { ...marks, session: editor.touched() ? session : undefined } : null);
    await editor.linkPage(id);
    editor.markSaved(snapshot);
    await changed();
    list.lastElementChild?.scrollIntoView({ block: 'nearest' });
    editor.toast(t('docAdded', pages.length));
    await keepMarks(); // ciò che si è disegnato mentre si aggiungeva
  });
}

// «Duplica»: una copia in fondo alla raccolta, con i suoi segni. Quella aperta resta aperta
async function duplicate() {
  if (!(await keepMarks())) return undefined;
  return work(t('docAdding'), async () => {
    const id = editor.docPage();
    const page = await loadPage(id);
    if (!page) return editor.hideToast();
    const { objects, crop, thumb, session: worked, at, thumbAt } = await loadMarks(id) || {};
    // Una copia non è una parte della cattura lunga: quella c'è già
    await savePage({ ...page, id: crypto.randomUUID(), order: Date.now(), created: Date.now(), captured: page.captured ?? page.created, group: undefined, span: undefined },
      objects && { objects, crop, thumb, session: worked }, { oldThumb: thumbAt !== at }); // duplicata subito dopo una modifica
    await changed();
    list.lastElementChild?.scrollIntoView({ block: 'nearest' });
    return editor.toast(t('docDuplicated', pages.length));
  });
}

// --- Salvataggio automatico ---
// Ogni modifica all'immagine aperta, se è nella raccolta, si salva da sola. Si scrivono solo i segni; la miniatura viene
// dopo, quando ci si ferma. Dà false se non è riuscito (per esempio con il disco pieno): allora lo si dice, la matita
// arancione resta, e i file salvati da questa scheda hanno comunque ciò che si vede (vedi asSeen).
let keeping = null;
let notKept = false;
export function keepMarks() {
  if (!editor?.ready() || !openInCollection() || !editor.edited()) return keeping || Promise.resolve(true);
  keeping ||= writeMarks().finally(() => { keeping = null; });
  return keeping;
}

async function writeMarks() {
  const id = editor.docPage();
  try {
    while (editor.ready() && editor.docPage() === id && editor.edited()) {
      const snapshot = editor.snapshot(); // mentre si salva si può continuare a disegnare: allora si rifà il giro
      const kept = await saveMarks({ id, ...JSON.parse(snapshot), session, thumb: pageOf(id)?.thumb, after: pageOf(id)?.at });
      if (!kept) { // tolta dalla raccolta in un'altra scheda
        await refresh();
        return false;
      }
      setKept(true);
      editor.markSaved(snapshot);
      redrawPage(id, kept);
      channel.postMessage({ marks: id });
      thumbSoon();
    }
    return true;
  } catch (error) {
    console.error(error);
    setKept(false, error);
    return false;
  }
}

// --- «Copri» in tutta la raccolta (Radu, 29/12/2026; vedi coverAll in find.js) ---
// I segni nuovi vanno sulle immagini che non sono aperte, senza aprirle: si scrivono come quelli dell'editor. Un'immagine aperta in
// un'altra scheda non si tocca: quella scheda ci riscriverebbe sopra i suoi.

// change(objects, look, unit) dà i segni nuovi, o null se non c'è niente da cambiare. Vero se si è cambiata; null se è aperta altrove
function changeMarks(id, change) {
  return navigator.locks.request(lockOf(id), { ifAvailable: true }, async (free) => {
    if (!free) return null;
    const raw = await loadPage(id);
    if (!raw) return false; // tolta intanto dalla raccolta
    const page = withMarks(raw, await loadMarks(id));
    const { objects, crop } = page.marks || { objects: [], crop: { x: 0, y: 0, w: page.width, h: page.height } };
    const next = change(objects, page.marks && lookOf(page.marks), page.unit);
    if (!next) return false;
    const kept = await saveMarks({ id, objects: next, crop, session, thumb: page.thumb, after: page.at });
    if (!kept) return false;
    redrawPage(id, kept);
    channel.postMessage({ marks: id });
    return true;
  });
}

let covering = false;
// Un lavoro su tutte: intanto non si apre un'altra immagine
export const onAllPages = (message, task) => work(message, async () => {
  covering = true;
  try {
    await task();
  } finally {
    covering = false;
  }
});

// boxes(look): i riquadri da coprire in questa immagine. batch: il nome di questa volta, scritto in ogni copertura: è così che
// «Annulla tutto» le ritrova, anche dopo aver cambiato immagine o averne aggiunte altre
export function coverPage(id, boxes, batch) {
  return changeMarks(id, (objects, look, unit) => {
    const found = boxes(look);
    return found.length ? [...objects, ...found.map((box) => ({ ...editor.cover(box, unit), batch }))] : null;
  });
}

// Le immagini che hanno ancora quelle coperture, anche duplicate; e le toglie da una
export const coveredPages = (batch) => pages.filter((page) => page.marks?.objects.some((one) => one.batch === batch)).map((page) => page.id);
export const uncoverPage = (id, batch) => changeMarks(id, (objects) => (objects.some((one) => one.batch === batch) ? objects.filter((one) => one.batch !== batch) : null));

function setKept(kept, error = null) {
  if (kept && notKept) editor.toast(t('docKeptAgain'));
  if (!kept) editor.toast(t('docNotSaved', error.message), 60000, { label: t('docRetry'), run: () => { editor.hideToast(); keepMarks(); } });
  notKept = !kept;
  announceEditing();
}

let thumbTimer = null;
function thumbSoon() {
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(freshThumb, 700);
}

async function freshThumb() {
  const page = pageOf(editor.docPage());
  if (!page?.oldThumb || !editor.ready()) return;
  await marksThumb(editor.base(), page.marks).then((thumb) => keepThumb(page.id, page.at, thumb)).catch((error) => console.warn('miniatura', error));
}

// Il tratto della cattura lunga che l'immagine contiene, finché è intera (vedi follows). edited: una ripresa non la accorcia
function wholePart(page, { width, height }) {
  return page.span && page.width === width && page.height === height ? { ...page.span, edited: true } : undefined;
}

// In fondo al pannello, l'immagine aperta. Fuori dalla raccolta: «Aggiungi questa immagine». Già nella raccolta: una riga dice
// che le modifiche si salvano da sole (o che non ci si è riusciti, con «Riprova»), e accanto «Duplica».
export function syncAddButton() {
  const add = $('[data-doc="add"]');
  const inside = editor.ready() && openInCollection();
  // Mentre l'immagine dell'indirizzo si sta ancora caricando, il pulsante non si mostra: comparirebbe per un attimo
  // «Aggiungi questa immagine» anche per una che c'è già (Radu, 2/12)
  add.style.visibility = !editor.ready() && $('#message').hidden && new URLSearchParams(location.search).has('id') ? 'hidden' : '';
  add.hidden = inside;
  add.disabled = !editor.ready();
  $('#doc-kept').hidden = !inside;
  $('#doc-kept').classList.toggle('failed', notKept);
  $('#doc-kept span').textContent = t(notKept ? 'docNotKept' : 'docKept');
  $('[data-doc="keep-again"]').hidden = !notKept;
  $('[data-doc="duplicate"]').hidden = notKept;
}

// Chi sta modificando che cosa: ogni scheda dell'editor dice alle altre quale immagine della raccolta ha aperta e se ha
// modifiche che non è riuscita a salvare. Nella raccolta l'immagine aperta qui ha il bordo, e ogni immagine con modifiche
// non salvate, in questa o in un'altra scheda, ha il segno della matita.
const dirtyHere = () => notKept && openInCollection() && editor.edited();
const editing = new BroadcastChannel('editing');
const tabId = crypto.randomUUID();
const others = new Map(); // scheda -> { page, dirty }
let announced = '';
export function announceEditing() {
  if (!editor) return; // l'editor non ha ancora preparato la raccolta
  const page = pages.some((entry) => entry.id === editor.docPage()) ? editor.docPage() : null;
  const dirty = dirtyHere();
  const now = JSON.stringify({ page, dirty });
  if (now !== announced) {
    announced = now;
    editing.postMessage({ tab: tabId, page, dirty });
  }
  syncAddButton();
  markItems();
}
editing.addEventListener('message', ({ data }) => {
  if (!editor) return undefined; // un'altra scheda parla mentre questa si sta aprendo: lo chiederà lei (hello)
  if (data.hello) {
    announced = '';
    return announceEditing();
  }
  if (data.show) return data.show === editor.docPage() && editor.ready() ? showMe() : undefined;
  if (data.give) return giveUp(data.give, data.before);
  if (data.close) return closeMe(data.close, data.before);
  if (data.kept) return data.kept === answers?.ask ? answers.why.set(data.tab, data.why) : undefined;
  if (data.stays) return data.stays === asking?.id ? asking.stop.abort('stays') : undefined;
  if (data.gone || !data.page) others.delete(data.tab);
  else others.set(data.tab, data);
  return markItems();
});
window.addEventListener('pagehide', () => editing.postMessage({ tab: tabId, gone: true }));

// Il pannello mostra l'immagine aperta: quando cambia (editor appena aperto, clic, «come nuova») ci scorre da
// solo, così «Salva le modifiche nell'immagine 5» ha subito la sua immagine 5 davanti, con il bordo (Radu, 2/12)
let shownOpen = null;
function markItems() {
  const open = editor.docPage();
  const mine = dirtyHere();
  for (const item of items()) {
    const id = item.dataset.id;
    const edited = (mine && id === open) || [...others.values()].some((other) => other.dirty && other.page === id);
    item.classList.toggle('open', id === open);
    item.classList.toggle('edited', edited);
    const mark = item.querySelector('.edited-mark');
    if (mark) mark.hidden = !edited;
  }
  const item = open && items().find((entry) => entry.dataset.id === open);
  if (item && open !== shownOpen && !panel.hidden) {
    shownOpen = open;
    item.scrollIntoView({ block: 'nearest' });
  }
}

// Aggiunge come pagine, nell'ordine in cui arrivano, le immagini scelte o trascinate dal computer.
// Ogni file resta com'è: non viene ricodificato.
// from: l'indirizzo, se è un'immagine trascinata da una pagina web
async function addFiles(files, from = undefined) {
  const isPdf = (file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  // Un file modificabile entra con i suoi segni, anche se è un PDF: è un'immagine sola. La password, se ce l'ha, si chiede prima
  const ready = [];
  const pdfs = [];
  for (const file of files) {
    const enter = await editor.editableFile(file, from);
    if (enter === false) continue; // password annullata: quel file resta fuori
    if (enter) ready.push({ file, enter });
    else if (isPdf(file)) pdfs.push(file);
    else ready.push({ file });
  }
  // Di un PDF si scelgono le pagine nella pagina dei PDF, da cui si aggiungono al documento
  for (const pdf of pdfs) editor.openPdf(pdf, from);
  if (!ready.length) return undefined;
  return work(t('docAdding'), async () => {
    let added = 0;
    for (const { file, enter } of ready) {
      const { image, page, marks } = await enter?.() || {};
      if (page) {
        // Senza segni né ritaglio è già l'originale
        const { crop } = marks;
        const plain = !marks.objects.length && crop.w === page.width && crop.h === page.height;
        await appendPage(topOf(image, marks), page, plain ? null : marks);
        added++;
        continue;
      }
      const bitmap = await createImageBitmap(file).catch(() => null);
      if (!bitmap) continue; // non è un'immagine che il browser sa aprire
      // Come per le immagini aperte nell'editor, vale la densità dello schermo
      await appendPage(bitmap, { blob: file, width: bitmap.width, height: bitmap.height, unit: window.devicePixelRatio || 1, title: file.name, from });
      bitmap.close();
      added++;
    }
    if (added) await changed();
    list.lastElementChild?.scrollIntoView({ block: 'nearest' });
    const skipped = ready.length - added;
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
  addFiles([...e.dataTransfer.files], draggedFrom(e.dataTransfer));
});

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
  return what;
}

// --- Cestino (Radu, 29/12/2026) ---
// Ciò che si toglie dalla raccolta resta un giorno nel cestino, con i suoi segni, e si rimette al suo posto. Nell'avviso «Annulla»,
// che riporta sullo schermo anche l'immagine aperta com'era, ed «Elimina subito», che cancella davvero, copie comprese (vedi
// eraseTrash in store.js). Per «Annulla» la scheda tiene in memoria l'immagine aperta: solo finché c'è l'avviso.
const UNDO_MS = 15000;
let undone = null; // { ids, open, back } l'ultima cosa messa nel cestino da questa scheda
async function bin(ids, said = '') {
  if (!ids.length) return;
  const open = ids.includes(editor.docPage()) && editor.ready() ? editor.docPage() : null;
  let back = null;
  if (open) {
    // Nel cestino va anche l'ultima modifica. Se non si riesce a salvarla l'immagine resta qui, con l'avviso e «Riprova»: dal cestino
    // tornerebbe senza, per esempio scoperta
    if (!(await keepMarks())) return;
    await freshThumb();
    back = editor.setAside();
    leavePage(open); // un'altra scheda può averne bisogno: rimessa nella raccolta, si apre dove si vuole (Pepe)
  }
  try {
    await toTrash(ids);
  } catch (error) {
    if (open && await holdPage(open)) back();
    announceEditing();
    throw error;
  }
  await changed();
  const mine = { ids, open, back };
  undone = mine;
  setTimeout(() => { mine.back = null; }, UNDO_MS);
  editor.toast(said + t(ids.length === 1 ? 'trashedOne' : 'trashed', ids.length), UNDO_MS, [
    { label: t('docClearUndo'), run: () => undoBin(mine).catch(failed) },
    { label: t('trashNow'), run: () => { mine.back = null; editor.hideToast(); erase(ids).catch(failed); } },
  ]);
}
const failed = (error) => {
  console.error(error);
  editor.toast(t('errorFailed', error.message), 7000);
};

async function undoBin(mine) {
  if (undone !== mine) return;
  undone = null;
  editor.hideToast();
  const ids = await putBack(mine.ids);
  await changed();
  // Sullo schermo torna com'era, se intanto non si è aperto altro. Non se l'aveva già rimessa un'altra scheda, che può averla
  // modificata, o se è aperta lì (Pepe)
  if (mine.back && ids.includes(mine.open) && !editor.ready() && await holdPage(mine.open)) {
    if (!mine.back()) leavePage(mine.open);
    announceEditing();
  }
  editor.toast(t(ids.length === 1 ? 'trashBackOne' : 'trashBackMany', ids.length));
}

async function erase(ids) {
  const erased = await eraseTrash(ids);
  await changed();
  const kept = ids.length - erased; // un'altra scheda le aveva già rimesse
  editor.toast([erased && t(erased === 1 ? 'trashErasedOne' : 'trashErased', erased), kept && t(kept === 1 ? 'trashKeptOne' : 'trashKept', kept)].filter(Boolean).join('. '), kept ? 7000 : undefined);
}

const emptyDocument = () => {
  askClear(false);
  return bin(pages.map((page) => page.id)).catch(failed);
};

// Il cestino si guarda nello stesso pannello, al posto della raccolta
let trash = []; // vedi loadTrash
let trashOpen = false;
function showTrash(open) {
  trashOpen = open;
  askEmpty(false);
  drawDocument();
}

function askEmpty(asking) {
  $('#trash-confirm').hidden = !asking;
  $('[data-doc="trash-empty"]').hidden = asking;
}

let binned = null; // quante erano: il numero pulsa solo quando ne entra una
let trashTimer = null;
function drawTrash() {
  const count = $('#trash-count');
  count.hidden = !trash.length;
  count.textContent = trash.length;
  if (binned !== null && trash.length > binned) {
    count.classList.remove('new');
    count.getBoundingClientRect(); // l'animazione riparte anche se pulsava ancora
    count.classList.add('new');
  }
  binned = trash.length;
  panel.classList.toggle('trash', trashOpen);
  $('#doc-trash').hidden = !trashOpen;
  const items = $('#trash-pages');
  for (const image of items.querySelectorAll('img')) if (image.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
  for (const item of items.children) trashThumbs.unobserve(item);
  items.replaceChildren(...(trashOpen ? trash.map(trashItem) : []));
  $('#trash-note').textContent = t(trash.length ? 'trashNote' : 'trashNothing');
  $('#trash-actions').hidden = !trash.length;
  if (trashOpen) $('#doc-title').textContent = trash.length ? `${t('trashTitle')} · ${t(trash.length === 1 ? 'docPagesOne' : 'docPagesMany', trash.length)}` : t('trashTitle');
  // Con l'editor aperto si svuota allo scadere del giorno; se no ci pensa background.js, alla cattura dopo o riaprendo Chrome
  clearTimeout(trashTimer);
  if (trash.length) trashTimer = setTimeout(() => purgeTrash().then(changed).catch(console.error), Math.min(3600e3, Math.max(1000, Math.min(...trash.map(trashEnd)) - Date.now() + 1000))); // al più un'ora: oltre i 24 giorni (orologio tornato indietro) setTimeout scatta subito, e si girerebbe a vuoto
}

function trashItem(one) {
  const page = withMarks(one.page, one.marks);
  const item = document.createElement('li');
  item.dataset.id = one.id;
  const image = new Image();
  image.alt = '';
  showThumb(image, page);
  if (!page.thumb || page.oldThumb) trashThumbs.observe(item);
  const size = document.createElement('span');
  size.className = 'size';
  size.textContent = `${page.width} × ${page.height}`;
  const row = document.createElement('div');
  row.className = 'row';
  row.append(...[['trash-back', 'trashPutBack', 'trashPutBackTitle'], ['trash-erase', 'trashErase', 'trashEraseTitle']].map(([action, label, title]) => {
    const button = document.createElement('button');
    button.className = action === 'trash-erase' ? 'btn danger' : 'btn';
    button.dataset.doc = action;
    button.textContent = t(label);
    button.title = t(title);
    return button;
  }));
  item.append(...[image, titleLine(page), size, row].filter(Boolean));
  return item;
}

async function takeBack(ids) {
  const back = await putBack(ids);
  if (trash.length <= back.length) trashOpen = false; // non c'è altro: si torna alla raccolta
  await changed();
  editor.toast(t(back.length === 1 ? 'trashBackOne' : 'trashBackMany', back.length));
  if (!trashOpen && back.length) showInList(back[0]);
}

// Ciò che esce dalla raccolta è ciò che si vede (Radu, 29/12/2026: una copertura messa e non ancora salvata mancava nel PDF, e
// il nome sotto si leggeva). L'immagine aperta esce sempre con i segni che ha adesso sullo schermo, anche se non si è riusciti a
// salvarli. Le pagine si riprendono dall'elenco di adesso: l'avviso «Salva più leggero» può arrivare dopo altre modifiche.
function asSeen(selection) {
  return selection.map((one) => pageOf(one.id)).filter(Boolean).map((page) => {
    if (page.id !== editor.docPage() || !editor.ready() || (!editor.edited() && !page.marks)) return page;
    return withMarks(page.raw, JSON.parse(editor.snapshot()));
  });
}

// Le modifiche che un'altra scheda non è riuscita a salvare qui non ci sono: lo si dice prima, e non esce niente finché non si sceglie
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
  const words = (list) => (layout ? [...list, ...stampWords(layout, page.height)] : list);
  let read = null; // il testo di una pagina leggera arriva con la sua immagine
  return {
    pixelsPerPoint: page.unit / POINTS_PER_CSS_PIXEL,
    words: isLight(page) ? async () => words(wordsOf({ ...page, words: read || [] })) : words(wordsOf(page)),
    links: linksOn() ? linksOf(page) : [],
    canvas: async () => {
      const canvas = await drawPage(page, (list) => { read = list; });
      return layout ? drawStamp(canvas, layout, page.unit) : canvas;
    },
  };
}

// L'immagine di una pagina con i suoi segni, su una tela
async function drawPage(page, onWords) {
  const { bitmap, words } = await drawOriginal(page);
  onWords(words);
  try {
    // I segni si copiano: ciò che il disegno ne calcola (vedi patchCache in shapes.js) non resta in memoria con la raccolta
    const { objects, crop } = page.marks ? structuredClone(page.marks) : { objects: [], crop: { x: 0, y: 0, w: bitmap.width, h: bitmap.height } };
    return compose({ base: bitmap, objects, crop });
  } finally {
    bitmap.close();
  }
}

// Due parti una dopo l'altra della stessa cattura, senza niente in mezzo (Radu, 27/12/2026): sui fogli la seconda continua
// dove finisce la prima, invece di cominciare un foglio nuovo. Se in mezzo ne è stata tolta una, o una è stata
// ritagliata, no.
const follows = (before, page) => Boolean(before?.span && page.span && before.group === page.group
  && before.span.to === page.span.from && before.width === page.width && before.unit === page.unit);
const sourcesOf = (selection, stamped = false) => selection.map((page, index) => ({
  ...sourceOf(page, stamped), follows: follows(selection[index - 1], page),
}));

// Una cattura fermata nella prima tappa sta solo nell'editor; continuandola, è la prima parte (vedi resumeCapture in
// editor.js). span: il tratto della pagina che contiene, solo se l'immagine è rimasta intera e senza segni
export async function markAsPart(id, group, span) {
  const page = (await loadPages()).find((one) => one.id === id);
  if (!page || page.group || !group || (await loadPages()).some((one) => one.group === group)) return;
  await savePage({ ...page, group, span });
  await changed();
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
  const sources = ahead(sourcesOf(selection));
  return saveImageItems(selection.map((page, index) => ({
    canvas: () => sources[index].canvas(),
    follows: sources[index].follows,
    words: sources[index].words,
    unit: page.unit,
    meta: { url: page.url, title: page.title, captured: page.captured ?? page.created, ads: page.ads },
  })), format, sheetLayout());
}

// L'immagine dell'editor divisa nei fogli scelti, un file ciascuno (vedi la tendina di Salva con «Misura»).
// saved(): quando i file sono salvati, per dire all'editor che l'immagine è al sicuro.
export function saveImageSheets(canvas, unit, meta, format, saved, sheet = 'a4', words = []) {
  return saveImageItems([{ canvas: async () => canvas, unit, meta, words }], format, sheet, saved);
}

// I fogli su cui vanno le immagini, uno alla volta: { piece, scale, item }; senza foglio (sheet false) l'immagine intera. Una
// parte che continua quella prima (follows) comincia sul foglio in cui quella finisce.
async function* sheetPieces(items, sheet, onItem = () => {}) {
  let pending = null; // l'ultimo foglio di una parte, se quella dopo lo può continuare
  let used = 0;
  for (const [index, item] of items.entries()) {
    onItem(index);
    const canvas = typeof item.canvas === 'function' ? await item.canvas() : item.canvas;
    if (!sheet) {
      yield { piece: canvas, item };
      continue;
    }
    const { scale, slices, used: after } = paginate(canvas, item.pixelsPerPoint ?? item.unit / POINTS_PER_CSS_PIXEL, sheet, pending ? used : 0,
      (typeof item.words === 'function' ? await item.words() : item.words) || []);
    used = after;
    if (pending && !slices[0].joined) yield { ...pending };
    for (const [n, { top, rows, joined }] of slices.entries()) {
      const above = joined ? pending.piece.height : 0;
      const piece = document.createElement('canvas');
      piece.width = canvas.width;
      piece.height = above + rows;
      const g = piece.getContext('2d');
      if (joined) g.drawImage(pending.piece, 0, 0);
      g.drawImage(canvas, 0, top, canvas.width, rows, 0, above, canvas.width, rows);
      pending = null;
      if (n === slices.length - 1 && items[index + 1]?.follows) pending = { piece, scale, item };
      else yield { piece, scale, item };
    }
  }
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
    const progress = (index) => editor.toast(t('docSavingImages', index + 1, items.length), 60000, stop);
    for await (const { piece, item } of sheetPieces(items, sheet, progress)) {
      if (stopped) break;
      const { meta } = item;
      let image = piece;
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
          label: t('linkListImage', String(numberOf(page))), links: linksOf(page),
        })), linksOn()) : [];
        return imagesToPdf([...ahead(sourcesOf(selection, stamped)), ...list], sheetLayout(),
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

// Dalla tendina di Stampa: tutta la raccolta, le parti di una cattura, le immagini scelte (senza timbro)
function printPages(selection) {
  if (!selection.length) return undefined;
  return letOut(selection, (seen) => printImages(ahead(sourcesOf(seen))));
}
export const printDocument = () => printPages(pages);
export const printCaptureParts = (id) => printPages(partsOf(id) || []);

// Stampa le immagini sui fogli scelti nella tendina di Salva (A4 se la misura è «Originale»: si stampa su fogli),
// impaginate come nel PDF: [{ canvas, pixelsPerPoint, follows }]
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
    for await (const { piece, scale } of sheetPieces(images, sheet)) {
      const picture = new Image();
      picture.src = URL.createObjectURL(await new Promise((resolve) => piece.toBlob(resolve)));
      picture.style.width = `${piece.width * scale}pt`;
      picture.style.height = `${piece.height * scale}pt`;
      const page = document.createElement('div');
      page.className = 'sheet';
      page.append(picture);
      $('#print-area').append(page);
      await picture.decode();
    }
    editor.hideToast();
    window.print();
  });
}
