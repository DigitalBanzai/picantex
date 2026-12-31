// Editor: mostra la schermata catturata e gestisce strumenti, ritaglio e salvataggio.
import './vanish-page.js';
import {
  SHEET_NAMES, addToDocument, announceEditing, choosePages, closeOthers, coverPage, coveredPages, drawDocument,
  freshPage, holdPage, isBinned, keepMarks, keepOnlyNew, markAsPart, onAllPages, openInCollection, pageCount,
  pageLayout, pageOf, partsOf, printCaptureParts, printDocument, printImages, reopen, saveCaptureParts,
  saveDocumentImages, saveDocumentPdf, saveImageSheets, searchable, setPageLayout, setupDocument, sheetLayout,
  showInList, takeOver, toggleDocument, uncoverPage,
} from './document.js';
import { floatingMenu } from './drag.js';
import { closeFind, collectionChangedFind, dodgeFind, drawFound, escapeFind, findArea, findIsOpen, keepFind, openFind, placeFound, refreshFind, renamedFind, resumeFind, setupFind } from './find.js';
import { buildFileName, compose, download, encode, fileSize, pdfWeight, setPdfWeight, weighedPdf, weightNotice } from './export.js';
import { draggedFrom } from './files.js';
import { embedInPng, findEditable, openEditable, packEditable } from './editable.js';
import { linkListImages, linkListOn, linksOn } from './links.js';
import { buildBase } from './frames.js';
import { loadLanguage, localizePage, saveLanguage, t } from './i18n.js';
import {
  LINE_HEIGHT, STEP_STYLES, boundsOf, bubblePad, contrastColor, drawScene, fitBubble, fontOf, nextStepSeq,
  handlesOf, hitTest, inRect, isSegment, layoutText, moveBy, resizeWithHandle, reworksBase,
} from './shapes.js';
import { POINTS_PER_CSS_PIXEL } from './pdf.js';
import { fetchFromTab, isLocalFile, openFileUrl } from './tab-file.js';
import { deleteCapture, loadCapture, purgeOldCaptures, saveCapture } from './store.js';
import { boxesNear, centerOf, hiddenWords, lookOf, visibleLinks, visibleWords, wordUnderNote } from './visible.js';
import { addStamp, embedStamp, pdfInfo, renderFingerprint, sha256, verifyEnabled, watchVerify } from './verify.js';
import { openHelp, setupHints } from './hint.js';
import { countSave, setupRating } from './rating.js';
const $ = (selector) => document.querySelector(selector);
const canvas = $('#canvas');
const shown = canvas.getContext('2d');
// Le immagini grandi si disegnano a fasce su questa tela, e ogni fascia si copia in quella che si vede (vedi render)
const band = new OffscreenCanvas(1, 1);
const banded = band.getContext('2d');
const BAND = 1024;
const LARGE = 8e6; // in pixel: 1920 × 4166
let ctx = shown; // la tela su cui si sta disegnando
const stage = $('#stage');
const textEditor = $('#text-editor');
const cropActions = $('#crop-actions');
const menu = $('#context-menu');
const colorInput = $('#color');
const hexInput = $('#hex');
const widthSelect = $('#stroke-width');
const sizeSelect = $('#font-size');
const formatSelect = $('#format');
const languageSelect = $('#language');
const zoomSelect = $('#zoom');
const stepSelect = $('#step-style');
const stepLabelInput = $('#step-label');

// Misure dell'interfaccia, in pixel CSS
const HANDLE_SIZE = 9;
const HIT_TOLERANCE = 6;
const MIN_DRAG = 4; // sotto questa distanza un trascinamento vale come click
const BUBBLE_WIDTH = 180;
const TEXT_TYPES = ['text', 'bubble'];
const FORMATS = ['png', 'jpeg', 'pdf'];
const ZOOM_LEVELS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3];
const STAGE_PADDING = 24; // margine attorno all'immagine, come in editor.css

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

const state = {
  base: null,        // schermata originale (canvas, mai modificata)
  crop: null,        // porzione di schermata mostrata, in pixel immagine
  objects: [],       // annotazioni, in ordine di sovrapposizione
  selected: null,
  group: [],         // due o più segni scelti insieme (vedi selectMany); allora selected è null
  marquee: null,     // rettangolo che si sta trascinando per scegliere più segni
  editing: null,     // oggetto di cui si sta scrivendo il testo
  pendingCrop: null, // ritaglio tracciato ma non ancora applicato
  text: [],          // parole della pagina catturata, con la loro posizione nell'immagine
  links: [],         // i link della pagina catturata, con le loro aree nell'immagine (vedi links.js)
  picking: null,     // area di cui si sta scegliendo il testo da copiare
  drag: null,
  tool: 'select',
  toolBeforePicker: 'select', // strumento a cui tornare dopo il contagocce
  unit: 1,           // pixel immagine per pixel CSS della pagina catturata
  ratio: 1,          // pixel immagine per pixel CSS nell'editor, zoom compreso
  pixelRatio: 1,     // lo stesso valore a zoom 100%
  zoom: 1,           // un fattore, oppure 'width' / 'page' per adattare l'immagine alla finestra
  meta: {},
  style: {
    color: '#e53935', highlight: '#ffff00', cover: '#111111',
    width: 4, size: 20, bold: false, italic: false,
    // Bollini: stile del contenuto, testo o simbolo (per gli stili che non contano), sottobollino
    stepStyle: 'number', stepLabel: '', stepSub: false,
  },
};

// --- Caricamento ---

async function init() {
  languageSelect.value = await loadLanguage();
  localizePage();
  showVerify(await verifyEnabled());
  setupFind({
    ready: () => Boolean(state.base),
    words: () => state.text,
    look: lookOfWords,
    marks: marksAround,
    collection: searchable,
    docPage: () => state.meta.docPage,
    openPage: (id) => reopen(id),
    view: () => state,
    reveal: revealBox,
    mark: markFound,
    unmark: (batch) => {
      if (!state.objects.some((o) => o.batch === batch)) return false;
      select(null);
      state.objects = state.objects.filter((o) => o.batch !== batch);
      commit();
      requestRender();
      return true;
    },
    settle: () => keepMarks(),
    inCollection: () => openInCollection(),
    openId,
    turned: () => Boolean(state.meta.turned),
    named: () => [state.meta.title, state.meta.url, ...linksToExport().map((link) => link.href)].filter(Boolean),
    onAll: onAllPages, coverPage, uncoverPage, coveredPages, hideToast,
    menuOpened: retireFlyout,
    free: () => !chosen().length && !state.drag && !state.editing && !state.pendingCrop,
    deselect: () => chosen().length && select(null),
    render: () => requestRender(),
    toast,
  });
  await setupDocument({
    ready: () => Boolean(state.base),
    // Una cattura che si sta ancora aprendo: se la scheda si chiudesse adesso, andrebbe persa
    loading: () => !state.base && new URLSearchParams(location.search).has('id') && $('#message').hidden,
    base: () => state.base,
    cover: (box, unit) => foundMark('cover', box, unit),
    hasMarks: () => hasMarks(),
    touched: () => snapshotNow() !== reopened,
    original: () => originalImage(),
    openPdf: (file, from) => openPdf(file, file.name, { newTab: true, from }),
    editableFile: (file, from) => editablePage(file, from),
    docPage: () => state.meta.docPage,
    openPage: (page) => openDocumentPage(page),
    stamp: () => verify && stampOn,
    fingerprint: (details) => showSavedFingerprint(details),
    snapshot: () => snapshotNow(),
    markSaved: (snapshot) => markInCollection(snapshot),
    toast,
    hideToast,
    // Un avviso diverso da quello con questa azione è sullo schermo (vedi «Annulla» dopo aver svuotato la raccolta)
    toastOther: (action) => !$('#toast').hidden && toastAction !== action,
    edited: () => Boolean(state.base) && snapshotNow() !== collectionSnapshot,
    setAside: () => setAside(),
    busy: () => busy || Boolean(document.querySelector('dialog[open]')),
    settle: () => { commitText(); return keepMarks(); },
    letGo: (id) => { setAside(); openElsewhere(id); },
    goneFromList: () => { setAside(); $('#open-panel').hidden = true; fail(t('docGone')); },
    backInList: () => { $('#message').hidden = true; showOpenPanel(); },
    linkPage: (id) => linkPage(id),
    collectionChanged: () => collectionChangedFind(),
    stoppedGroup: () => (state.base && stoppedHere?.group) || null,
    resume: (one) => resumeCapture(one),
    height: () => state.base.height,
    reload: (page, news) => replaceWithPage(page, news),
    longNotice: (news) => longNotice(news),
    // Aprendo o chiudendo il pannello cambia lo spazio per l'immagine: va riadattata se è "a misura"
    relayout: () => state.base && typeof state.zoom !== 'number' && resizeCanvas(),
  });

  const params = new URLSearchParams(location.search);
  setupRating(); // la stellina dell'invito a valutare Picantex, se è il momento (vedi rating.js)
  // L'errore può essere una nostra chiave oppure un messaggio di Chrome, che resta com'è
  if (params.has('error')) return fail(t('errorCapture', t(params.get('error'))));
  // Un'immagine aperta direttamente in una scheda di Chrome: la si riprende da lì, a piena risoluzione
  if (params.has('src')) {
    showOpenPanel();
    return openFromTab(params.get('src'), params.get('name') || '', params.get('tab'));
  }
  // Un file modificabile arrivato dalla pagina dei PDF (vedi openFile in pdf-open.js): si apre qui, con la password se ce l'ha
  if (params.has('file')) {
    const kept = await loadCapture(params.get('file'));
    if (!kept?.blob) return fail(t('errorNotFound'));
    showOpenPanel();
    return openImage(kept.blob, kept.title, kept.from, kept.id);
  }
  // Dal riepilogo della cattura di più schede, dopo «Metti tutto nel documento»: il documento aperto, con l'avviso
  if (params.has('batch')) {
    showOpenPanel();
    toggleDocument(true, false);
    return batchArrived(params.get('batch'), Number(params.get('added')) || 0);
  }
  // Senza una cattura da mostrare, l'editor si apre vuoto e aspetta un'immagine
  if (!params.has('id')) return showOpenPanel();
  const capture = await loadCapture(params.get('id'));
  if (!capture) return fail(t('errorNotFound'));
  // Un'immagine della raccolta: vale ciò che c'è nella raccolta adesso, non quando questa scheda l'ha aperta. E si modifica
  // in una scheda sola (vedi holdPage in document.js)
  const page = capture.docPage && pageOf(capture.docPage);
  if (!page && capture.docPage && isBinned(capture.docPage)) return fail(t('docGone'));
  if (page) {
    if (!(await holdPage(page.id))) return openElsewhere(page.id);
    takeFromCollection(capture, await freshPage(page.id) || page); // o tolta proprio adesso da un'altra scheda
  }

  state.base = await buildBase(capture);
  guardImage(capture);
  state.text = placeWords(capture);
  state.links = placeLinks(capture);
  // Lo strumento del testo serve solo se nell'immagine è finita almeno una parola
  const frame = { x: 0, y: 0, w: state.base.width, h: state.base.height };
  const textTool = $('[data-tool="pagetext"]');
  if (state.text.some((word) => inRect(centerOf(word), frame))) {
    textTool.disabled = false;
    textTool.dataset.i18nTitle = 'toolPageText';
    textTool.title = t('toolPageText');
  }
  state.pixelRatio = window.devicePixelRatio || 1;
  state.unit = capture.dpr || state.pixelRatio;
  // captured: quando l'immagine è stata catturata o aperta; resta quella anche se passa dal documento
  // ads: quante pubblicità ha nascosto «Senza pubblicità»; il timbro lo dichiara (vedi verify.js)
  state.meta = { url: capture.url, title: capture.title, docPage: capture.docPage, captured: capture.captured ?? capture.created, ads: capture.ads, from: capture.from, locked: capture.locked, turned: capture.turned };
  state.crop = { x: 0, y: 0, w: state.base.width, h: state.base.height };
  // Un file modificabile riaperto (vedi openEditableFile): i suoi segni e il suo ritaglio
  if (capture.editable) restoreEditable(capture.editable);
  // Un'immagine molto più larga della finestra parte già adattata; le altre a grandezza reale
  state.zoom = fitFactor('width') < 0.8 ? 'width' : 1;
  zoomSelect.value = String(state.zoom);
  updateTitle();

  resizeCanvas();
  // La cattura appena aperta non ha ancora nulla da perdere: lo si sa già prima di commit(), se no guardarla e basta scriverebbe
  // dei segni vuoti nella raccolta, e «Continua da qui» non accorcerebbe più quella parte (vedi seamBefore in background.js)
  markInCollection(JSON.stringify({ objects: state.objects, crop: state.crop }));
  commit();
  reopened = capture.editable && !capture.docPage ? history.stack[history.index] : null;
  setTool('select');
  drawDocument(); // ora c'è un'immagine da poter aggiungere
  resumeFind(); // si stava cercando nella raccolta
  if (closeRest) closeOthers();
  // Cattura fermata a metà: si può continuare da dove si è fermata. La raccolta si apre con la sua striscia
  stoppedHere = capture.resume || null;
  const resume = capture.resume && { label: t('resumeCapture'), run: () => resumeCapture(capture.resume) };
  // «Senza pubblicità»: quante ne sono state nascoste, e come riaverle se manca qualcosa (in coda agli altri avvisi).
  // Solo per una cattura appena fatta: un'immagine riaperta dalla raccolta ha il numero per il timbro, non l'avviso
  const ads = capture.mode !== 'image' ? adsNotice(capture.ads) : '';
  const left = leftNotice(capture.left);
  if (capture.long) {
    longNotice(capture);
  } else if (capture.pdfPages) {
    // Più pagine di un PDF aperte nell'editor (vedi pdf-open.js): sono nel documento, qui c'è la prima
    toggleDocument(true, false);
    const { count, before = 0, ids = [] } = capture.pdfPages;
    const had = before ? ` ${before === 1 ? t('docHadPagesOne') : t('docHadPages', String(before))}` : '';
    toast(t('pdfPagesInDocument', count) + had, 30000, before && ids.length ? { label: t('keepOnlyNew'), run: () => askKeepOnly(before, ids) } : null);
  } else if (resume) {
    toggleDocument(true, false);
    toast(t(capture.note) + left + ads, 120000, resume);
  } else if (capture.editable && !capture.docPage) toast(t('editableOpened'), 8000);
  else if (capture.note) toast(t(capture.note) + left + ads, left || ads ? 15000 : 8000);
  else if (ads) toast(ads.trim(), 12000);
  // Foto di un PDF aperto in Chrome: con Picantex se ne avrebbero tutte le pagine e il testo
  if (capture.pdf && capture.url) {
    toast(t('pdfCaptured'), 20000, {
      label: t('pdfOpenIt'),
      run: async () => {
        hideToast();
        const tab = await chrome.tabs.getCurrent();
        chrome.tabs.create({ url: openFileUrl('pdf', capture.url, capture.title, capture.tabId), index: tab.index + 1, openerTabId: tab.id });
      },
    });
  }
}

// La cattura fermata con cui si è aperta questa scheda, se si può continuare
let stoppedHere = null;

const adsNotice = (count) => (count > 0 ? ` ${count === 1 ? t('adsHiddenOne') : t('adsHidden', String(count))}` : '');

// L'avviso di una cattura a tappe, o di una sua ripresa: anche in una scheda già aperta (vedi refresh in document.js)
// Le parti di un tentativo interrotto che sono rimaste nella raccolta (vedi dropOld in background.js)
const leftNotice = (left) => (left ? ` ${t('notePartsLeft')}` : '');

function longNotice({ long, resume, note, left, ads }) {
  // Cattura a tappe: le parti sono già nel documento, si può salvare subito il PDF oppure rivederle prima
  toggleDocument(true, false);
  const { parts: count, resumed, before = 0, ids = [] } = long;
  const parts = resumed && count === 1 ? t('resumedPartsOne') : t(resumed ? 'resumedParts' : 'longCaptureParts', count);
  // Il documento aveva già delle pagine: le nuove sono in fondo, e si può tenere solo quelle
  const had = before ? ` ${before === 1 ? t('docHadPagesOne') : t('docHadPages', String(before))}` : '';
  const text = `${parts} ${t('longCaptureSizes')}` + (note ? ` ${t(note)}` : '') + leftNotice(left) + had + adsNotice(ads);
  // La raccolta aveva già delle immagini: «Tieni solo queste» va per primo, è la scelta che più spesso serve
  // (Radu, 2/12: le parti di prima si sommavano alle nuove senza che lui se ne accorgesse)
  toast(text, 120000, [
    resume && { label: t('resumeCapture'), run: () => resumeCapture(resume) },
    before && ids.length && { label: t('keepOnlyNew'), run: () => askKeepOnly(before, ids) },
    { label: t('longSaveNow'), run: () => { hideToast(); saveDocumentPdf(); } },
    // Rivedendo le parti l'avviso si chiude: se il documento aveva già pagine, lo si ricorda con la proposta
    { label: t('longReview'), run: () => (before && ids.length ? offerKeepOnly(before, ids) : hideToast()) },
  ]);
  if (resumed) showInList(ids[0]); // la prima delle parti nuove
}

// Svuotando la raccolta, l'immagine aperta che ne faceva parte se ne va con lei: l'editor resta vuoto, ma per
// «Annulla» si tiene tutto in memoria. Dà la funzione che la rimette com'era (se nel frattempo non si è aperto altro).
function setAside() {
  if (!state.base) return null;
  commitText();
  const kept = {
    state: { ...state, selected: null, group: [], marquee: null, drag: null, picking: null, pendingCrop: null },
    stack: history.stack, index: history.index, saved: savedSnapshot, inCollection: collectionSnapshot, somewhere: keptSomewhere,
    address: location.href, title: document.title,
  };
  Object.assign(state, { base: null, objects: [], selected: null, group: [], text: [], links: [], meta: {}, crop: null });
  history.stack = [];
  history.index = -1;
  window.history.replaceState(null, '', `editor.html${location.hash}`);
  document.title = t('editorTitle');
  $('#size-image').textContent = '';
  $('#size-zoom').textContent = '';
  closeFind();
  showOpenPanel();
  drawDocument();
  return () => {
    if (state.base) return false;
    Object.assign(state, kept.state);
    history.stack = kept.stack;
    history.index = kept.index;
    savedSnapshot = kept.saved;
    collectionSnapshot = kept.inCollection;
    keptSomewhere = kept.somewhere;
    window.history.replaceState(null, '', kept.address);
    document.title = kept.title;
    $('#open-panel').hidden = true;
    $('#canvas-wrap').hidden = false;
    resizeCanvas();
    syncControls();
    updateButtons();
    drawDocument();
    return true;
  };
}

// L'originale, il testo e i segni come sono nella raccolta. Di una pagina leggera di un PDF la raccolta non ha l'immagine:
// resta quella con cui la scheda si è aperta.
function takeFromCollection(capture, page) {
  if (page.blob) {
    Object.assign(capture, {
      frames: [{ blob: page.blob, y: 0 }], dpr: page.unit, size: undefined, rect: undefined, fill: undefined,
      text: { scale: 1, words: page.words || [], links: page.links || [] },
    });
  }
  capture.editable = page.marks;
  capture.locked = page.locked;
  capture.turned = page.turned;
}

// «Riportala qui e chiudi le altre schede di Picantex» (Radu, 29/12/2026): la scheda si ricarica con l'immagine, e solo allora
// chiede alle altre di chiudersi (vedi closeOthers in document.js). Una volta sola: ricaricandola a mano non si ripete.
const CLOSE_OTHERS = 'closeOthers';
const closeRest = sessionStorage.getItem(CLOSE_OTHERS);
sessionStorage.removeItem(CLOSE_OTHERS);
let closing = null; // l'immagine che si sta riportando qui chiudendo le altre schede

// La stessa immagine è stata aperta in un'altra scheda: qui non si modifica, e lo si dice. Non torna da sola, nemmeno quando di
// là si passa ad altro: scorrendo la raccolta, le schede dietro si ricaricherebbero di continuo.
function openElsewhere(id) {
  $('#open-panel').hidden = true;
  fail(t('docOpenElsewhere'));
  const back = (label, close) => {
    const go = document.createElement('button');
    go.className = close ? 'btn' : 'btn accent';
    go.textContent = t(label);
    go.addEventListener('click', () => {
      closing = close ? id : null;
      if (pageOf(id)) return reopen(id);
      $('#message').hidden = true; // intanto è stata tolta dalla raccolta
      return showOpenPanel();
    });
    return go;
  };
  const choices = document.createElement('div');
  choices.className = 'choices';
  choices.append(back('docBringBack', false), back('docBringBackClose', true));
  $('#message').append(choices);
  syncControls();
  updateButtons();
}

function updateTitle() {
  if (state.meta.title) document.title = `${state.meta.title} – ${t('editorTitle')}`;
}

function fail(text) {
  $('#canvas-wrap').hidden = true;
  $('#message').textContent = text;
  $('#message').hidden = false;
}

// --- Immagini aperte dall'utente ---

function showOpenPanel() {
  $('#canvas-wrap').hidden = true;
  $('#open-panel').hidden = false;
  syncControls();
  updateButtons();
}

// Apre un'immagine scelta, trascinata o incollata. Segue lo stesso percorso di una cattura:
// viene salvata nell'archivio locale e mostrata dall'editor. Se c'è già un lavoro in corso
// si apre in un'altra scheda, così non va perso nulla.
// id: quello della cattura da riscrivere, se il file è già nell'archivio (vedi init)
async function openImage(blob, name = '', from = undefined, id = crypto.randomUUID()) {
  // Un PNG o un PDF salvato con «Salva modificabile»: si riapre con i segni da cambiare
  const editable = await findEditable(blob).catch(() => null);
  if (editable) return openEditableFile(blob, name, editable, from, id);
  return openPlain(blob, name, from, id);
}

// Un'immagine o un PDF come sempre
// from: l'indirizzo, se viene da una scheda di Chrome; 'clipboard:' se è stata incollata
async function openPlain(blob, name = '', from = undefined, id = crypto.randomUUID()) {
  if (isPdf(blob, name)) return openPdf(blob, name, { from, id });
  try {
    (await createImageBitmap(blob)).close();
  } catch {
    return toast(t('errorImage'), 6000);
  }
  await purgeOldCaptures();
  await saveCapture({ id, created: Date.now(), mode: 'image', title: name, url: '', from, frames: [{ blob, y: 0 }] });
  const url = `editor.html?id=${id}`;
  // Nella stessa scheda resta l'eventuale "#document", così il pannello del documento non si chiude
  if (!state.base) return location.replace(url + location.hash);
  const tab = await chrome.tabs.getCurrent();
  chrome.tabs.create({ url, index: tab.index + 1, openerTabId: tab.id });
}

// L'immagine di una scheda (vedi tab-file.js): se non si riesce a riprenderla, lo si dice e resta
// l'invito ad aprirla dal computer
async function openFromTab(src, name, tabId) {
  toast(t('imageDownloading'), 60000);
  const isImage = async (file) => {
    try {
      (await createImageBitmap(file)).close();
      return true;
    } catch {
      return false;
    }
  };
  const blob = await fetchFromTab(src, tabId, isImage);
  if (blob) return openImage(blob, name, src);
  toast(t(isLocalFile(src) ? 'imageLocalHint' : 'imageDownloadFailed', name), 12000);
}

// Riapre nell'editor una pagina della raccolta, con il suo testo: finite le modifiche, il pannello la aggiorna al
// suo posto (vedi document.js). Sempre in questa scheda, al posto dell'immagine che c'era: si lavora pagina per
// pagina senza aprire una scheda per ognuna. Se l'immagine aperta ha modifiche non ancora al sicuro, prima si chiede.
// Anche un'immagine appena catturata che non è né nella raccolta né salvata in un file: sostituirla senza chiedere
// la farebbe sparire (chiudendo la scheda invece si sa che cosa si lascia)
let keptSomewhere = false;
const unsaved = () => Boolean(state.base) && (pendingEdits()
  || (!state.meta.docPage && !keptSomewhere));

async function openDocumentPage(page) {
  commitText();
  if (state.base && page.id === state.meta.docPage && openInCollection()) return undefined; // è già questa
  // Nella raccolta le modifiche si salvano da sole: si aspetta solo che l'ultima sia scritta
  await keepMarks();
  if (unsaved()) return askBeforeOpening(page);
  return replaceWithPage(page);
}

// page: { blob, words, … } dell'originale, e i suoi segni in marks (vedi withMarks in document.js)
// news: l'avviso di una ripresa finita intanto (vedi refresh in document.js)
async function replaceWithPage(page, news = null) {
  if (!(await takeOver(page.id))) { // è rimasta nella scheda dove era aperta
    closing = null;
    return;
  }
  await keepMarks(); // mentre si aspettava si poteva ancora disegnare
  const id = crypto.randomUUID();
  await purgeOldCaptures();
  await saveCapture({
    id, created: Date.now(), captured: page.captured ?? page.created, ads: page.ads, mode: 'image', title: page.title || '', url: page.url || '', from: page.from, locked: page.locked, turned: page.turned, dpr: page.unit,
    frames: [{ blob: page.blob, y: 0 }], text: { scale: 1, words: page.words || [], links: page.links || [] }, docPage: page.id,
    editable: page.marks || undefined,
    ...(news && { ...news, ads: page.ads }),
  });
  markInCollection(); // la scelta è già stata fatta: uscendo, Chrome non deve chiedere di nuovo
  leaving = true;
  await keepFind();
  if (closing === page.id) sessionStorage.setItem(CLOSE_OTHERS, '1');
  location.replace(`editor.html?id=${id}#document`);
}

// L'immagine aperta non è nella raccolta, o le sue ultime modifiche non si sono potute salvare: aggiungerla (o riprovare) e
// aprire l'altra, che è la scelta normale; aprire senza; o restare
function askBeforeOpening(page) {
  const keepAndOpen = async () => {
    hideToast();
    await addToDocument();
    if (!unsaved()) replaceWithPage(page); // se non è andata, l'avviso dell'errore resta e la pagina pure
  };
  const inside = openInCollection();
  toast(t(inside || pendingEdits() ? 'docUnsavedBeforeOpen' : 'docNotKeptBeforeOpen'), 60000, [
    { label: t(inside ? 'docRetry' : 'docAddAndOpen'), run: keepAndOpen },
    { label: t('docOpenDiscard'), run: () => { hideToast(); replaceWithPage(page); } },
    { label: t('docOpenCancel'), run: hideToast },
  ]);
}

const isPdf = (file, name = file.name || '') => file.type === 'application/pdf' || /\.pdf$/i.test(name);

// Un PDF si apre nella pagina dei PDF, dove se ne scelgono le pagine. Passa dall'archivio locale come
// una cattura; newTab: in un'altra scheda anche se l'editor è vuoto. plain: se è un file modificabile, qui si è già chiesto e
// si vogliono le pagine come sono.
async function openPdf(blob, name = '', { newTab = false, from, id = crypto.randomUUID() } = {}) {
  await purgeOldCaptures();
  await saveCapture({ id, created: Date.now(), mode: 'pdf', title: name, url: '', from, blob, plain: true });
  const url = `pdf-open.html?id=${id}`;
  if (!state.base && !newTab) return location.replace(url);
  const tab = await chrome.tabs.getCurrent();
  chrome.tabs.create({ url, index: tab.index + 1, openerTabId: tab.id });
}

const fileInput = $('#file-input');
fileInput.addEventListener('change', () => {
  const [file] = fileInput.files;
  if (file) openImage(file, file.name);
  fileInput.value = '';
});

const carriesFiles = (e) => e.dataTransfer?.types.includes('Files');
window.addEventListener('dragover', (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  stage.classList.add('drop');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) stage.classList.remove('drop');
});
window.addEventListener('drop', (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  stage.classList.remove('drop');
  const [file] = e.dataTransfer.files;
  if (file) openImage(file, file.name, draggedFrom(e.dataTransfer));
});

window.addEventListener('paste', (e) => {
  // Mentre si scrive un testo, o in un campo, incollare resta un'operazione sul testo
  if (state.editing || e.target.closest?.('input, textarea')) return;
  // Negli appunti può esserci un oggetto copiato dall'editor, oppure un'immagine da aprire
  if (state.base && pasteClip(e.clipboardData?.getData(CLIP_TYPE))) return e.preventDefault();
  const item = [...(e.clipboardData?.items || [])].find((entry) => entry.type.startsWith('image/'));
  if (!item) return;
  e.preventDefault();
  openImage(item.getAsFile(), '', 'clipboard:');
});

// --- Cronologia (annulla / ripeti) ---

const history = { stack: [], index: -1 };

// Com'è adesso l'immagine, con il testo che si sta scrivendo (un testo nuovo ancora vuoto non conta)
function snapshotNow() {
  if (!state.editing) return history.stack[history.index];
  const objects = state.objects.filter((o) => o !== state.editing || o.type !== 'text' || o.text.trim());
  return JSON.stringify({ objects, crop: state.crop });
}

function commit() {
  const snapshot = JSON.stringify({ objects: state.objects, crop: state.crop });
  if (snapshot === history.stack[history.index]) return;
  history.stack.length = history.index + 1;
  history.stack.push(snapshot);
  history.index++;
  updateButtons();
  refreshFind();
}

// L'ultimo stato messo al sicuro (salvato, o messo nel documento): se quello attuale è diverso, chiudendo
// la scheda Chrome chiede conferma. Le annotazioni non si salvano da sole, e senza conferma si perderebbero.
// snapshot: lo stato preso quando si è composta l'immagine, perché durante il salvataggio si può
// continuare a disegnare, e quei segni non sono al sicuro.
let savedSnapshot = null;
// Per un'immagine della raccolta conta ciò che c'è nella raccolta: salvarla da sola in un file («Solo questa immagine») non ce la
// mette, e la matita, il pulsante e i file di tutta la raccolta devono saperlo (trovato da Pepe, 29/12/2026)
let collectionSnapshot = null;
const markInCollection = (snapshot = history.stack[history.index]) => { collectionSnapshot = snapshot; markSaved(snapshot); };
const pendingEdits = () => (openInCollection() ? snapshotNow() !== collectionSnapshot : state.editing || history.stack[history.index] !== savedSnapshot);
let reopened = null; // i segni con cui si è riaperto un file modificabile: finché sono quelli, non ci si è lavorato oggi
let leaving = false; // la scheda sta per aprire un'altra immagine: tutto è già stato deciso
const markSaved = (snapshot = history.stack[history.index]) => {
  savedSnapshot = snapshot;
  announceEditing();
};
window.addEventListener('beforeunload', (e) => {
  if (!state.base || leaving || !pendingEdits()) return;
  keepMarks(); // un testo a metà: intanto si salva
  e.preventDefault();
});

function travel(step) {
  commitText();
  const snapshot = history.stack[history.index + step];
  if (!snapshot) return;
  history.index += step;
  Object.assign(state, JSON.parse(snapshot), { selected: null, group: [], pendingCrop: null });
  refreshFind();
  resizeCanvas();
  updateButtons();
}

// --- Disegno ---

let renderQueued = false;
let renderWhole = false;

// whole = false ridisegna solo la parte visibile: basta (ed è più veloce) durante i trascinamenti
function requestRender(whole = true) {
  renderWhole ||= whole;
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render(renderWhole);
    renderWhole = false;
  });
}

// Una linea morbida (un cerchio, un bordo) chiede a Chrome memoria grafica per tutta la tela su cui si disegna, circa
// cinque volte l'immagine: su una cattura larga 2560 e alta quasi 30.000 pixel non basta, e cade la parte di Chrome che
// disegna lo schermo (Radu, 28/12/2026). Perciò
// sulla tela di un'immagine grande non si traccia niente: vi si copiano le fasce.
function render(whole) {
  if (!state.base) return;
  const view = whole ? { x: 0, y: 0, w: canvas.width, h: canvas.height } : visibleArea();
  if (!view.w || !view.h) return;
  if (canvas.width * canvas.height <= LARGE) {
    // Un'immagine normale si disegna direttamente: senza una scheda grafica è più veloce
    ctx = shown;
    ctx.save();
    ctx.beginPath();
    ctx.rect(view.x, view.y, view.w, view.h);
    ctx.clip();
    ctx.translate(-state.crop.x, -state.crop.y);
    drawLayers({ y: state.crop.y + view.y, h: view.h });
    ctx.restore();
  } else drawBands(view);
  placeMarkMore();
  placeFound();
}

function drawBands(view) {
  ctx = banded;
  if (band.width !== canvas.width) {
    band.width = canvas.width;
    band.height = BAND;
  }
  for (let y = view.y; y < view.y + view.h; y += BAND) {
    const h = Math.min(BAND, view.y + view.h - y);
    ctx.clearRect(0, 0, band.width, BAND);
    ctx.save();
    ctx.translate(-state.crop.x, -state.crop.y - y);
    drawLayers({ y: state.crop.y + y, h });
    ctx.restore();
    shown.drawImage(band, view.x, 0, view.w, h, view.x, y, view.w, h);
  }
}

// L'immagine con i segni, e ciò che si vede solo sullo schermo. part: la fascia dell'immagine che si sta disegnando
function drawLayers(part) {
  drawScene(ctx, state.base, state.objects, state.editing, part);
  if (state.pendingCrop) drawCropShade(state.pendingCrop);
  if (state.picking) drawPicking(state.picking);
  drawFound(ctx, state.ratio);
  const framed = state.pendingCrop || (!state.editing && state.selected);
  if (framed) drawFrame(framed);
  if (!state.editing && state.group.length) drawGroupFrame(state.group);
  if (state.marquee) drawMarquee(state.marquee);
}

// --- Memoria grafica ---
// Con immagini molto alte (catture lunghe, più schede dell'editor aperte) Chrome può liberare la memoria
// grafica: le tele perdono il disegno e la scheda resterebbe grigia. Lo dicono gli eventi contextlost e
// contextrestored, sia della tela che si vede sia di quella con la schermata originale. Quando tornano,
// l'immagine si ricostruisce dalla cattura, che resta in memoria, e si ridisegna tutto, segni compresi.
let imageSource = null;
let restoreTimer = null;

function guardImage(capture) {
  imageSource = capture;
  watchCanvas(state.base);
}

function watchCanvas(target) {
  target.addEventListener('contextlost', () => { if (state.base) toast(t('canvasLost'), 10000); });
  // Le due tele possono tornare una dopo l'altra: si ricostruisce una volta sola
  target.addEventListener('contextrestored', () => {
    clearTimeout(restoreTimer);
    restoreTimer = setTimeout(restoreImage, 100);
  });
}
watchCanvas(canvas);

async function restoreImage() {
  if (!imageSource || !state.base) return;
  // La vecchia schermata si libera prima di rifarla: due immagini enormi insieme sono proprio il problema
  const old = state.base;
  state.base = null;
  old.width = 0;
  old.height = 0;
  try {
    const base = await buildBase(imageSource);
    watchCanvas(base);
    state.base = base;
    render(true);
    toast(t('canvasRestored'), 8000);
  } catch (error) {
    console.error(error);
    toast(t('canvasRestoreFailed'), 20000);
  }
}

// Parte del canvas che si vede nell'area di lavoro, in pixel del canvas, allargata di un margine
function visibleArea(margin = 200) {
  const c = canvas.getBoundingClientRect();
  const s = stage.getBoundingClientRect();
  const k = canvas.width / c.width;
  const x = Math.max(0, Math.floor((s.left - c.left) * k) - margin);
  const y = Math.max(0, Math.floor((s.top - c.top) * k) - margin);
  const right = Math.min(canvas.width, Math.ceil((s.right - c.left) * k) + margin);
  const bottom = Math.min(canvas.height, Math.ceil((s.bottom - c.top) * k) + margin);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}

// Scurisce tutto ciò che il ritaglio in corso lascerebbe fuori
function drawCropShade(pending) {
  const c = state.crop;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.beginPath();
  ctx.rect(c.x, c.y, c.w, c.h);
  ctx.rect(pending.x, pending.y, pending.w, pending.h);
  ctx.fill('evenodd');
}

// Contorno tratteggiato e maniglie dell'oggetto selezionato (o del ritaglio in corso)
function drawFrame(obj) {
  const k = state.ratio;
  const size = HANDLE_SIZE * k;
  ctx.save();
  ctx.lineWidth = k;
  ctx.strokeStyle = obj.type === 'crop' ? '#ffffff' : '#1a73e8';
  if (!isSegment(obj)) {
    const b = boundsOf(obj);
    // Gli oggetti senza maniglie hanno il contorno un po' staccato
    const gap = handlesOf(obj).length ? 0 : 3 * k;
    ctx.setLineDash([5 * k, 4 * k]);
    ctx.strokeRect(b.x - gap, b.y - gap, b.w + gap * 2, b.h + gap * 2);
    ctx.setLineDash([]);
  }
  ctx.strokeStyle = '#1a73e8';
  ctx.fillStyle = '#ffffff';
  for (const handle of handlesOf(obj)) {
    ctx.fillRect(handle.x - size / 2, handle.y - size / 2, size, size);
    ctx.strokeRect(handle.x - size / 2, handle.y - size / 2, size, size);
  }
  ctx.restore();
}

// Più segni scelti insieme: il contorno di ognuno e, tratteggiato, quello di tutto il gruppo. Niente maniglie:
// ridimensionarli insieme verrà dopo.
function drawGroupFrame(list) {
  const k = state.ratio;
  ctx.save();
  ctx.lineWidth = k;
  ctx.strokeStyle = '#1a73e8';
  ctx.globalAlpha = 0.6;
  for (const obj of list) {
    const b = boundsOf(obj);
    ctx.strokeRect(b.x - 2 * k, b.y - 2 * k, b.w + 4 * k, b.h + 4 * k);
  }
  ctx.globalAlpha = 1;
  const all = boundsOfMany(list);
  const gap = 6 * k;
  ctx.setLineDash([5 * k, 4 * k]);
  ctx.strokeRect(all.x - gap, all.y - gap, all.w + gap * 2, all.h + gap * 2);
  ctx.restore();
}

// Il rettangolo che si trascina con «Seleziona» per scegliere più segni
function drawMarquee(r) {
  const k = state.ratio;
  ctx.save();
  ctx.fillStyle = 'rgba(26, 115, 232, 0.08)';
  ctx.fillRect(r.x, r.y, r.w, r.h);
  ctx.lineWidth = k;
  ctx.strokeStyle = '#1a73e8';
  ctx.setLineDash([4 * k, 3 * k]);
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  ctx.restore();
}

// Fattore con cui l'immagine entra nell'area di lavoro: in larghezza ('width') o tutta ('page')
function fitFactor(mode) {
  const { crop, pixelRatio } = state;
  const across = (stage.clientWidth - STAGE_PADDING * 2) / (crop.w / pixelRatio);
  const down = (stage.clientHeight - STAGE_PADDING * 2) / (crop.h / pixelRatio);
  return clamp(mode === 'page' ? Math.min(across, down) : across, 0.02, 4);
}

function zoomFactor() {
  return typeof state.zoom === 'number' ? state.zoom : fitFactor(state.zoom);
}

// Adegua il canvas all'area di ritaglio e allo zoom. I pixel restano quelli dell'immagine:
// lo zoom cambia solo la grandezza a schermo, così i comandi non si rimpiccioliscono.
function resizeCanvas() {
  const { crop } = state;
  const zoom = zoomFactor();
  state.ratio = state.pixelRatio / zoom;
  if (canvas.width !== crop.w || canvas.height !== crop.h) {
    canvas.width = crop.w;
    canvas.height = crop.h;
  }
  canvas.style.width = `${crop.w / state.ratio}px`;
  canvas.style.height = `${crop.h / state.ratio}px`;
  $('#size-image').textContent = `${crop.w} × ${crop.h}`;
  $('#size-zoom').textContent = ` · ${Math.round(zoom * 100)}%`;
  updateCropActions();
  if (state.editing) layoutTextEditor();
  render(true);
}

// choice: un fattore, 'width' o 'page'. anchor: evento del mouse il cui punto deve restare fermo.
function setZoom(choice, anchor) {
  if (!state.base) return;
  const view = stage.getBoundingClientRect();
  const x = anchor ? anchor.clientX : view.left + view.width / 2;
  const y = anchor ? anchor.clientY : view.top + view.height / 2;
  const before = canvas.getBoundingClientRect();
  const fx = (x - before.left) / before.width;
  const fy = (y - before.top) / before.height;

  state.zoom = choice;
  zoomSelect.value = String(choice);
  resizeCanvas();

  const after = canvas.getBoundingClientRect();
  stage.scrollLeft += after.left + fx * after.width - x;
  stage.scrollTop += after.top + fy * after.height - y;
}

// Passa alla tappa di zoom successiva (direction > 0) o precedente. Oltre ai livelli fissi sono
// tappe anche i due adattamenti alla finestra: così si può sempre tornare a vedere l'immagine intera.
function stepZoom(direction, anchor) {
  const current = zoomFactor();
  const fits = ['width', 'page'].map((choice) => ({ choice, factor: fitFactor(choice) }));
  // Un livello fisso quasi uguale a un adattamento si salta: sarebbero due tappe per la stessa grandezza
  const levels = ZOOM_LEVELS
    .filter((level) => fits.every((fit) => Math.abs(level / fit.factor - 1) > 0.08))
    .map((level) => ({ choice: level, factor: level }));
  const stops = [...levels, ...fits].sort((a, b) => a.factor - b.factor);
  const next = direction > 0
    ? stops.find((stop) => stop.factor > current * 1.01)
    : stops.findLast((stop) => stop.factor < current * 0.99);
  if (next) setZoom(next.choice, anchor);
}

// --- Oggetti ---

// Diametro della gomma, in base allo spessore scelto
function eraserSize(width) {
  return width * 5;
}

// Lato dei blocchi del mosaico, in base allo spessore scelto
function pixelBlock(width) {
  return Math.max(8, width * 3);
}

function blurRadius(width) {
  return Math.max(6, width * 2);
}

// Lo spessore del menu che dà questa misura (forza di sfocatura o mosaico): quello più vicino
function widthFor(value, measure) {
  const widths = [...widthSelect.options].map((option) => Number(option.value));
  return widths.reduce((best, width) => (Math.abs(measure(width) - value) < Math.abs(measure(best) - value) ? width : best));
}

// sub: un sottobollino anche senza l'interruttore (Maiusc+clic)
function createObject(tool, p, sub = false) {
  const { color, highlight, width, size, bold, italic } = state.style;
  const u = state.unit;
  const rect = { type: tool, x: p.x, y: p.y, w: 0, h: 0 };
  switch (tool) {
    case 'line':
    case 'arrow':
      return { type: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color, width: width * u };
    case 'highlight':
      return { ...rect, color: highlight };
    case 'blur':
      return { ...rect, radius: blurRadius(width) * u };
    case 'pixel':
      return { ...rect, block: pixelBlock(width) * u };
    case 'cover':
      return { ...rect, color: state.style.cover };
    case 'bubble':
      return { ...rect, tx: p.x, ty: p.y, text: '', color, size: size * u, bold, italic };
    case 'step':
      // x, y sono il centro del bollino; il numero dipende dall'ordine in cui i passi sono stati messi (seq, vedi stepLabels)
      return {
        type: tool, x: p.x, y: p.y, color, size: size * u, ...stepContent(), level: sub || state.style.stepSub ? 2 : 1,
        seq: nextStepSeq(state.objects),
      };
    default:
      return { ...rect, color, width: width * u };
  }
}

// Coda del fumetto nella posizione predefinita: in basso a sinistra
function placeTail(obj) {
  obj.tx = Math.round(obj.x + obj.w * 0.25);
  obj.ty = Math.round(obj.y + obj.h + obj.size * 1.6);
}

// Dà forma all'oggetto in base al trascinamento da a fino a b
function shapeFromDrag(obj, a, b, constrain) {
  let dx = b.x - a.x;
  let dy = b.y - a.y;
  if (isSegment(obj)) {
    if (constrain) {
      // Blocca la direzione sui multipli di 45°
      const step = Math.PI / 4;
      const angle = Math.round(Math.atan2(dy, dx) / step) * step;
      const length = Math.hypot(dx, dy);
      dx = Math.round(Math.cos(angle) * length);
      dy = Math.round(Math.sin(angle) * length);
    }
    Object.assign(obj, { x1: a.x, y1: a.y, x2: a.x + dx, y2: a.y + dy });
    return;
  }
  if (constrain) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * side;
    dy = Math.sign(dy || 1) * side;
  }
  Object.assign(obj, {
    x: Math.min(a.x, a.x + dx), y: Math.min(a.y, a.y + dy),
    w: Math.abs(dx), h: Math.abs(dy),
  });
  if (obj.type === 'bubble') placeTail(obj);
}

function removeObject(obj) {
  state.objects = state.objects.filter((o) => o !== obj);
  if (state.selected === obj) select(null);
  if (state.group.includes(obj)) selectMany(state.group.filter((o) => o !== obj));
}

function deleteSelected() {
  const list = chosen();
  if (!list.length) return;
  state.objects = state.objects.filter((o) => !list.includes(o));
  select(null);
  commit();
  requestRender();
}

function select(obj) {
  if (obj !== state.selected) lampOff = false;
  state.selected = obj;
  state.group = [];
  if (obj) adoptStyle(obj);
  syncControls();
  updateButtons();
  requestRender();
}

// --- Più segni insieme (Radu, 20/12/2026) ---
// Con «Seleziona» si trascina un rettangolo su un punto vuoto, oppure Maiusc+clic su ogni segno: quelli scelti si
// spostano, si eliminano, si copiano, cambiano colore, spessore e livello insieme, e un solo Ctrl+Z li rimette com'erano.
// Con un segno solo resta la selezione di sempre (state.selected, con le maniglie); con due o più li tiene state.group.

// I segni scelti, uno o più (vuoto se nessuno)
const chosen = () => (state.group.length ? state.group : state.selected ? [state.selected] : []);

// list: i segni da scegliere; restano nell'ordine in cui stanno uno sopra l'altro
function selectMany(list) {
  const ordered = state.objects.filter((o) => list.includes(o));
  if (ordered.length <= 1) return select(ordered[0] || null);
  state.selected = null;
  state.group = ordered;
  syncControls();
  updateButtons();
  requestRender();
}

// Maiusc+clic: il segno si aggiunge ai scelti, o ne esce se c'era già
function toggleChosen(obj) {
  const list = chosen();
  selectMany(list.includes(obj) ? list.filter((o) => o !== obj) : [...list, obj]);
}

// Il rettangolo che contiene tutti i segni dell'elenco
function boundsOfMany(list) {
  const boxes = list.map(boundsOf);
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
}

// add: con Maiusc il rettangolo aggiunge ai segni già scelti; senza, si riparte da capo
function startMarquee(p, add) {
  if (!add) select(null);
  state.marquee = { type: 'marquee', x: p.x, y: p.y, w: 0, h: 0 };
  state.drag = { kind: 'marquee', obj: state.marquee, start: p, add, before: chosen() };
}

// Finito il rettangolo: si scelgono i segni che ci stanno dentro per intero (non quelli solo sfiorati, come una
// grande sfocatura sotto)
function endMarquee(drag, moved) {
  state.marquee = null;
  if (!moved) {
    if (!drag.add) select(null);
    return;
  }
  const r = drag.obj;
  const inside = state.objects.filter((o) => {
    const b = boundsOf(o);
    return b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h;
  });
  selectMany([...drag.before, ...inside]);
}

// Oggetto più in alto sotto il punto p. Le sfocature stanno sotto a tutto, come nel disegno.
function objectAt(p) {
  const tolerance = HIT_TOLERANCE * state.ratio;
  const hit = (o) => hitTest(o, p, tolerance);
  return state.objects.findLast((o) => !reworksBase(o) && hit(o))
    || state.objects.findLast((o) => reworksBase(o) && hit(o));
}

function handleAt(obj, p) {
  const reach = (HANDLE_SIZE / 2 + 3) * state.ratio;
  return handlesOf(obj).findLast((h) => Math.abs(p.x - h.x) <= reach && Math.abs(p.y - h.y) <= reach);
}

// --- Puntatore ---

// Ultimo evento del puntatore sopra l'immagine; null quando ne è fuori
let pointer = null;

function toImage(e) {
  const rect = canvas.getBoundingClientRect();
  const k = canvas.width / rect.width;
  return {
    x: Math.round((e.clientX - rect.left) * k) + state.crop.x,
    y: Math.round((e.clientY - rect.top) * k) + state.crop.y,
  };
}

function cursorAt(p) {
  const { tool, pendingCrop, selected } = state;
  const target = tool === 'crop' ? pendingCrop : selected;
  const handle = target && handleAt(target, p);
  if (handle) return handle.cursor;
  if (tool === 'crop') return pendingCrop && inRect(p, pendingCrop) ? 'move' : 'crosshair';
  if (tool === 'eraser') return eraserCursor();
  if (tool === 'select') {
    const inGroup = state.group.length && inRect(p, boundsOfMany(state.group));
    return objectAt(p) || inGroup || (selected && inRect(p, boundsOf(selected))) ? 'move' : 'default';
  }
  return tool === 'text' ? 'text' : 'crosshair';
}

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !state.base) return;
  hideMenu();
  // Un click fuori dal testo in corso serve solo a confermarlo
  if (state.editing) return commitText();
  canvas.setPointerCapture(e.pointerId);

  const p = toImage(e);
  const { tool } = state;
  toolFlyout = false;
  flyoutAway = lampOff = false;
  syncFlyout();
  if (tool === 'picker') return pickColor(p);
  if (tool === 'eraser' || tool === 'pen') {
    if (tool === 'pen') startStroke(p, state.style.color, state.style.width * state.unit);
    else startErasing(p);
    return requestRender(false);
  }
  if (tool === 'pagetext') {
    state.picking = { type: 'pick', x: p.x, y: p.y, w: 0, h: 0 };
    state.drag = { kind: 'create', obj: state.picking, start: p };
    return requestRender(false);
  }
  // Le maniglie dell'oggetto selezionato restano attive con qualunque strumento
  const target = tool === 'crop' ? state.pendingCrop : state.selected;
  const handle = target && handleAt(target, p);

  if (handle) {
    state.drag = { kind: 'resize', obj: target, handle: handle.id, original: { ...target }, start: p };
  } else if (tool === 'crop') {
    if (target && inRect(p, target)) {
      state.drag = { kind: 'move', obj: target, last: p, start: p };
    } else {
      state.pendingCrop = { type: 'crop', x: p.x, y: p.y, w: 0, h: 0 };
      state.drag = { kind: 'create', obj: state.pendingCrop, start: p };
    }
  } else if (tool === 'select') {
    const hit = objectAt(p);
    const inside = state.selected && inRect(p, boundsOf(state.selected));
    if (e.shiftKey) {
      // Maiusc+clic aggiunge o toglie un segno; Maiusc e trascinare da un punto vuoto aggiunge quelli del rettangolo
      if (hit) toggleChosen(hit);
      else startMarquee(p, true);
    } else if (state.group.length && (state.group.includes(hit) || inRect(p, boundsOfMany(state.group)))) {
      state.drag = { kind: 'move-group', last: p, start: p };
    } else if (hit || inside) {
      const target = hit || state.selected;
      select(target);
      state.drag = { kind: 'move', obj: target, last: p, start: p };
    } else {
      startMarquee(p, false);
    }
  } else if (tool === 'text') {
    const hit = objectAt(p);
    if (hit && TEXT_TYPES.includes(hit.type)) {
      select(hit);
      startTextEdit(hit);
    } else {
      addText(p);
    }
  } else if (tool === 'step') {
    // Il bollino compare subito e si può trascinare al punto giusto prima di rilasciare
    const obj = createObject(tool, p, e.shiftKey);
    state.objects.push(obj);
    select(null);
    state.drag = { kind: 'move', obj, last: p, start: p, isNew: true };
  } else {
    const obj = createObject(tool, p);
    state.objects.push(obj);
    select(null);
    state.drag = { kind: 'create', obj, start: p };
  }
  updateCropActions();
  requestRender();
});

canvas.addEventListener('pointerleave', () => { pointer = null; });

canvas.addEventListener('pointermove', (e) => {
  if (!state.base) return;
  pointer = e;
  const p = toImage(e);
  const { drag } = state;
  if (!drag) {
    // Con il contagocce il riquadro e il campo del codice mostrano in anteprima il colore sotto il puntatore
    if (state.tool === 'picker') {
      colorInput.value = colorAt(p);
      hexInput.value = colorInput.value;
    }
    canvas.style.cursor = cursorAt(p);
    return;
  }
  const { obj } = drag;
  if (drag.kind === 'move-group') {
    for (const member of state.group) moveBy(member, p.x - drag.last.x, p.y - drag.last.y);
    drag.last = p;
    return requestRender(false);
  }
  if (drag.kind === 'marquee') {
    Object.assign(obj, {
      x: Math.min(drag.start.x, p.x), y: Math.min(drag.start.y, p.y),
      w: Math.abs(p.x - drag.start.x), h: Math.abs(p.y - drag.start.y),
    });
    return requestRender(false);
  }
  if (drag.kind === 'create') {
    shapeFromDrag(obj, drag.start, p, e.shiftKey);
  } else if (drag.kind === 'resize') {
    resizeWithHandle(obj, drag.handle, p, drag.original);
    if (obj.type === 'bubble') fitBubble(obj);
  } else if (drag.kind === 'draw') {
    const [x, y] = obj.points.at(-1);
    if (x !== p.x || y !== p.y) obj.points.push([p.x, p.y]);
  } else {
    moveBy(obj, p.x - drag.last.x, p.y - drag.last.y);
    drag.last = p;
  }
  if (obj.type === 'crop') clampCrop(obj, drag.kind === 'move');
  requestRender(false);
});

function endDrag(e) {
  const { drag } = state;
  if (!drag) return;
  state.drag = null;
  const { obj } = drag;
  const p = toImage(e);
  const moved = Math.hypot(p.x - drag.start.x, p.y - drag.start.y) >= MIN_DRAG * state.ratio;

  if (drag.kind === 'marquee') {
    endMarquee(drag, moved);
  } else if (drag.kind === 'move-group') {
    if (moved) commit();
  } else if (obj.type === 'pick') {
    state.picking = null;
    if (moved) copyPageText(obj);
    else toast(t('textHint'));
  } else if (obj.type === 'crop') {
    if (drag.kind === 'create' && !moved) state.pendingCrop = null;
    updateCropActions();
  } else if (drag.kind === 'draw') {
    commit();
  } else if (drag.kind !== 'create') {
    // Un oggetto appena messo va registrato anche se non è stato trascinato
    if (drag.isNew) select(obj);
    if (moved || drag.isNew) commit();
  } else if (obj.type === 'bubble') {
    // Un semplice click crea un fumetto di dimensioni standard
    if (!moved) Object.assign(obj, { x: p.x, y: p.y, w: BUBBLE_WIDTH * state.unit, h: 0 });
    fitBubble(obj);
    placeTail(obj);
    select(obj);
    startTextEdit(obj);
  } else if (moved) {
    select(obj);
    commit();
  } else {
    removeObject(obj);
  }
  requestRender();
}

canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

canvas.addEventListener('dblclick', (e) => {
  const hit = state.tool === 'select' && objectAt(toImage(e));
  if (hit && TEXT_TYPES.includes(hit.type)) {
    select(hit);
    startTextEdit(hit);
  }
});

// Ctrl + rotellina (o il pizzico sul touchpad) ingrandisce solo l'immagine, non tutta la pagina
let zoomWheel = 0;
stage.addEventListener('wheel', (e) => {
  if (!e.ctrlKey || !state.base) return;
  e.preventDefault();
  zoomWheel += e.deltaY;
  if (Math.abs(zoomWheel) < 40) return;
  stepZoom(-zoomWheel, e);
  zoomWheel = 0;
}, { passive: false });

window.addEventListener('resize', () => {
  if (state.base && typeof state.zoom !== 'number') resizeCanvas();
});

stage.addEventListener('scroll', () => {
  if (state.drag) requestRender(false);
});

// --- Testo ---

function addText(p) {
  const { color, bold, italic } = state.style;
  const size = state.style.size * state.unit;
  const y = Math.round(p.y - (size * LINE_HEIGHT) / 2);
  const obj = { type: 'text', x: p.x, y, text: '', color, size, bold, italic };
  state.objects.push(obj);
  select(obj);
  startTextEdit(obj);
}

// Mentre si scrive, il testo vive in una textarea sovrapposta all'oggetto
function startTextEdit(obj) {
  state.editing = obj;
  textEditor.value = obj.text;
  textEditor.hidden = false;
  layoutTextEditor();
  textEditor.focus();
  textEditor.setSelectionRange(obj.text.length, obj.text.length);
  syncFlyout();
  requestRender();
}

function layoutTextEditor() {
  const obj = state.editing;
  const { crop, ratio } = state;
  let box;
  if (obj.type === 'bubble') {
    fitBubble(obj);
    const pad = bubblePad(obj);
    box = { x: obj.x + pad, y: obj.y + pad, w: obj.w - pad * 2, h: obj.h - pad * 2 };
  } else {
    // Un po' di spazio in più a destra per il carattere che sta per arrivare
    const layout = layoutText(obj);
    box = { x: obj.x, y: obj.y, w: layout.width + obj.size, h: layout.height };
  }
  Object.assign(textEditor.style, {
    left: `${(box.x - crop.x) / ratio}px`,
    top: `${(box.y - crop.y) / ratio}px`,
    width: `${box.w / ratio}px`,
    height: `${box.h / ratio}px`,
    font: fontOf(obj, obj.size / ratio),
    lineHeight: LINE_HEIGHT,
    color: obj.type === 'bubble' ? contrastColor(obj.color) : obj.color,
    whiteSpace: obj.type === 'bubble' ? 'pre-wrap' : 'pre',
  });
}

function commitText() {
  const obj = state.editing;
  if (!obj) return;
  state.editing = null;
  textEditor.hidden = true;
  obj.text = textEditor.value.trimEnd();
  // Un testo lasciato vuoto non serve a niente
  if (obj.type === 'text' && !obj.text) removeObject(obj);
  commit();
  syncFlyout();
  requestRender();
}

textEditor.addEventListener('blur', commitText);
textEditor.addEventListener('input', () => {
  state.editing.text = textEditor.value;
  layoutTextEditor();
  requestRender(false);
  // Nella raccolta si salva anche un testo a metà: chiudendo la scheda non si perde
  clearTimeout(typingTimer);
  typingTimer = setTimeout(keepMarks, 400);
});
let typingTimer = null;

// --- Strumenti e stile ---

// chosen: scelto con un clic sul suo pulsante (non con Esc o tornando dal contagocce)
function setTool(tool, chosen = false) {
  commitText();
  if (chosen) flyoutAway = lampOff = false;
  const again = tool === state.tool;
  if (chosen) toolFlyout = true;
  else if (!again) toolFlyout = false;
  if (tool !== 'crop') state.pendingCrop = null;
  // Il contagocce serve per un colore solo: poi si torna allo strumento di prima
  if (tool === 'picker' && state.tool !== 'picker') state.toolBeforePicker = state.tool;
  state.tool = tool;
  for (const button of document.querySelectorAll('[data-tool]')) {
    button.classList.toggle('active', button.dataset.tool === tool);
  }
  if (tool === 'crop' || tool === 'pagetext') {
    select(null);
    toast(t(tool === 'crop' ? 'cropHint' : 'textHint'), 6000, tool === 'pagetext' ? { label: t('helpMore'), run: () => openHelp('text') } : null);
  }
  canvas.style.cursor = tool === 'select' ? 'default' : tool === 'text' ? 'text' : 'crosshair';
  syncControls();
  updateCropActions();
  requestRender();
}

// Canvas di appoggio per leggere i pixel della schermata. Leggerli direttamente da quello
// grande lo rallenterebbe, e Chrome lo segnala con un avviso.
const sampler = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });

// Pixel (RGBA) della schermata nel rettangolo indicato, senza le annotazioni
function readBase(x, y, w, h) {
  const { canvas: copy } = sampler;
  if (copy.width < w) copy.width = w;
  if (copy.height < h) copy.height = h;
  sampler.drawImage(state.base, x, y, w, h, 0, 0, w, h);
  return sampler.getImageData(0, 0, w, h).data;
}

// Colore più frequente nella cornice di un pixel attorno all'area: su uno sfondo uniforme
// è il colore dello sfondo, anche se dentro l'area c'è del testo
function surroundingColor(area) {
  const { width, height } = state.base;
  const left = clamp(Math.round(area.x) - 1, 0, width - 1);
  const top = clamp(Math.round(area.y) - 1, 0, height - 1);
  const right = clamp(Math.round(area.x + area.w), left, width - 1);
  const bottom = clamp(Math.round(area.y + area.h), top, height - 1);
  const counts = new Map();
  // I quattro lati della cornice, ognuno letto come una striscia di pixel
  const strips = [
    [left, top, right - left + 1, 1], [left, bottom, right - left + 1, 1],
    [left, top, 1, bottom - top + 1], [right, top, 1, bottom - top + 1],
  ];
  for (const [x, y, w, h] of strips) {
    const data = readBase(x, y, w, h);
    for (let i = 0; i < data.length; i += 4) {
      const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const [winner] = [...counts].reduce((best, entry) => (entry[1] > best[1] ? entry : best));
  return `#${winner.toString(16).padStart(6, '0')}`;
}

// Inizia un tratto a mano libera, che segue il puntatore finché resta premuto: è così che
// disegnano la penna e la gomma. extra: ciò che distingue il tratto (la gomma lo segna come tale).
function startStroke(p, color, width, extra = {}) {
  const obj = { type: 'stroke', ...extra, points: [[p.x, p.y]], color, width };
  state.objects.push(obj);
  select(null);
  state.drag = { kind: 'draw', obj, start: p };
}

// Inizia una passata di gomma: un tratto del colore dello sfondo attorno al punto di partenza.
// Stando sopra a ciò che c'era, lo fa sparire, schermata o annotazioni che siano.
function startErasing(p) {
  const width = eraserSize(state.style.width) * state.unit;
  // Il colore si legge in una cornice più larga della gomma: partendo sopra un testo si prende comunque lo sfondo
  const around = { x: p.x - width, y: p.y - width, w: width * 2, h: width * 2 };
  startStroke(p, surroundingColor(around), width, { eraser: true });
}

// Cerchio grande quanto la gomma, da usare come puntatore; oltre un certo diametro Chrome non lo mostra
function eraserCursor() {
  const size = Math.round((eraserSize(state.style.width) * state.unit) / state.ratio);
  if (size > 120) return 'crosshair';
  const box = size + 4;
  const circle = (color, width) => `<circle cx='${box / 2}' cy='${box / 2}' r='${size / 2}' fill='none' stroke='${color}' stroke-width='${width}'/>`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${box}' height='${box}'>${circle('white', 3)}${circle('black', 1)}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${box / 2} ${box / 2}, crosshair`;
}

// Colore (#rrggbb) della schermata nel punto p, senza le annotazioni
function colorAt(p) {
  const x = clamp(p.x, 0, state.base.width - 1);
  const y = clamp(p.y, 0, state.base.height - 1);
  const [r, g, b] = readBase(x, y, 1, 1);
  return `#${[r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

// Il colore preso va all'oggetto selezionato, oppure allo strumento che si stava usando
function pickColor(p) {
  const color = colorAt(p);
  setTool(state.toolBeforePicker);
  setColor(color);
}

// Evidenziatore e copertura hanno ciascuno un colore proprio, distinto da quello di forme e testi.
// Restituisce la voce di state.style che vale per l'oggetto o, senza oggetto, per lo strumento attivo.
function colorSlot(obj) {
  const kind = obj ? obj.type : state.tool;
  return kind === 'highlight' || kind === 'cover' ? kind : 'color';
}

// Stile e testo di un nuovo bollino, presi dalle scelte della barra
function stepContent() {
  const { stepStyle, stepLabel } = state.style;
  return stepStyle === 'symbol' || stepStyle === 'custom' ? { style: stepStyle, label: stepLabel } : { style: stepStyle };
}

// Selezionando un oggetto, il suo stile diventa quello corrente
function adoptStyle(obj) {
  // Una passata di gomma ha il colore dello sfondo: non deve diventare il colore con cui si disegna
  if (obj.eraser) return;
  const { style, unit } = state;
  if (obj.color) style[colorSlot(obj)] = obj.color;
  if (obj.width) style.width = Math.round(obj.width / unit);
  // Di sfocature e mosaici lo spessore è la forza
  if (obj.type === 'blur') style.width = widthFor(obj.radius / unit, blurRadius);
  if (obj.type === 'pixel') style.width = widthFor(obj.block / unit, pixelBlock);
  if (obj.size) style.size = Math.round(obj.size / unit);
  if (TEXT_TYPES.includes(obj.type)) Object.assign(style, { bold: obj.bold, italic: obj.italic });
  // Del bollino si prende il contenuto, non il livello: un sottobollino fatto con Maiusc+clic non deve
  // trasformare in sottobollini anche quelli che seguono
  if (obj.type === 'step') {
    Object.assign(style, { stepStyle: STEP_STYLES.includes(obj.style) ? obj.style : 'number', stepLabel: obj.label || '' });
  }
}

// Le scelte dei bollini, nel pannello delle proprietà: quelle del bollino selezionato o dei prossimi
function syncStepControls() {
  const { stepStyle, stepLabel, stepSub } = state.style;
  stepSelect.value = stepStyle === 'symbol' ? `symbol:${stepLabel}` : stepStyle;
  if (!stepSelect.value) stepSelect.value = 'custom';
  stepLabelInput.hidden = stepStyle !== 'custom';
  if (document.activeElement !== stepLabelInput) stepLabelInput.value = stepLabel;
  // L'interruttore mostra il livello del bollino selezionato, oppure quello dei bollini che verranno
  const selected = state.selected?.type === 'step' ? state.selected : null;
  $('[data-action="step-sub"]').classList.toggle('active', selected ? selected.level === 2 : stepSub);
}

// La scelta vale per il bollino selezionato e per quelli che verranno. final = false mentre si scrive.
function setStep(patch, final = true) {
  Object.assign(state.style, patch);
  const obj = state.selected?.type === 'step' ? state.selected : null;
  if (obj) {
    delete obj.label;
    Object.assign(obj, stepContent());
  }
  if (obj && final) commit();
  syncControls();
  requestRender();
}

// Bollino o sottobollino: vale per quello selezionato e per i prossimi
function toggleSubStep() {
  const obj = state.selected?.type === 'step' ? state.selected : null;
  const sub = !(obj ? obj.level === 2 : state.style.stepSub);
  state.style.stepSub = sub;
  if (obj) {
    obj.level = sub ? 2 : 1;
    commit();
  }
  syncControls();
  requestRender();
}

stepSelect.addEventListener('change', () => {
  const [style, symbol] = stepSelect.value.split(':');
  const label = style === 'symbol' ? symbol : style === 'custom' ? state.style.stepLabel || '' : '';
  setStep({ stepStyle: style, stepLabel: label });
  if (style === 'custom') {
    stepLabelInput.focus();
    stepLabelInput.select();
  } else {
    stepSelect.blur();
  }
});
stepLabelInput.addEventListener('input', () => setStep({ stepLabel: stepLabelInput.value }, false));
stepLabelInput.addEventListener('change', () => setStep({ stepLabel: stepLabelInput.value }));
stepLabelInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') stepLabelInput.blur();
});

function syncControls() {
  const { style } = state;
  const color = style[colorSlot(state.editing || state.selected || state.group[0])];
  // Il selettore di Chrome non conosce la trasparenza: riceve solo le prime sei cifre
  colorInput.value = color.slice(0, 7);
  hexInput.value = color;
  widthSelect.value = style.width;
  sizeSelect.value = style.size;
  $('[data-toggle="bold"]').classList.toggle('active', style.bold);
  $('[data-toggle="italic"]').classList.toggle('active', style.italic);
  syncStepControls();
  syncFlyout();
}

// Ogni modifica di stile vale per l'oggetto attivo e per quelli disegnati in seguito.
// final = false durante la scelta dal selettore colore: la cronologia si aggiorna solo alla fine.
function styleChanged(obj, final = true) {
  if (obj?.type === 'bubble') fitBubble(obj);
  if (state.editing) layoutTextEditor();
  else if (obj && final) commit();
  syncControls();
  requestRender();
}

// Con più segni scelti, lo stile cambia a tutti quelli che lo hanno. Una passata di gomma resta del colore dello
// sfondo e della sua misura.
function styleGroup(apply, final = true) {
  for (const o of state.group) {
    if (o.eraser) continue;
    apply(o);
    if (o.type === 'bubble') fitBubble(o);
  }
  if (final) commit();
  syncControls();
  requestRender();
}

function setColor(color, final) {
  if (!state.editing && state.group.length) {
    state.style[colorSlot(state.group[0])] = color;
    return styleGroup((o) => { if ('color' in o) o.color = color; }, final);
  }
  const obj = state.editing || state.selected;
  state.style[colorSlot(obj)] = color;
  if (obj && 'color' in obj) obj.color = color;
  styleChanged(obj, final);
}

// Lo spessore di un segno; di sfocature e mosaici è la forza
function applyWidth(obj, width) {
  if (obj?.type === 'blur') obj.radius = blurRadius(width) * state.unit;
  else if (obj?.type === 'pixel') obj.block = pixelBlock(width) * state.unit;
  else if (obj?.eraser) obj.width = eraserSize(width) * state.unit;
  else if (obj?.width) obj.width = width * state.unit;
}

function setWidth(width) {
  state.style.width = width;
  if (state.group.length) return styleGroup((o) => applyWidth(o, width));
  const obj = state.selected;
  applyWidth(obj, width);
  styleChanged(obj);
}

// patch: { size } in pixel CSS, oppure { bold } / { italic }
function setFont(patch) {
  const obj = state.editing || state.selected;
  Object.assign(state.style, patch);
  const { size, bold, italic } = state.style;
  if (!state.editing && state.group.length) {
    return styleGroup((o) => {
      if (o.size) o.size = size * state.unit;
      if (TEXT_TYPES.includes(o.type)) Object.assign(o, { bold, italic });
    });
  }
  if (obj?.size) obj.size = size * state.unit;
  if (obj && TEXT_TYPES.includes(obj.type)) Object.assign(obj, { bold, italic });
  styleChanged(obj);
}

function updateButtons() {
  $('[data-action="undo"]').disabled = history.index <= 0;
  $('[data-action="redo"]').disabled = history.index >= history.stack.length - 1;
  for (const button of document.querySelectorAll('[data-action="delete"], [data-action="copy-object"]')) {
    button.disabled = !chosen().length;
  }
  $('[data-action="paste-object"]').disabled = !clip;
  $('[data-action="copy-text"]').disabled = $('[data-tool="pagetext"]').disabled;
  // Più segni insieme vanno solo in cima o in fondo: un passo alla volta non ha un senso solo per tutti
  const layers = state.group.length ? { front: true, back: true } : state.selected && layerPlaces(state.selected);
  $('[data-action="layer-front"]').disabled = !layers?.front;
  $('[data-action="layer-forward"]').disabled = !layers?.forward;
  $('[data-action="layer-backward"]').disabled = !layers?.backward;
  $('[data-action="layer-back"]').disabled = !layers?.back;
  // Il pannello della raccolta segue l'immagine aperta, e le modifiche si salvano da sole (vedi keepMarks in document.js)
  announceEditing();
  keepMarks();
}

// --- Livelli ---

// Ogni segno sta sopra quelli che lo precedono in state.objects. Sfocature e mosaici fanno pila a sé,
// sotto a tutti gli altri segni (vedi drawScene), quindi un segno si sposta solo dentro la sua pila.
// Avanti e indietro scavalcano il primo segno che gli si sovrappone: ogni passo cambia qualcosa che si vede.
// Restituisce, per ogni spostamento, il segno accanto a cui andare e da che parte; null se non c'è dove andare.
function layerPlaces(obj) {
  const pile = state.objects.filter((o) => reworksBase(o) === reworksBase(obj));
  const at = pile.indexOf(obj);
  const box = boundsOf(obj);
  const overlaps = (o) => {
    const b = boundsOf(o);
    return b.x < box.x + box.w && box.x < b.x + b.w && b.y < box.y + box.h && box.y < b.y + b.h;
  };
  const above = pile.slice(at + 1).find(overlaps);
  const below = pile.slice(0, at).findLast(overlaps);
  return {
    front: at < pile.length - 1 ? { next: pile.at(-1), after: true } : null,
    forward: above ? { next: above, after: true } : null,
    backward: below ? { next: below, after: false } : null,
    back: at > 0 ? { next: pile[0], after: false } : null,
  };
}

// where: 'front' | 'forward' | 'backward' | 'back'
function moveLayer(where) {
  if (state.group.length) {
    if (where !== 'front' && where !== 'back') return;
    // Il gruppo resta nel suo ordine, tutto sopra o tutto sotto gli altri (sfocature e mosaici restano nella loro pila)
    const rest = state.objects.filter((o) => !state.group.includes(o));
    state.objects = where === 'front' ? [...rest, ...state.group] : [...state.group, ...rest];
    commit();
    return requestRender();
  }
  const obj = state.selected;
  const place = obj && layerPlaces(obj)[where];
  if (!place) return;
  state.objects.splice(state.objects.indexOf(obj), 1);
  state.objects.splice(state.objects.indexOf(place.next) + (place.after ? 1 : 0), 0, obj);
  commit();
  requestRender();
}

// --- Tentativo: «⋯» sul segno scelto (Radu, 20/12/2026) ---
// Un bottoncino all'angolo in alto a destra del segno (o del gruppo) scelto apre, accanto a lui, le sue opzioni:
// colore, spessore o grandezza, Duplica, In primo piano, In fondo, Elimina. È un tentativo: Radu lo usa e decide se
// tenerlo. Tutto sta in questa sezione e in #mark-more / #mark-menu (editor.html, editor.css).
const markMore = $('#mark-more');
const markMenu = $('#mark-menu');
const placeMarkMenu = floatingMenu(markMenu, markMore);
const markWidth = $('#mark-width-select');
const markSize = $('#mark-size-select');
markWidth.innerHTML = widthSelect.innerHTML;
markSize.innerHTML = sizeSelect.innerHTML;
const customColor = $('#mark-custom-color');
for (const swatch of document.querySelectorAll('#color-pop [data-color]')) {
  const button = document.createElement('button');
  button.dataset.markColor = swatch.dataset.color;
  button.style.background = swatch.dataset.color;
  button.dataset.i18nTitle = swatch.dataset.i18nTitle; // il nome del colore, come nella barra
  button.title = t(swatch.dataset.i18nTitle);
  customColor.parentElement.before(button);
}
// Un colore qualsiasi: mentre lo si sceglie il segno lo mostra, e la cronologia si aggiorna una volta sola alla fine
customColor.addEventListener('input', () => setColor(customColor.value, false));
customColor.addEventListener('change', () => setColor(customColor.value, true));

function placeMarkMore() {
  const list = chosen();
  const shown = list.length > 0 && !state.drag && !state.editing && !state.pendingCrop;
  markMore.hidden = !shown;
  if (!shown) {
    markMenu.hidden = true;
    return;
  }
  const b = boundsOfMany(list);
  const { crop, ratio } = state;
  const width = markMore.offsetWidth || 26;
  const height = markMore.offsetHeight || 22;
  // Appena fuori dall'angolo in alto a destra; dentro l'immagine se il segno ne tocca il bordo
  markMore.style.left = `${clamp((b.x + b.w - crop.x) / ratio + 4, 0, crop.w / ratio - width)}px`;
  let top = clamp((b.y - crop.y) / ratio - height - 4, 0, crop.h / ratio - height);
  // Un gruppo può essere molto più alto della finestra (una parola segnata in tutta la pagina): «⋯» resta dove lo si vede
  if (state.group.length) {
    const { left: across, top: shift } = canvas.getBoundingClientRect();
    const view = stage.getBoundingClientRect();
    const lowest = view.bottom - shift - height - 8;
    top = clamp(top, view.top - shift + 8, lowest);
    // Non sotto la barra della ricerca
    const bar = findArea();
    const x = across + parseFloat(markMore.style.left);
    if (bar && x + width > bar.left && x < bar.right && top + shift + height > bar.top && top + shift < bar.bottom) {
      top = bar.bottom - shift + 8 <= lowest ? bar.bottom - shift + 8 : bar.top - shift - height - 8;
    }
    top = clamp(top, 0, crop.h / ratio - height);
  }
  markMore.style.top = `${top}px`;
  if (!markMenu.hidden) placeMarkMenu();
}

function openMarkMenu() {
  const list = chosen();
  const widthKinds = list.filter((o) => WIDTH_TYPES.includes(toolOf(o)));
  const sizeKinds = list.filter((o) => TEXT_TYPES.includes(o.type) || o.type === 'step');
  $('#mark-width').hidden = !widthKinds.length;
  $('#mark-width-label').textContent = t(WIDTH_LABELS[toolOf(widthKinds[0] || {})] || 'propsWidth');
  markWidth.value = String(state.style.width);
  $('#mark-size').hidden = !sizeKinds.length;
  markSize.value = String(state.style.size);
  customColor.value = (state.style[colorSlot(list[0])] || '#e53935').slice(0, 7);
  markMenu.hidden = false;
  placeMarkMenu(true);
  retireFlyout();
}

stage.addEventListener('scroll', () => state.group.length && placeMarkMore(), { passive: true });
markMore.addEventListener('click', () => (markMenu.hidden ? openMarkMenu() : (markMenu.hidden = true)));
markMenu.addEventListener('click', (e) => {
  const color = e.target.closest('[data-mark-color]')?.dataset.markColor;
  if (color) return setColor(color, true);
  const action = e.target.closest('[data-mark]')?.dataset.mark;
  if (action === 'duplicate') duplicateChosen();
  else if (action === 'front' || action === 'back') moveLayer(action);
  else if (action === 'delete') {
    markMenu.hidden = true;
    deleteSelected();
  }
});
markWidth.addEventListener('change', () => setWidth(Number(markWidth.value)));
markSize.addEventListener('change', () => setFont({ size: Number(markSize.value) }));
// Un clic altrove chiude il riquadro
document.addEventListener('pointerdown', (e) => {
  if (!markMenu.hidden && !markMenu.contains(e.target) && e.target !== markMore) markMenu.hidden = true;
}, true);

// --- Segni sulle parole trovate (vedi find.js) ---

// Porta in vista un riquadro dell'immagine: se è già ben visibile non si muove niente
function revealBox(box) {
  const c = canvas.getBoundingClientRect();
  const view = stage.getBoundingClientRect();
  const { crop, ratio } = state;
  let left = c.left + (box.x - crop.x) / ratio;
  const top = c.top + (box.y - crop.y) / ratio;
  const [w, h] = [box.w / ratio, box.h / ratio];
  if (left < view.left + 10 || left + w > view.right - 40) {
    const before = stage.scrollLeft;
    stage.scrollLeft += left + w / 2 - (view.left + view.width / 2);
    left -= stage.scrollLeft - before;
  }
  // Né fuori dalla vista né sotto la barra della ricerca, ovunque sia; sopra alla parola serve posto per «⋯»
  const bar = findArea();
  const clear = (y) => !bar || left + w + 40 < bar.left || left > bar.right + 6 || y + h + 6 < bar.top || y - 34 > bar.bottom;
  const good = (y) => y > view.top + 34 && y + h < view.bottom - 40 && clear(y);
  if (good(top) || (stage.scrollTop === 0 && top > view.top && top + h < view.bottom - 40 && clear(top))) return;
  // Dove finirebbe davvero la parola: ai capi dell'immagine non si può scorrere oltre
  const reached = (y) => top - (clamp(stage.scrollTop + top - y, 0, stage.scrollHeight - stage.clientHeight) - stage.scrollTop);
  const wishes = [view.top + (view.height - h) / 2];
  if (bar) wishes.push(bar.bottom + 50, bar.top - h - 20);
  const y = wishes.map(reached).find(good) ?? reached(wishes[0]);
  stage.scrollTop += top - y;
  if (!clear(y)) dodgeFind({ top: y, bottom: y + h });
}

// Il segno per un riquadro, con lo stile in uso. u: i pixel dell'immagine per pixel CSS
function foundMark(kind, box, u = state.unit) {
  const line = (state.style.width * u) / 2;
  const pads = {
    highlight: () => [u, 0], cover: () => [u, 0], rect: () => [u + line, u + line],
    ellipse: (b) => [b.w * 0.04 + 2 * u + line, b.h * 0.2 + line],
  };
  const [px, py] = pads[kind](box);
  const x = Math.floor(box.x - px);
  const y = Math.floor(box.y - py);
  return { ...createObject(kind, { x, y }), w: Math.ceil(box.x + box.w + px) - x, h: Math.ceil(box.y + box.h + py) - y };
}

// Un segno per ogni riquadro; all: restano scelti tutti insieme. Un solo Annulla li toglie. batch: messi in tutta la raccolta (vedi
// coverPage in document.js)
function markFound(kind, boxes, all, batch = undefined) {
  const marks = boxes.map((box) => ({ ...foundMark(kind, box), ...(batch && { batch }) }));
  state.objects.push(...marks);
  if (all) {
    setTool('select');
    selectMany(marks);
  }
  commit();
  requestRender();
  return marks.length;
}

// Una copia dei segni scelti, un po' scostata, che diventa la scelta
function duplicateChosen() {
  const list = chosen();
  if (!list.length) return;
  const offset = Math.max(1, Math.round(PASTE_OFFSET * state.ratio));
  const copies = list.map((o) => JSON.parse(JSON.stringify(o)));
  for (const copy of copies) {
    moveBy(copy, offset, offset);
    delete copy.batch; // una copia è un segno a sé: «Annulla tutto» non la toglie
    if (copy.type === 'step') copy.seq = nextStepSeq(state.objects);
    state.objects.push(copy);
  }
  selectMany(copies);
  commit();
}

// --- Ritaglio ---

// Tiene il ritaglio in corso dentro l'immagine
function clampCrop(pending, keepSize) {
  const c = state.crop;
  if (keepSize) {
    pending.x = clamp(pending.x, c.x, c.x + c.w - pending.w);
    pending.y = clamp(pending.y, c.y, c.y + c.h - pending.h);
    return;
  }
  const right = clamp(pending.x + pending.w, c.x, c.x + c.w);
  const bottom = clamp(pending.y + pending.h, c.y, c.y + c.h);
  pending.x = clamp(pending.x, c.x, c.x + c.w);
  pending.y = clamp(pending.y, c.y, c.y + c.h);
  pending.w = right - pending.x;
  pending.h = bottom - pending.y;
}

// Posiziona i pulsanti Applica / Annulla sotto l'angolo del ritaglio (o dentro, se non c'è spazio)
function updateCropActions() {
  const pending = state.pendingCrop;
  cropActions.hidden = !pending || Boolean(state.drag);
  if (cropActions.hidden) return;
  const { crop, ratio } = state;
  const right = (pending.x + pending.w - crop.x) / ratio;
  const bottom = (pending.y + pending.h - crop.y) / ratio;
  const height = cropActions.offsetHeight + 8;
  const fitsBelow = bottom + height <= crop.h / ratio;
  cropActions.style.left = `${Math.max(0, right - cropActions.offsetWidth)}px`;
  cropActions.style.top = `${fitsBelow ? bottom + 8 : bottom - height}px`;
}

function applyCrop() {
  const pending = state.pendingCrop;
  if (!pending) return;
  if (pending.w >= 2 && pending.h >= 2) {
    state.crop = { x: pending.x, y: pending.y, w: pending.w, h: pending.h };
  }
  setTool('select');
  refreshFind();
  resizeCanvas();
  commit();
}

function cancelCrop() {
  state.pendingCrop = null;
  updateCropActions();
  requestRender();
}

// --- Copia e incolla degli oggetti ---

const CLIP_TYPE = 'application/x-picantex';
const PASTE_OFFSET = 16; // scostamento di una copia incollata sopra l'originale, in pixel CSS
const MAX_COORDINATE = 100000;
const MAX_MEASURE = 2000;
const MAX_TEXT = 20000;
const MAX_POINTS = 50000;

// Campi di ogni tipo di oggetto. Negli appunti può aver scritto chiunque: un oggetto incollato
// si ricostruisce da questo elenco, un campo alla volta, e si scarta se un valore non torna.
const BOX = ['x', 'y', 'w', 'h'];
const SEGMENT = ['x1', 'y1', 'x2', 'y2', 'color', 'width'];
const OBJECT_FIELDS = {
  rect: [...BOX, 'color', 'width'],
  ellipse: [...BOX, 'color', 'width'],
  line: SEGMENT,
  arrow: SEGMENT,
  highlight: [...BOX, 'color'],
  cover: [...BOX, 'color'],
  blur: [...BOX, 'radius'],
  pixel: [...BOX, 'block'],
  text: ['x', 'y', 'text', 'color', 'size', 'bold', 'italic'],
  bubble: [...BOX, 'tx', 'ty', 'text', 'color', 'size', 'bold', 'italic'],
  step: ['x', 'y', 'color', 'size', 'level', 'style', 'label'],
  stroke: ['points', 'color', 'width', 'eraser'],
};
// Campi che una copia può non avere
const OPTIONAL_FIELDS = ['level', 'style', 'label'];
const STYLE_MEASURES = ['width', 'size', 'radius', 'block'];

// L'ultimo oggetto copiato (testo JSON) resta anche in memoria, condiviso tra le schede dell'editor
// aperte: serve alla voce «Incolla oggetto» del menu, che non può leggere gli appunti.
const clipChannel = new BroadcastChannel('clip');
let clip = null;
clipChannel.addEventListener('message', ({ data }) => {
  // Una scheda appena aperta chiede se c'è qualcosa di copiato: chi ce l'ha risponde
  if (data.ask) {
    if (clip) clipChannel.postMessage({ clip });
  } else {
    clip = data.clip;
    updateButtons();
  }
});
clipChannel.postMessage({ ask: true });

// Ultima copia o ultimo incolla: l'oggetto, il testo finito negli appunti e il punto dell'immagine
// su cui stava il puntatore
let lastPlaced = { objects: [], text: '', point: null };

// Punto dell'immagine sotto il puntatore, oppure null se il puntatore è altrove
function pointerInImage() {
  const p = pointer && toImage(pointer);
  return p && inRect(p, state.crop) ? p : null;
}

function copyObject(e) {
  const list = chosen();
  // Senza un oggetto selezionato, o dentro un campo di testo, copia e taglia restano quelli del browser
  if (!list.length || e.target.closest?.('input, textarea')) return;
  e.preventDefault();
  // Un segno solo come sempre (object); più segni insieme in un elenco (objects), nel loro ordine
  clip = JSON.stringify(list.length === 1 ? { unit: state.unit, object: list[0] } : { unit: state.unit, objects: list });
  e.clipboardData.setData(CLIP_TYPE, clip);
  clipChannel.postMessage({ clip });
  lastPlaced = { objects: list, text: clip, point: pointerInImage() };
  if (e.type === 'cut') deleteSelected();
  updateButtons();
  toast(t(e.type === 'cut' ? 'objectCut' : 'objectCopied'), 5000);
}

document.addEventListener('copy', copyObject);
document.addEventListener('cut', copyObject);

const MAX_CLIP_OBJECTS = 500;

// Oggetti contenuti nel testo copiato (uno o più), pronti per questa immagine; null se il testo non ne contiene di
// validi. Basta un oggetto che non torna per scartare tutto: negli appunti può aver scritto chiunque.
function readClip(text) {
  try {
    const { unit, object, objects } = JSON.parse(text);
    const list = objects ?? [object];
    if (!Array.isArray(list) || !list.length || list.length > MAX_CLIP_OBJECTS) return null;
    // Le misure seguono la scala della schermata: da una all'altra l'oggetto resta grande uguale a schermo
    return list.map((source) => rebuildObject(source, state.unit / unit));
  } catch {
    return null;
  }
}

function rebuildObject(source, scale, base = state.base) {
  const need = (ok) => {
    if (!ok) throw new Error('clip');
  };
  const measure = (value, min, max) => {
    need(typeof value === 'number' && value * scale >= min && value * scale <= max);
    return value * scale;
  };
  const coordinate = (value) => Math.round(measure(value, -MAX_COORDINATE, MAX_COORDINATE));

  need(Object.hasOwn(OBJECT_FIELDS, source.type) && scale > 0);
  const obj = { type: source.type };
  for (const name of OBJECT_FIELDS[source.type]) {
    const value = source[name];
    if (OPTIONAL_FIELDS.includes(name) && value === undefined) continue;
    if (name === 'level') {
      need(value === 1 || value === 2);
      obj.level = value;
    } else if (name === 'style') {
      need(STEP_STYLES.includes(value));
      obj.style = value;
    } else if (name === 'label') {
      need(typeof value === 'string' && value.length <= 12);
      obj.label = value;
    } else if (name === 'text') {
      need(typeof value === 'string' && value.length <= MAX_TEXT);
      obj.text = value;
    } else if (name === 'color') {
      obj.color = parseHex(String(value));
      need(obj.color);
    } else if (name === 'bold' || name === 'italic') {
      obj[name] = value === true;
    } else if (name === 'eraser') {
      if (value === true) obj.eraser = true;
    } else if (name === 'points') {
      need(Array.isArray(value) && value.length > 0 && value.length <= MAX_POINTS);
      obj.points = value.map(([x, y]) => [coordinate(x), coordinate(y)]);
    } else if (STYLE_MEASURES.includes(name)) {
      obj[name] = measure(value, 0.1, MAX_MEASURE);
    } else if (name === 'w' || name === 'h') {
      // Un oggetto non può essere più grande dell'immagine su cui arriva
      const side = name === 'w' ? base.width : base.height;
      obj[name] = Math.min(Math.round(measure(value, 0, MAX_COORDINATE)), side);
    } else {
      obj[name] = coordinate(value);
    }
  }
  return obj;
}

// Aggiunge all'immagine l'oggetto contenuto nel testo copiato; restituisce false se non ce n'è uno.
// at: punto in cui metterne il centro (dal menu è quello del click destro). Senza, vale il puntatore,
// se si è spostato dall'ultima copia o dall'ultimo incolla.
function pasteClip(text, at) {
  const list = readClip(text);
  if (!list) return false;
  setTool('select');
  for (const obj of list) if (obj.type === 'bubble') fitBubble(obj);
  const here = pointerInImage();
  const { objects: previous = [], point } = lastPlaced;
  const still = here && point && Math.hypot(here.x - point.x, here.y - point.y) < MIN_DRAG * state.ratio;
  const target = at || (still ? null : here);

  // Porta l'angolo in alto a sinistra degli oggetti nel punto indicato; più oggetti restano disposti fra loro come prima
  const moveTo = (x, y) => {
    const b = boundsOfMany(list);
    for (const obj of list) moveBy(obj, Math.round(x - b.x), Math.round(y - b.y));
  };
  const centerOn = (p) => {
    const b = boundsOfMany(list);
    moveTo(p.x - b.w / 2, p.y - b.h / 2);
  };

  if (target) {
    centerOn(target);
  } else {
    // Puntatore fermo: un'altra copia degli stessi oggetti parte dalla precedente, se c'è ancora;
    // negli altri casi da dov'erano gli originali
    if (text === lastPlaced.text && previous.length && previous.every((o) => state.objects.includes(o))) {
      const from = boundsOfMany(previous);
      moveTo(from.x, from.y);
    }
    // Dove non si vedrebbe non serve: va al centro della parte visibile
    const view = visibleArea(0);
    view.x += state.crop.x;
    view.y += state.crop.y;
    const b = boundsOfMany(list);
    if (!inRect({ x: b.x + b.w / 2, y: b.y + b.h / 2 }, view)) {
      centerOn({ x: view.x + view.w / 2, y: view.y + view.h / 2 });
    }
    // Poi si scosta finché nello stesso punto c'è già un altro oggetto, per non coprirlo
    const offset = Math.max(1, Math.round(PASTE_OFFSET * state.ratio));
    const sameCorner = (o) => {
      const a = boundsOf(o);
      const c = boundsOfMany(list);
      return Math.abs(a.x - c.x) < 1 && Math.abs(a.y - c.y) < 1;
    };
    while (state.objects.some(sameCorner)) for (const obj of list) moveBy(obj, offset, offset);
  }

  for (const obj of list) {
    // Un bollino incollato è l'ultimo messo: prende il numero dopo gli altri
    if (obj.type === 'step') obj.seq = nextStepSeq(state.objects);
    state.objects.push(obj);
  }
  selectMany(list);
  commit();
  lastPlaced = { objects: list, text, point: here };
  return true;
}

// --- Testo della pagina ---

// Insieme alla cattura arriva il testo che la pagina mostrava, parola per parola. Qui lo si porta
// sui pixel dell'immagine. Restano anche le parole finite fuori: servono a sapere dove si va a capo.
function placeWords(capture) {
  const { scale, words } = capture.text || {};
  if (!words) return [];
  // Di una selezione resta solo il rettangolo tracciato sulla pagina: le parole si spostano con lui
  const { rect, dpr = 1 } = capture;
  const dx = rect ? Math.max(0, Math.round(rect.x * dpr)) : 0;
  const dy = rect ? Math.max(0, Math.round(rect.y * dpr)) : 0;
  return words.map((word) => ({
    t: word.t, s: word.s, ...(word.head && { head: 1 }), // un titolo: vedi lonelyHeading in pdf.js
    x: word.x * scale - dx, y: word.y * scale - dy, w: word.w * scale, h: word.h * scale,
  }));
}

// I link come le parole: dalla pagina ai pixel dell'immagine, con l'indirizzo e il testo
function placeLinks(capture) {
  const { scale = 1, links } = capture.text || {};
  if (!Array.isArray(links)) return [];
  const { rect, dpr = 1 } = capture;
  const dx = rect ? Math.max(0, Math.round(rect.x * dpr)) : 0;
  const dy = rect ? Math.max(0, Math.round(rect.y * dpr)) : 0;
  return links.filter((link) => typeof link.href === 'string' && [link.x, link.y, link.w, link.h].every(Number.isFinite)).map((link) => ({
    href: link.href, t: typeof link.t === 'string' ? link.t : '',
    x: link.x * scale - dx, y: link.y * scale - dy, w: link.w * scale, h: link.h * scale,
  }));
}

// Forza di ciò che separa due parole: riga vuota, a capo, tabulazione, spazio, niente
const separatorRank = (sep) => (sep.includes('\n\n') ? 4 : sep.includes('\n') ? 3 : sep.includes('\t') ? 2 : sep ? 1 : 0);

const hiddenHere = () => hiddenWords(state);
const lookOfWords = () => lookOf(state);

// Dice se un riquadro ha già attorno (o sopra) un segno di quel tipo
function marksAround() {
  const bounds = {};
  const contains = (a, b) => a.x <= b.x + 1 && a.y <= b.y + 1 && a.x + a.w >= b.x + b.w - 1 && a.y + a.h >= b.y + b.h - 1;
  return (kind, box) => {
    bounds[kind] ||= boxesNear(state.objects.filter((o) => o.type === kind).map(boundsOf));
    return bounds[kind](box).some((one) => contains(one, box));
  };
}

// Testo delle parole che cadono nell'area, nell'ordine e con gli a capo che hanno nella pagina
function textIn(area) {
  const hidden = hiddenHere();
  let text = '';
  let pending = '';
  for (const word of state.text) {
    // Tra due parole prese vale il separatore più forte incontrato nel frattempo, anche su quelle saltate
    if (separatorRank(word.s) > separatorRank(pending)) pending = word.s;
    if (!inRect(centerOf(word), area) || hidden(word)) continue;
    text += (text ? pending : '') + word.t;
    pending = '';
  }
  return text;
}

// Area che si sta tracciando con lo strumento del testo, con evidenziate le parole che verranno copiate
function drawPicking(area) {
  const k = state.ratio;
  const hidden = hiddenHere();
  ctx.save();
  ctx.fillStyle = 'rgba(26, 115, 232, 0.3)';
  for (const word of state.text) {
    if (inRect(centerOf(word), area) && !hidden(word)) ctx.fillRect(word.x, word.y, word.w, word.h);
  }
  ctx.lineWidth = k;
  ctx.strokeStyle = '#1a73e8';
  ctx.setLineDash([5 * k, 4 * k]);
  ctx.strokeRect(area.x, area.y, area.w, area.h);
  ctx.restore();
}

const linksToExport = () => visibleLinks(state);
const wordsToExport = () => visibleWords(state);

async function copyPageText(area) {
  const text = textIn(area);
  if (!text) return toast(t('textNone'));
  try {
    await navigator.clipboard.writeText(text);
    // L'avviso mostra l'inizio di ciò che è stato copiato
    const preview = text.replace(/\s+/g, ' ');
    toast(t('textCopied', preview.length > 60 ? `${preview.slice(0, 60)}…` : preview), 5000);
  } catch (error) {
    toast(t('errorFailed', error.message), 7000);
  }
}

// --- Salvataggio ---

let busy = false;

async function withBusy(message, task) {
  if (busy || !state.base) return;
  busy = true;
  commitText();
  toast(message, 60000);
  try {
    await task();
  } catch (error) {
    console.error(error);
    toast(t('errorFailed', error.message), 7000);
  } finally {
    busy = false;
  }
}

// a4: i PDF su fogli A4, le immagini divise nei fogli A4 (un file ciascuno, in una cartella: vedi document.js).
// weight: { light, shrink } per il PDF («Ottimizza» com'è nel pannello); un PDF pesante, l'avviso propone di rifarlo
// più leggero (vedi weightNotice in export.js)
// area: «Solo ciò che vedi» (vedi seenPart): si salva solo quel pezzo, e l'immagine nell'editor non risulta salvata
// sheet: il foglio scelto ('a4', 'letter', 'legal'), o false per la misura originale
async function exportImage(sheet = false, weight = pdfWeight(), area = null, format = formatSelect.value) {
  // «Salva modificabile» (vedi più sotto): solo per l'immagine intera, in PNG alla misura originale o in PDF. Prima
  // l'avviso, con la password facoltativa; se così il file non può esserlo, prima lo si dice. «Annulla» non salva nulla.
  let editable = null;
  if (editableActive() && !area) {
    if (busy || !state.base) return undefined;
    commitText();
    let comes = editableAs(format, sheet);
    if (!comes) {
      const other = sheet ? 'pdf' : 'png';
      const answer = await askNotEditable(format, sheet, other);
      if (!answer) return undefined;
      comes = answer === 'editable';
      if (comes) format = other;
    }
    if (comes) {
      const answer = await askSaveEditable();
      if (!answer) return undefined;
      if (!answer.plain) editable = answer;
    }
  }
  if (sheet && format !== 'pdf' && !area) {
    if (busy || !state.base) return undefined;
    commitText();
    const snapshot = history.stack[history.index];
    return saveImageSheets(compose(state), state.unit, state.meta, format, () => {
      markSaved(snapshot);
      keptSomewhere = true;
    }, sheet, wordsToExport());
  }
  return withBusy(t('preparing'), async () => {
    const snapshot = history.stack[history.index];
    let image = compose(state);
    let words = format === 'pdf' ? wordsToExport() : undefined;
    let links = format === 'pdf' ? linksToExport() : [];
    if (area) {
      const part = document.createElement('canvas');
      part.width = area.w;
      part.height = area.h;
      // Il PDF ne rilegge i pixel a strisce: Chrome vuole saperlo quando la tela nasce
      part.getContext('2d', { willReadFrequently: true }).drawImage(image, area.x, area.y, area.w, area.h, 0, 0, area.w, area.h);
      image = part;
      words = words?.filter((word) => inRect(centerOf(word), area)).map((word) => ({ ...word, x: word.x - area.x, y: word.y - area.y }));
      links = links.filter((link) => inRect(centerOf(link), area)).map((link) => ({ ...link, x: link.x - area.x, y: link.y - area.y }));
    }
    // I link nel PDF (Radu, 20/12/2026; vedi links.js): cliccabili al loro posto e, se si vuole, elencati in fondo
    const after = format === 'pdf' && linkListOn() ? linkListImages([{ label: '', links }], linksOn()) : [];
    if (!linksOn()) links = [];
    const stamped = verify && stampOn;
    if (stamped) ({ canvas: image, words } = addStamp(image, state.meta, state.unit, words));
    // Il file modificabile porta l'originale intero (non ritagliato: il ritaglio si può ancora cambiare) e i segni
    // batch serve solo per «Annulla» nella ricerca: nel file legherebbe fra loro quelli coperti insieme
    const block = editable && await packEditable({
      base: state.base, unit: state.unit, crop: state.crop, objects: state.objects.map(({ batch, ...one }) => one), text: state.text, links: state.links, meta: state.meta,
    }, editable.password);
    const make = async (options) => {
      const made = await encode(image, format, state.unit, words, stamped ? pdfInfo(state.meta) : undefined,
        { ...options, a4: sheet, editable: format === 'pdf' ? block : null, links, after });
      const marked = stamped ? await embedStamp(made, format, state.meta) : made;
      return block && format === 'png' ? embedInPng(marked, block) : marked;
    };
    // Il PDF con il peso scelto nella tendina («Per email» può rifarlo con meno pixel); le immagini come sono
    const { blob, shrunk } = format === 'pdf' ? await weighedPdf(make, weight) : { blob: await make({}), shrunk: false };
    // Da qui in poi è aperta la finestra di salvataggio: l'avviso "preparo il file" non serve più
    hideToast();
    let fileName = buildFileName(format, verify ? state.meta.url : '');
    // «-modificabile» nel nome: si capisce a colpo d'occhio quali file portano l'originale
    if (block) fileName = fileName.replace(/(\.\w+)$/, `-${t('editableSuffix')}$1`);
    const name = await download(blob, fileName);
    const notice = name && format === 'pdf' && weightNotice(blob.size, weight, shrunk, (next) => exportImage(sheet, next, area, format));
    if (notice) toast(`${t('saved')} · ${fileSize(blob.size)} · ${notice.note}`, notice.action ? 30000 : 12000, notice.action);
    else toast(name ? `${t('saved')} · ${fileSize(blob.size)}` : t('saveCancelled'));
    // Un pezzo salvato non mette al sicuro l'immagine intera: le modifiche restano da salvare
    if (name && !area) markSaved(snapshot);
    if (name && !area) keptSomewhere = true;
    if (name) countSave();
    if (name && verify) showSavedFingerprint({ name, hash: await sha256(blob), captured: state.meta.captured, saved: Date.now() });
  });
}

// La scelta al salvataggio (1.10): con delle pagine nel documento, «Salva» chiede che cosa salvare. Solo
// l'immagine dell'editor (nel formato scelto accanto), tutto il documento in un PDF, oppure alcune pagine, da
// spuntare nel pannello: chi raccoglie molto può salvare intanto solo ciò che gli serve. Lì accanto «Ottimizza»
// per un PDF più leggero. Senza documento «Salva» salva l'immagine, come sempre.
function save() {
  if (busy || (!state.base && !pageCount())) return;
  // Senza raccolta «Salva» salva subito l'immagine, a meno che non si veda tutta: allora chiede, per offrire anche
  // «Solo ciò che vedi»
  if (!pageCount() && !seenPart()) return exportImage();
  if (dropdown?.menu === $('#save-menu')) return closeDropdown();
  drawSaveMenu();
  openDropdown($('#save-menu'), $('#topbar [data-action="save"]'));
  $('#save-menu [data-save]').focus();
  return undefined;
}

// La misura: «Originale» o «A4» (vedi pageLayout). Vale per tutte le voci: in A4 le immagini escono divise nei fogli
// A4 (tagliati fra le righe), i PDF su fogli A4. Cambiandola le righe sotto le voci si aggiornano subito.
$('#save-size').addEventListener('click', (e) => {
  const size = e.target.closest('[data-size]')?.dataset.size;
  if (!size) return;
  setPageLayout(size);
  showEditable();
  drawSaveMenu();
  nudgeSaveItems();
});

// Il peso del PDF: «Pieno», «Leggero», «Per email» (vedi pdfWeight in export.js)
$('#save-weight').addEventListener('click', (e) => {
  const weight = e.target.closest('[data-weight]')?.dataset.weight;
  if (!weight) return;
  setPdfWeight(weight);
  drawSaveMenu();
  nudgeSaveItems();
});

// Scelte misura o peso, le voci sopra fanno una pulsazione leggera: l'occhio torna lì, «adesso scegli che cosa
// salvare» (Radu, 2/12: dopo aver scelto, non si capiva come andare avanti)
function nudgeSaveItems() {
  const items = $('#save-items');
  items.classList.remove('nudge');
  void items.offsetWidth; // ricomincia l'animazione anche se era appena partita
  items.classList.add('nudge');
}

function drawSaveMenu() {
  const count = pageCount();
  // Ogni voce dice che cosa salva e, sotto, che cosa esce: l'utente non deve mai chiedersi «cosa sto salvando?».
  // Il formato scelto accanto decide se esce un PDF o delle immagini (una per immagine della raccolta, o una per
  // foglio A4 se nel pannello la misura delle pagine è A4). Le parole: «cattura» è quello che si è catturato,
  // «parte» un suo pezzo quando è troppo lunga, «immagine» ogni elemento della raccolta, «pagina» solo A4 e PDF.
  showEditable(); // la misura può essere cambiata in un'altra scheda
  const format = formatSelect.value;
  const pdf = format === 'pdf';
  const name = formatSelect.selectedOptions[0].textContent;
  const sheet = sheetLayout();
  const number = (n) => n.toLocaleString(document.documentElement.lang || undefined);
  // Editor vuoto (la raccolta aperta dal menu dell'icona): si salva solo dalla raccolta
  const single = !state.base ? '' : pdf ? t('resultPdf') : sheet ? t('resultA4', name, SHEET_NAMES[sheet]) : t('resultFile', name, number(state.crop.w), number(state.crop.h));
  const several = (n) => (pdf ? t('resultPdf') : sheet ? t('resultA4', name, SHEET_NAMES[sheet]) : t('resultFiles', n, name));
  const parts = partsOf(state.meta.docPage);
  const items = [];
  if (parts) {
    const index = parts.findIndex((page) => page.id === state.meta.docPage) + 1;
    items.push({ save: 'capture', icon: 'capture', label: t('saveWholeCapture', parts.length), result: several(parts.length) });
    items.push({ save: 'image', icon: 'image', label: t('saveOpenPart', index, parts.length), result: single });
  } else if (state.base) {
    items.push({ save: 'image', icon: 'image', label: t('saveThisImage'), result: single });
  }
  // Solo la parte dell'immagine che si vede adesso nell'area di lavoro, con i suoi segni (Radu, 6/12: salvare al volo un
  // pezzo di una cattura lunga senza ritagliare, salvare e tornare indietro con Ctrl+Z). Solo se se ne vede una parte (vedi seenPart).
  saveMenuArea = seenPart();
  if (saveMenuArea) {
    items.push({
      save: 'visible', icon: 'visible', label: t('saveVisible'),
      result: pdf ? t('resultPdf') : t('resultFile', name, number(saveMenuArea.w), number(saveMenuArea.h)),
    });
  }
  // «Tutta la raccolta» solo se c'è qualcosa oltre alla cattura aperta (altrimenti sarebbe la stessa cosa)
  if (count && (!parts || count > parts.length)) {
    items.push({ save: 'document', icon: 'collection', label: count === 1 ? t('saveWholeCollectionOne') : t('saveWholeCollection', count), result: several(count) });
  }
  if (count) items.push({ save: 'choose', icon: 'choose', label: t('saveChooseImages'), result: '' });
  // Con «Salva modificabile» acceso, anche se il file lo sarà: prima del clic, e non dopo (Radu, 30/12/2026)
  if (editableActive()) {
    for (const item of items) {
      const note = t(item.save === 'image' && editableFits() ? 'resultEditable' : 'resultNotEditable');
      item.result = item.result ? `${item.result}\n${note}` : note;
    }
  }
  $('#save-items').replaceChildren(...items.map((item) => outputButton(item, 'save')));
  for (const button of document.querySelectorAll('#save-size [data-size]')) {
    button.setAttribute('aria-pressed', String(button.dataset.size === pageLayout()));
  }
  $('#save-weight').hidden = !pdf;
  for (const button of document.querySelectorAll('#save-weight [data-weight]')) {
    button.setAttribute('aria-pressed', String(button.dataset.weight === pdfWeight()));
  }
}

// La parte che si vede (vedi drawSaveMenu), misurata quando il menu si apre
let saveMenuArea = null;

// La parte dell'immagine che si vede adesso nell'area di lavoro, in pixel dell'immagine ritagliata (come compose);
// null se si vede tutta o quasi, perché allora «Solo ciò che vedi» sarebbe (quasi) uguale a «Questa immagine»
function seenPart() {
  if (!state.base || $('#canvas-wrap').hidden) return null;
  const box = canvas.getBoundingClientRect();
  const view = stage.getBoundingClientRect();
  const left = Math.max(box.left, view.left + stage.clientLeft);
  const top = Math.max(box.top, view.top + stage.clientTop);
  const right = Math.min(box.right, view.left + stage.clientLeft + stage.clientWidth);
  const bottom = Math.min(box.bottom, view.top + stage.clientTop + stage.clientHeight);
  if (right - left < 1 || bottom - top < 1 || !box.width) return null;
  const k = canvas.width / box.width;
  const x = clamp(Math.floor((left - box.left) * k), 0, canvas.width - 1);
  const y = clamp(Math.floor((top - box.top) * k), 0, canvas.height - 1);
  const w = Math.min(canvas.width - x, Math.ceil((right - left) * k));
  const h = Math.min(canvas.height - y, Math.ceil((bottom - top) * k));
  // Solo se se ne vede davvero una parte: con lo zoom «Larghezza» anche una schermata semplice resta spesso fuori di
  // qualche pixel in fondo, e «Salva» chiederebbe quasi sempre. Sotto l'80% dell'immagine (una cattura lunga, un
  // dettaglio ingrandito) la voce ha senso; sopra, si salva l'immagine intera come prima.
  if (w * h >= canvas.width * canvas.height * 0.8) return null;
  return { x, y, w, h };
}

const OUTPUT_ICONS = {
  image: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 16l5-5 4 4 2-2 5 5"/>',
  visible: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3 2.5"/><rect x="7" y="8" width="10" height="8" rx="1"/>',
  capture: '<rect x="6" y="2.5" width="12" height="19" rx="1.5"/><path d="M6 9h12M6 15h12"/>',
  collection: '<path d="M4 8h7l3 3v10H4zM11 8v3h3"/><path d="M7 8V5h8l3 3v10h-4"/><path d="M10 5V2h8l3 3v10h-3"/>',
  choose: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
};

// Una voce delle tendine di Salva e di Stampa: che cosa, e sotto, se serve, che cosa esce
function outputButton(item, kind, icons = OUTPUT_ICONS) {
  const button = document.createElement('button');
  button.dataset[kind] = item[kind];
  button.innerHTML = `<svg viewBox="0 0 24 24">${icons[item.icon]}</svg><span class="what"><b></b><small></small></span>`;
  button.querySelector('b').textContent = item.label;
  button.querySelector('small').textContent = item.result || '';
  button.querySelector('small').hidden = !item.result;
  return button;
}

$('#save-menu').addEventListener('click', (e) => {
  const choice = e.target.closest('[data-save]')?.dataset.save;
  if (!choice) return;
  closeDropdown();
  const format = formatSelect.value;
  commitText();
  if (choice === 'image') exportImage(sheetLayout());
  else if (choice === 'visible') exportImage(format === 'pdf' && sheetLayout(), pdfWeight(), saveMenuArea);
  else if (choice === 'capture') saveCaptureParts(state.meta.docPage, format);
  else if (choice === 'document') {
    if (format === 'pdf') saveDocumentPdf();
    else saveDocumentImages(format);
  } else if (choice === 'choose') choosePages(state.meta.docPage, format);
});

// --- «Salva modificabile» (Radu, 20/12/2026; vedi editable.js) ---
// Spento di serie: si accende con il pulsante del foglio e della matita, accanto a Salva (Radu, 20/12: non nella tendina
// della verifica, che farebbe pensare a una cosa per verificare il file). Accendendolo, un avviso dice che cosa finisce nel file e
// chiede per quanto: solo questa cattura (questa scheda, finché resta su questa immagine) o fino alla chiusura di Chrome
// (chrome.storage.session, che Chrome svuota quando si chiude). A ogni salvataggio di nuovo l'avviso, con la password
// facoltativa (vedi askSaveEditable). La password non si conserva da nessuna parte.
let editableHere = false;
let editableSession = false;
const editableButton = $('[data-action="editable-toggle"]');
const editableActive = () => editableHere || editableSession;
// Il file esce davvero modificabile: in PDF, o in PNG alla misura originale
const editableAs = (format, sheet) => format === 'pdf' || (format === 'png' && !sheet);
const editableFits = () => editableAs(formatSelect.value, sheetLayout());

// L'interruttore e la matitina su Salva dicono se il prossimo file porta l'originale: azzurro vivo solo se è acceso e il file esce
// davvero modificabile, se no azzurro spento (Radu, 29/12/2026)
function showEditable() {
  const comes = editableActive() && editableFits();
  editableButton.classList.toggle('active', editableActive());
  editableButton.classList.toggle('idle', editableActive() && !comes);
  editableButton.setAttribute('aria-pressed', String(editableActive()));
  editableButton.title = t(editableActive() && !comes ? 'editableIdle' : 'editableButton');
  $('#topbar [data-action="save"]').classList.toggle('editable', comes);
}
// Fino alla 1.13 «Non mostrare più» restava per sempre, e con l'avviso spariva la password: quella scelta si dimentica
chrome.storage.local.remove('editableNoWarn').catch(() => {});
chrome.storage.session.get('editableSession').then(({ editableSession: on }) => {
  editableSession = on === true;
  showEditable();
}, () => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes.editableSession) return;
  editableSession = changes.editableSession.newValue === true;
  showEditable();
});

// Il pulsante (vedi actions): acceso, un clic lo spegne subito; spento, un clic chiede prima (vedi askEnableEditable)
async function toggleEditable() {
  if (editableActive()) {
    editableHere = false;
    editableSession = false;
    await chrome.storage.session.remove('editableSession').catch(() => {});
    return showEditable();
  }
  closeDropdown();
  const scope = await askEnableEditable();
  if (scope === 'session') {
    editableSession = true;
    await chrome.storage.session.set({ editableSession: true }).catch(() => {});
  } else if (scope === 'capture') {
    editableHere = true;
  }
  return showEditable();
}

// Una domanda nella finestra #ask. parts: i pezzi sotto il titolo; buttons: [{ label, value, accent }]. check(value) può
// trattenere la finestra restituendo false (una password che non torna). Restituisce il valore del pulsante premuto, null con Esc.
// Invio nel campo di una password vale come il pulsante acceso.
function askDialog({ title, parts, buttons, check = () => true }) {
  const dialog = $('#ask');
  const heading = document.createElement('h2');
  heading.textContent = title;
  const row = document.createElement('div');
  row.className = 'buttons';
  dialog.replaceChildren(heading, ...parts, row);
  return new Promise((resolve) => {
    for (const { label, value, accent } of buttons) {
      const button = document.createElement('button');
      button.className = accent ? 'btn accent' : 'btn';
      button.textContent = label;
      button.dataset.value = value ?? '';
      button.addEventListener('click', async () => {
        if (!(await check(value))) return;
        dialog.close();
        resolve(value);
      });
      row.append(button);
    }
    dialog.oncancel = () => resolve(null);
    dialog.onkeydown = (event) => {
      if (event.key !== 'Enter' || event.target.type !== 'password') return;
      event.preventDefault();
      row.querySelector('.accent').click();
    };
    dialog.showModal();
  });
}

const paragraph = (text, className = '') => {
  const p = document.createElement('p');
  p.textContent = text;
  if (className) p.className = className;
  return p;
};
function choiceLine(type, label, { name = '', value = '', checked = false } = {}) {
  const line = document.createElement('label');
  line.className = 'choice-line';
  const input = document.createElement('input');
  Object.assign(input, { type, name, value, checked });
  line.append(input, document.createTextNode(label));
  return { line, input };
}
function passwordField(label) {
  const input = document.createElement('input');
  Object.assign(input, { type: 'password', placeholder: label, autocomplete: 'new-password' });
  input.setAttribute('aria-label', label);
  return input;
}

// Accendendo l'interruttore: 'capture', 'session', oppure null se si annulla
async function askEnableEditable() {
  const capture = choiceLine('radio', t('editableScopeCapture'), { name: 'editable-scope', value: 'capture', checked: true });
  const session = choiceLine('radio', t('editableScopeSession'), { name: 'editable-scope', value: 'session' });
  const answer = await askDialog({
    title: t('editableAskTitle'),
    parts: [paragraph(t('editableWarning')), paragraph(t('editableWeight'), 'note'), capture.line, session.line],
    buttons: [{ label: t('editableCancel'), value: null }, { label: t('editableEnable'), value: 'on', accent: true }],
  });
  if (answer !== 'on') return null;
  return session.input.checked ? 'session' : 'capture';
}

// Il file modificabile porterebbe con sé qualcosa che nell'immagine non si vede: sotto coperture, sfocature, pixel e gomma, o
// fuori dal ritaglio. Un fumetto o un bollino contano solo se sotto c'è una parola (Brace, 30/12/2026): se no l'avviso uscirebbe
// a ogni bollino. In un'immagine senza testo conosciuto (una foto, un file aperto dal computer) non lo si può sapere.
const HIDING = ['cover', 'blur', 'pixel'];
const hidesParts = () => cropped() || state.objects.some((obj) => HIDING.includes(obj.type) || obj.eraser) || wordUnderNote(state);

// Prima di ogni salvataggio modificabile: { password } (vuota se non c'è), { plain: true } per salvarlo non modificabile, oppure
// null se si annulla. Se qualcosa è nascosto si chiede sempre, e la scelta proposta è «Non modificabile» (Radu, 29/12/2026). Se no
// c'è «Non mostrare più», che vale fino alla chiusura di Chrome e solo senza password: quella va scritta ogni volta.
async function askSaveEditable() {
  const hides = hidesParts();
  const { editableNoWarn } = await chrome.storage.session.get('editableNoWarn').catch(() => ({}));
  if (editableNoWarn === true && !hides && !state.meta.locked) return { password: '' };
  // Un file riaperto con la sua password: la si propone di nuovo, se no uscirebbe senza
  const protect = choiceLine('checkbox', t('editablePassword'), { checked: state.meta.locked === true });
  const box = document.createElement('div');
  box.className = 'passwords';
  const first = passwordField(t('editablePasswordField'));
  const again = passwordField(t('editablePasswordAgain'));
  const error = paragraph('', 'error');
  box.append(paragraph(t('editablePasswordWhat'), 'note'), first, again, paragraph(t('editablePasswordLost'), 'note'), error);
  const noMore = choiceLine('checkbox', t('editableNoMore'));
  const asking = askDialog({
    title: t('editableAskTitle'),
    parts: [paragraph(t(hides ? 'editableHides' : 'editableWarning')), protect.line, box, paragraph(t('editableWeight'), 'note'), ...(hides ? [] : [noMore.line])],
    buttons: [
      { label: t('editableCancel'), value: null },
      ...(hides
        ? [{ label: t('editableYes'), value: 'save' }, { label: t('editableNo'), value: 'plain', accent: true }]
        : [{ label: t('editableSave'), value: 'save', accent: true }]),
    ],
    check: (value) => {
      if (value !== 'save' || !protect.input.checked) return true;
      if (!first.value) error.textContent = t('editablePasswordEmpty');
      else if (first.value !== again.value) error.textContent = t('editablePasswordMismatch');
      else return true;
      return false;
    },
  });
  // Con la password la scelta proposta è «Modificabile», e l'altra dice che la password non ci sarà
  const showProtect = () => {
    const on = protect.input.checked;
    box.hidden = !on;
    error.textContent = '';
    noMore.line.hidden = on;
    if (on) noMore.input.checked = false;
    const plain = $('#ask [data-value="plain"]');
    if (!plain) return;
    plain.textContent = t(on ? 'editableNoPlain' : 'editableNo');
    plain.classList.toggle('accent', !on);
    $('#ask [data-value="save"]').classList.toggle('accent', on);
  };
  protect.input.addEventListener('change', () => {
    showProtect();
    if (protect.input.checked) first.focus();
  });
  showProtect();
  const answer = await asking;
  if (answer === 'plain') return { plain: true };
  if (answer !== 'save') return null;
  if (noMore.input.checked) await chrome.storage.session.set({ editableNoWarn: true }).catch(() => {});
  return { password: protect.input.checked ? first.value : '' };
}

// Con «Salva modificabile» acceso, un'immagine che così non può esserlo (un JPEG, un PNG in fogli): lo si dice prima di salvare, e
// si propone il formato che lo può; se qualcosa è nascosto, si propone invece di salvarla com'è: il file modificabile lo porterebbe
// con sé (vedi hidesParts). 'plain' per salvarla com'è, 'editable' per quel formato, null se si annulla
function askNotEditable(format, sheet, other) {
  const name = format.toUpperCase();
  const hides = hidesParts();
  return askDialog({
    title: t('editableNotTitle'),
    parts: [paragraph(format === 'jpeg' ? t('editableNotJpeg') : t('editableNotSheets', name, SHEET_NAMES[sheet]))],
    buttons: [
      { label: t('editableCancel'), value: null },
      { label: t('editableSaveAs', name), value: 'plain', accent: hides },
      { label: t('editableSaveAsEditable', other.toUpperCase()), value: 'editable', accent: !hides },
    ],
  });
}

// --- L'immagine aperta nella raccolta (vedi addToDocument in document.js) ---

// Senza segni né ritaglio l'immagine è già l'originale: non c'è altro da tenere
const cropped = ({ crop, base } = state) => crop.x !== 0 || crop.y !== 0 || crop.w !== base.width || crop.h !== base.height;
const hasMarks = () => Boolean(state.base) && (state.objects.length > 0 || cropped());

// L'originale, per metterlo nella raccolta: i segni vanno a parte
async function originalImage() {
  const { base, unit, text, links, meta } = state;
  return {
    blob: await encode(base, 'png'), width: base.width, height: base.height, unit, words: text, links,
    title: meta.title, url: meta.url, from: meta.from, captured: meta.captured, ads: meta.ads, locked: meta.locked, turned: meta.turned,
  };
}

// Un file modificabile da riaprire: con la password, se ce l'ha. Dà ciò che c'è dentro; null se lo si vuole (o si può) aprire
// solo come un'immagine qualsiasi; false se si annulla, anche con Esc: allora il file non si apre. La finestra dice quale file è: se ne possono aggiungere diversi insieme
async function unlockEditable(name, found) {
  if (!found.header.encrypted) return openEditable(found).catch(() => null);
  let opened = null;
  const field = passwordField(t('editablePasswordField'));
  const error = paragraph('', 'error');
  const answer = await askDialog({
    title: t('editableLockedTitle'),
    parts: [...(name ? [paragraph(name, 'file')] : []), paragraph(t('editableLocked')), field, error],
    buttons: [{ label: t('editableCancel'), value: null }, { label: t('editableOpenPlain'), value: 'plain' }, { label: t('editableOpen'), value: 'open', accent: true }],
    check: async (value) => {
      if (value !== 'open') return true;
      try {
        opened = await openEditable(found, field.value);
        return true;
      } catch {
        error.textContent = t('editableWrongPassword');
        field.select();
        return false;
      }
    },
  });
  return answer === null ? false : opened;
}

// Ciò che un file modificabile dice della sua immagine. Il file può venire da chiunque: passa solo ciò che ha la forma giusta.
// locked: aveva una password (vedi askSaveEditable)
function editableDetails(d, name, found) {
  const meta = d.meta || {};
  const placed = (list, most) => (Array.isArray(list) ? list.filter((one) => one && [one.x, one.y, one.w, one.h].every(Number.isFinite)).slice(0, most) : []);
  return {
    captured: Number.isFinite(meta.captured) ? meta.captured : undefined, ads: Number.isFinite(meta.ads) ? meta.ads : undefined,
    title: typeof meta.title === 'string' && meta.title ? meta.title : name, url: typeof meta.url === 'string' ? meta.url : '',
    unit: Number.isFinite(d.unit) && d.unit > 0 ? d.unit : 1,
    words: placed(d.text, 50000).filter((word) => typeof word.t === 'string'),
    links: placed(d.links, 5000).filter((link) => typeof link.href === 'string'),
    locked: Boolean(found.header.encrypted), turned: meta.turned === true || undefined,
  };
}

async function openEditableFile(blob, name, found, from, id) {
  const opened = await unlockEditable(name, found);
  if (opened === false) return leaveClosed(id);
  if (!opened) return openPlain(blob, name, from, id);
  const { description: d, original } = opened;
  const { unit, words, links, ...rest } = editableDetails(d, name, found);
  await purgeOldCaptures();
  await saveCapture({
    ...rest, id, created: Date.now(), mode: 'image', from, dpr: unit, frames: [{ blob: original, y: 0 }],
    text: { scale: 1, words, links }, editable: { objects: d.objects, crop: d.crop },
  });
  const url = `editor.html?id=${id}`;
  if (!state.base) return location.replace(url + location.hash);
  const tab = await chrome.tabs.getCurrent();
  return chrome.tabs.create({ url, index: tab.index + 1, openerTabId: tab.id });
}

// Annullata la password, l'editor resta com'era, e se ne va subito la copia di passaggio arrivata dalla pagina dei PDF (vedi init)
async function leaveClosed(id) {
  const params = new URLSearchParams(location.search);
  if (params.has('src')) hideToast(); // «Riprendo l'immagine…» (vedi openFromTab)
  if (!params.has('file')) return;
  await deleteCapture(id);
  window.history.replaceState(null, '', location.pathname);
}

// Lo stesso per un file aggiunto alla raccolta (vedi addFiles in document.js): una funzione che dà { image, page, marks }, con i
// segni ancora da cambiare; null se non è un file modificabile, o se lo si vuole solo come immagine; false se si annulla. L'immagine si disegna solo
// quando tocca a lei: molte catture lunghe insieme riempirebbero la memoria
async function editablePage(file, from) {
  const found = await findEditable(file).catch(() => null);
  const opened = found && await unlockEditable(file.name, found);
  return opened && (() => drawEditable(file, from, found, opened));
}

// null se l'originale non si lascia aprire
async function drawEditable(file, from, found, opened) {
  const bitmap = await createImageBitmap(opened.original).catch(() => null);
  if (!bitmap) return null;
  const image = document.createElement('canvas');
  image.width = bitmap.width;
  image.height = bitmap.height;
  image.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  const { captured = Date.now(), ...rest } = editableDetails(opened.description, file.name, found);
  const marks = cleanMarks(opened.description, image);
  return {
    image, marks,
    page: { ...rest, captured, from, blob: opened.original, width: image.width, height: image.height },
  };
}

// I segni e il ritaglio di un file modificabile. Il file può venire da chiunque: ogni segno si ricostruisce un campo
// alla volta, come uno incollato (vedi rebuildObject), e quello che non torna resta fuori.
function cleanMarks({ objects, crop }, base) {
  const list = [];
  for (const source of Array.isArray(objects) ? objects.slice(0, 5000) : []) {
    try {
      const obj = rebuildObject(source, 1, base);
      if (obj.type === 'step' && Number.isFinite(source.seq)) obj.seq = source.seq;
      if (typeof source.batch === 'string' && source.batch.length <= 40) obj.batch = source.batch; // vedi coverPage in document.js
      if (obj.type === 'bubble') fitBubble(obj);
      list.push(obj);
    } catch {
      // un segno che non si riconosce si lascia fuori
    }
  }
  const { width, height } = base;
  const fits = crop && [crop.x, crop.y, crop.w, crop.h].every(Number.isFinite) && crop.w >= 1 && crop.h >= 1
    && crop.x >= 0 && crop.y >= 0 && crop.x + crop.w <= width && crop.y + crop.h <= height;
  return { objects: list, crop: fits ? { x: crop.x, y: crop.y, w: crop.w, h: crop.h } : { x: 0, y: 0, w: width, h: height } };
}
const restoreEditable = (editable) => Object.assign(state, cleanMarks(editable, state.base));

// --- Strumenti di verifica (vedi verify.js) ---
// Si accendono dalla tendina dello scudo, accanto a «Salva»: dopo ogni salvataggio, nella stessa
// tendina compare l'impronta del file, e il timbro aggiunge sotto l'immagine l'indirizzo e l'ora della
// cattura. Il timbro parte acceso e vale per i salvataggi di questa scheda, compreso il PDF del documento.

let verify = false;
let stampOn = true;

function showVerify(on) {
  verify = on;
  $('[data-action="verify-menu"]').classList.toggle('on', on);
  $('#verify-on').checked = on;
  $('#stamp-on').checked = stampOn;
  $('#stamp-on').disabled = !on;
  if (!on) $('#fingerprint').hidden = true;
}

$('#verify-on').addEventListener('change', () => {
  showVerify($('#verify-on').checked);
  chrome.storage.local.set({ verify });
});
$('#stamp-on').addEventListener('change', () => {
  stampOn = $('#stamp-on').checked;
});

// Dopo un salvataggio l'impronta si vede subito: la tendina si apre da sola
function showSavedFingerprint(details) {
  renderFingerprint($('#fingerprint'), details);
  openDropdown($('#verify-menu'), $('[data-action="verify-menu"]'));
}

watchVerify(showVerify);
setupHints();

// --- Tendine e finestrelle ---
// «Apri» e la verifica scendono dalla barra in alto; i colori si aprono accanto agli strumenti. Ne resta
// aperta una sola, e si chiude cliccando altrove o con Esc.

let dropdown = null; // { menu, anchor }

// place: 'below' sotto il pulsante, 'side' attaccata a destra della colonna degli strumenti
function openDropdown(menu, anchor, place = 'below') {
  closeDropdown();
  menu.hidden = false;
  const box = anchor.getBoundingClientRect();
  if (place === 'side') {
    menu.style.left = `${$('#toolbar').getBoundingClientRect().right}px`;
    menu.style.top = `${clamp(box.bottom - menu.offsetHeight, 8, window.innerHeight - menu.offsetHeight - 8)}px`;
  } else {
    menu.style.left = `${clamp(box.left, 8, window.innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${box.bottom + 4}px`;
  }
  anchor.classList.add('open');
  dropdown = { menu, anchor };
}

function closeDropdown() {
  if (!dropdown) return;
  dropdown.menu.hidden = true;
  dropdown.anchor.classList.remove('open');
  dropdown = null;
}

function toggleDropdown(menu, anchor, place) {
  if (dropdown?.menu === menu) closeDropdown();
  else openDropdown(menu, anchor, place);
}

// --- Il formato (Radu, 20/12/2026) ---
// Un pulsante con la tendina di Picantex al posto di quella di Chrome, che non ha sottomenu: PNG, JPEG, PDF e, sotto PDF,
// i link. La scelta vera resta in #format (nascosta), che il resto dell'editor legge come prima. Le due scelte dei link
// sono comodità dell'interfaccia, ricordate in questa pagina: «Link cliccabili» acceso di serie, «Elenco dei link in
// fondo» spento. Un pallino su «PDF» quando almeno una è accesa.

function showFormat() {
  const format = formatSelect.value;
  $('#format-label').textContent = formatSelect.selectedOptions[0].textContent;
  $('#format-dot').hidden = !(format === 'pdf' && (linksOn() || linkListOn()));
  for (const button of document.querySelectorAll('#format-menu [data-format]')) {
    button.setAttribute('aria-checked', String(button.dataset.format === format));
  }
  $('#pdf-links').checked = linksOn();
  $('#pdf-link-list').checked = linkListOn();
  $('#format-menu .pdf-options').classList.toggle('off', format !== 'pdf');
  showEditable();
}

$('#format-menu').addEventListener('click', (e) => {
  const format = e.target.closest('[data-format]')?.dataset.format;
  if (!format) return;
  formatSelect.value = format;
  formatSelect.dispatchEvent(new Event('change'));
  closeDropdown();
});
formatSelect.addEventListener('change', showFormat);
$('#pdf-links').addEventListener('change', () => {
  localStorage.setItem('pdfLinks', $('#pdf-links').checked ? 'on' : 'off');
  showFormat();
});
$('#pdf-link-list').addEventListener('change', () => {
  localStorage.setItem('pdfLinkList', $('#pdf-link-list').checked ? 'on' : 'off');
  showFormat();
});

function toggleOpenMenu() {
  // Accanto al documento, quante pagine contiene già (lo stesso numero del suo pulsante)
  $('#open-doc-count').textContent = $('#doc-count').textContent;
  toggleDropdown($('#open-menu'), $('[data-action="open-menu"]'));
}

// --- Tendine degli strumenti ---
// Gli strumenti che hanno opzioni (un triangolino nell'angolo lo segnala) le mostrano in una tendina che
// scivola fuori accanto al loro pulsante: si apre scegliendo lo strumento, si ritira appena si comincia a
// disegnare e si riapre cliccando di nuovo lo strumento. Un segno selezionato mostra le sue accanto al
// pulsante del suo strumento, e così il testo mentre lo si scrive. Il colore ha la sua tendina, dal cerchio
// in fondo agli strumenti.

const toolOptions = $('#tool-options');
const WIDTH_TYPES = ['rect', 'ellipse', 'line', 'arrow', 'pen', 'blur', 'pixel', 'eraser'];
const OPTION_TOOLS = [...WIDTH_TYPES, ...TEXT_TYPES, 'step'];
const WIDTH_LABELS = { blur: 'propsStrength', pixel: 'propsStrength', eraser: 'propsSize' };
let toolFlyout = false; // la tendina dello strumento in uso è aperta
// Aperti i «⋯», la tendina si ritira: avrebbe le stesse opzioni (Radu, 28/12/2026). Torna con un clic sull'immagine o su
// uno strumento (vedi pressTool), non da sola: né cambiando colore dal riquadro né chiudendolo
let flyoutAway = false;
function retireFlyout() {
  flyoutAway = true;
  toolFlyout = false;
  syncFlyout();
}

for (const tool of OPTION_TOOLS) $(`#toolbar [data-tool="${tool}"]`).classList.add('has-options');

// Lo strumento che fa un segno: i tratti sono della penna o della gomma
const toolOf = (obj) => (obj.type === 'stroke' ? (obj.eraser ? 'eraser' : 'pen') : obj.type);

// Di quale strumento mostrare le opzioni, oppure null
function flyoutTool() {
  const { editing, selected, tool } = state;
  if (editing) return toolOf(editing);
  if (flyoutAway) return null;
  if (selected && tool === 'select') return toolOf(selected);
  // Il testo appena scritto, con il suo strumento ancora in mano: scegliendone la grandezza il campo
  // perde il fuoco e la scrittura si chiude, ma la tendina deve restare
  if (selected && TEXT_TYPES.includes(selected.type) && selected.type === tool) return tool;
  return toolFlyout ? tool : null;
}

// Il segno scelto con la freccia accende il pulsante del suo strumento, più leggero di quello in uso (Radu, 28/12/2026)
let lampOff = false; // spento con un clic: il segno resta scelto
const lampTool = () => (state.tool === 'select' && state.selected && !lampOff ? toolOf(state.selected) : null);

// I pulsanti degli strumenti sono interruttori: se la tendina si vede il clic chiude tutto e torna la freccia, se non si
// vede la apre. Il campo di un testo si chiude già premendo, e la tendina con lui: vale quella che si vedeva prima
let pressed = null;
$('#toolbar').addEventListener('pointerdown', () => { pressed = toolOptions.hidden ? null : flyoutTool(); }, true);

function pressTool(tool, byPointer) {
  if (tool === 'select' || tool === 'picker') return setTool(tool, true);
  const shown = byPointer ? pressed : toolOptions.hidden ? null : flyoutTool();
  const inHand = tool === state.tool;
  const lit = inHand || tool === lampTool();
  if (lit && (shown === tool || !OPTION_TOOLS.includes(tool))) {
    setTool('select');
    lampOff = true;
    return retireFlyout();
  }
  if (inHand || !lit) return setTool(tool, true);
  // Acceso dal segno, con la tendina ritirata dai «⋯»: torna la tendina, la freccia resta
  flyoutAway = false;
  return syncFlyout();
}

function syncFlyout() {
  const lamp = lampTool();
  for (const button of document.querySelectorAll('#toolbar [data-tool]')) button.classList.toggle('lit', button.dataset.tool === lamp);
  // Il cerchio dei colori mostra il colore di ciò che si disegna ora
  $('#color-button .dot').style.background = state.style[colorSlot(state.editing || state.selected)];
  const tool = flyoutTool();
  if (!OPTION_TOOLS.includes(tool)) {
    toolOptions.hidden = true;
    return;
  }
  const shown = { width: WIDTH_TYPES.includes(tool), font: TEXT_TYPES.includes(tool) || tool === 'step', step: tool === 'step' };
  for (const section of toolOptions.querySelectorAll('[data-prop]')) section.hidden = !shown[section.dataset.prop];
  toolOptions.querySelector('.styles').hidden = !TEXT_TYPES.includes(tool);
  $('#width-label').textContent = t(WIDTH_LABELS[tool] || 'propsWidth');
  $('#eraser-hint').hidden = tool !== 'eraser';
  toolOptions.hidden = false;
  // Accanto al pulsante dello strumento, attaccata alla colonna
  const button = $(`#toolbar [data-tool="${tool}"]`).getBoundingClientRect();
  toolOptions.style.left = `${$('#toolbar').getBoundingClientRect().right}px`;
  toolOptions.style.top = `${clamp(button.top + button.height / 2 - toolOptions.offsetHeight / 2, 50, window.innerHeight - toolOptions.offsetHeight - 8)}px`;
}

// Stampa l'immagine così com'è ora, su fogli A4
function printImage() {
  if (!state.base) return;
  commitText();
  printImages([{ canvas: compose(state), pixelsPerPoint: state.unit / POINTS_PER_CSS_PIXEL, words: wordsToExport() }]);
}

// «Stampa» come «Salva» (Radu, 2/12): con la raccolta vuota stampa l'immagine aperta; con delle immagini nella
// raccolta chiede che cosa stampare, con le stesse voci di Salva. Il pannello della raccolta serve a gestirla.
function print() {
  if (busy || (!state.base && !pageCount())) return undefined;
  if (!pageCount()) return printImage();
  if (dropdown?.menu === $('#print-menu')) return closeDropdown();
  const count = pageCount();
  const parts = partsOf(state.meta.docPage);
  const items = [];
  if (parts) {
    const index = parts.findIndex((page) => page.id === state.meta.docPage) + 1;
    items.push({ print: 'capture', icon: 'capture', label: t('saveWholeCapture', parts.length) });
    items.push({ print: 'image', icon: 'image', label: t('saveOpenPart', index, parts.length) });
  } else if (state.base) {
    items.push({ print: 'image', icon: 'image', label: t('saveThisImage') });
  }
  if (!parts || count > parts.length) {
    items.push({ print: 'document', icon: 'collection', label: count === 1 ? t('saveWholeCollectionOne') : t('saveWholeCollection', count) });
  }
  items.push({ print: 'choose', icon: 'choose', label: t('saveChooseImages') });
  $('#print-items').replaceChildren(...items.map((item) => outputButton(item, 'print')));
  openDropdown($('#print-menu'), $('#topbar [data-action="print"]'));
  $('#print-menu [data-print]').focus();
  return undefined;
}

$('#print-menu').addEventListener('click', (e) => {
  const choice = e.target.closest('[data-print]')?.dataset.print;
  if (!choice) return;
  closeDropdown();
  commitText();
  if (choice === 'image') printImage();
  else if (choice === 'capture') printCaptureParts(state.meta.docPage);
  else if (choice === 'document') printDocument();
  else if (choice === 'choose') choosePages(state.meta.docPage, 'pdf', 'print');
});

// Dopo «Aggiungi questa immagine» l'immagine aperta è quella della raccolta: il legame resta anche riaprendo la scheda
// Il nome dell'immagine aperta: quello che ha nella raccolta o, fuori, quello della cattura
const openId = () => state.meta.docPage || new URLSearchParams(location.search).get('id') || 'open';

async function linkPage(pageId) {
  renamedFind(openId(), pageId);
  holdPage(pageId);
  state.meta.docPage = pageId;
  const id = new URLSearchParams(location.search).get('id');
  const capture = id && await loadCapture(id);
  if (capture) await saveCapture({ ...capture, docPage: pageId });
  // Una cattura fermata nella prima tappa, messa nella raccolta: è la sua prima parte, e si può continuare anche da lì
  if (stoppedHere) await markAsPart(pageId, stoppedHere.group, hasMarks() ? undefined : stoppedHere.span);
}

// Oltre questa misura molti programmi rifiutano un'immagine incollata (Google Docs sopra circa 25 milioni di pixel):
// la copia negli appunti si riduce quanto basta e l'avviso lo dice; i file salvati restano interi (deciso il 28/11)
const CLIPBOARD_MAX_PIXELS = 25e6;

function copyImage() {
  return withBusy(t('copying'), async () => {
    let image = compose(state);
    const pixels = image.width * image.height;
    const reduced = pixels > CLIPBOARD_MAX_PIXELS;
    if (reduced) {
      const k = Math.sqrt(CLIPBOARD_MAX_PIXELS / pixels);
      const small = document.createElement('canvas');
      small.width = Math.max(1, Math.floor(image.width * k));
      small.height = Math.max(1, Math.floor(image.height * k));
      const g = small.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(image, 0, 0, small.width, small.height);
      image = small;
    }
    const png = encode(image, 'png');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    const number = (n) => n.toLocaleString(document.documentElement.lang || undefined);
    if (reduced) toast(t('copiedReduced', number(image.width), number(image.height)), 10000);
    else toast(t('copied'));
  });
}

// --- Avvisi, menu e comandi ---

let toastTimer;

// action: { label, run } per un pulsante nell'avviso
// "Continua da qui": la parte già catturata va nel documento (se non c'è), poi si riprende la pagina
// dal punto in cui la cattura si era fermata. La pagina dev'essere ancora aperta, la stessa.
async function resumeCapture(resume) {
  hideToast();
  // Dalla striscia della raccolta si può riprendere anche mentre è aperta un'altra immagine: quella non c'entra
  const here = state.base && stoppedHere?.group === resume.group;
  if (here && !state.meta.docPage) {
    await addToDocument();
    if (!state.meta.docPage) return; // annullato, o non riuscito
    toggleDocument(true, false);
  }
  // È la prima parte della cattura che continua; se è intera e senza segni, la ripresa ne sistema l'ultima riga
  if (here) await markAsPart(state.meta.docPage, resume.group, hasMarks() ? undefined : stoppedHere.span);
  const ok = await chrome.runtime.sendMessage({ ...resume, type: 'resume-capture' }).catch(() => false);
  if (!ok) toast(t('resumeGone'), 8000);
}

// action: un pulsante { label, run }, oppure un elenco di pulsanti. Con lo stesso action dell'avviso già aperto
// (un avanzamento: «pagina 12 di 506» e «Ferma») cambia solo il testo: il pulsante resta lo stesso, altrimenti
// un clic cadrebbe a metà fra due pulsanti e Chrome non lo conterebbe.
let toastAction = null;
function toast(text, duration = 3500, action = null) {
  const el = $('#toast');
  // Sopra il testo, sotto i pulsanti: anche con la finestra stretta il testo resta leggibile (Radu, 2/12)
  const words = el.querySelector('.toast-text');
  if (action && action === toastAction && !el.hidden && words) {
    words.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, duration);
    return;
  }
  toastAction = action;
  const line = document.createElement('span');
  line.className = 'toast-text';
  line.textContent = text;
  const buttons = [action].flat().filter(Boolean).map((one) => {
    const button = document.createElement('button');
    button.className = 'btn';
    button.textContent = one.label;
    button.addEventListener('click', one.run);
    return button;
  });
  const row = document.createElement('div');
  row.className = 'toast-actions';
  row.append(...buttons);
  el.replaceChildren(line, ...(buttons.length ? [row] : []));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, duration);
}

function offerKeepOnly(before, ids) {
  toast(before === 1 ? t('docHadPagesOne') : t('docHadPages', String(before)), 60000,
    { label: t('keepOnlyNew'), run: () => askKeepOnly(before, ids) });
}

// Arrivo dal riepilogo della cattura di più schede: le pagine aggiunte e, se il documento ne aveva già, la proposta
// di tenere solo le nuove (togliendo quelle di prima, che il riepilogo ha annotato)
async function batchArrived(run, added) {
  const key = `batch:${run}`;
  const before = ((await chrome.storage.session.get(key).catch(() => ({})))[key]?.before) || [];
  const text = t('batchAddedHere', String(added));
  if (!before.length) return toast(text, 8000);
  const count = before.length;
  const had = count === 1 ? t('docHadPagesOne') : t('docHadPages', String(count));
  toast(`${text} ${had}`, 120000, { label: t('keepOnlyNew'), run: () => askKeepOnly(count, null, before) });
}

// Prima di togliere le pagine di prima si chiede conferma, nello stesso avviso; vanno nel cestino.
// ids: le pagine nuove da tenere (cattura a tappe); old: oppure le pagine di prima da togliere (più schede)
function askKeepOnly(before, ids, old) {
  toast(before === 1 ? t('keepOnlyAskOne') : t('keepOnlyAsk', String(before)), 60000, [
    { label: t('keepOnlyYes'), run: async () => {
      hideToast();
      try {
        await keepOnlyNew(ids, old);
      } catch (error) {
        toast(t('errorFailed', error.message), 8000);
      }
    } },
    { label: t('docClearNo'), run: hideToast },
  ]);
}

function hideToast() {
  clearTimeout(toastTimer);
  $('#toast').hidden = true;
}

function hideMenu() {
  menu.hidden = true;
}

// Punto dell'immagine su cui è stato aperto il menu: «Incolla oggetto» mette lì la copia
let menuPoint = null;

canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!state.base) return;
  commitText();
  menuPoint = toImage(e);
  const hit = objectAt(menuPoint);
  if (hit && !state.group.includes(hit)) select(hit);
  updateButtons(); // i livelli dipendono da dove sono i segni adesso
  menu.hidden = false;
  menu.style.left = `${Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8)}px`;
});

const actions = {
  save,
  copy: copyImage,
  // Passa dall'evento copy, come Ctrl+C: è lì che l'oggetto finisce negli appunti
  'copy-object': () => document.execCommand('copy'),
  'paste-object': () => pasteClip(clip, menuPoint),
  'copy-text': () => copyPageText(state.crop),
  print,
  'verify-menu': () => toggleDropdown($('#verify-menu'), $('[data-action="verify-menu"]')),
  'open-menu': toggleOpenMenu,
  find: () => (findIsOpen() ? closeFind() : (commitText(), openFind())),
  colors: () => toggleDropdown($('#color-pop'), $('#color-button'), 'side'),
  'verify-file': async () => {
    closeDropdown();
    const tab = await chrome.tabs.getCurrent();
    chrome.tabs.create({ url: 'verify-file.html', index: tab.index + 1, openerTabId: tab.id });
  },
  ghost: async () => {
    const tab = await chrome.tabs.getCurrent();
    chrome.tabs.create({ url: 'ghost.html', index: tab.index + 1, openerTabId: tab.id });
  },
  'doc-toggle': () => toggleDocument(),
  'editable-toggle': toggleEditable,
  'format-menu': () => {
    showFormat();
    toggleDropdown($('#format-menu'), $('[data-action="format-menu"]'));
  },
  'doc-open': () => toggleDocument(true),
  'step-sub': toggleSubStep,
  undo: () => travel(-1),
  redo: () => travel(1),
  delete: deleteSelected,
  'layer-front': () => moveLayer('front'),
  'layer-forward': () => moveLayer('forward'),
  'layer-backward': () => moveLayer('backward'),
  'layer-back': () => moveLayer('back'),
  open: () => fileInput.click(),
  'crop-apply': applyCrop,
  'crop-cancel': cancelCrop,
};

document.addEventListener('click', (e) => {
  hideMenu();
  // Un clic fuori dalla tendina aperta la chiude; dentro, la chiudono le scelte fatte (non gli interruttori)
  const inside = dropdown && (dropdown.menu.contains(e.target) || dropdown.anchor.contains(e.target));
  if (dropdown && !inside) closeDropdown();
  const button = e.target.closest('button');
  if (!button || button.disabled) return;
  const { action, tool, color, toggle } = button.dataset;
  if (tool) pressTool(tool, e.detail > 0);
  else if (color) setColor(color);
  else if (toggle) setFont({ [toggle]: !state.style[toggle] });
  else if (action) actions[action]();
  if (inside && dropdown && (tool || color || button.closest('#open-menu'))) closeDropdown();
});

// Il canvas e i pulsanti di stile non devono togliere il cursore al testo in corso
document.addEventListener('mousedown', (e) => {
  if (e.target === canvas || e.target.closest('[data-keep-focus]')) e.preventDefault();
});

colorInput.addEventListener('input', () => setColor(colorInput.value, false));
colorInput.addEventListener('change', commit);

// Codice scritto a mano: accetta #rgb, #rrggbb e le forme con trasparenza #rgba e #rrggbbaa.
// Restituisce il colore in forma estesa, oppure null se il testo non è un codice valido.
function parseHex(text) {
  let digits = text.trim().replace(/^#/, '').toLowerCase();
  if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(digits)) return null;
  if (digits.length < 6) digits = [...digits].map((d) => d + d).join('');
  // Una trasparenza "ff" equivale a nessuna trasparenza
  return `#${digits.length === 8 && digits.endsWith('ff') ? digits.slice(0, 6) : digits}`;
}

hexInput.addEventListener('change', () => {
  const color = parseHex(hexInput.value);
  if (color) setColor(color);
  else syncControls(); // codice non valido: torna quello di prima
});
hexInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') hexInput.blur();
});
// Entrando nel campo il codice si seleziona tutto: basta scrivere o incollare quello nuovo
hexInput.addEventListener('focus', () => hexInput.select());
widthSelect.addEventListener('change', () => setWidth(Number(widthSelect.value)));
sizeSelect.addEventListener('change', () => setFont({ size: Number(sizeSelect.value) }));
formatSelect.addEventListener('change', () => localStorage.setItem('format', formatSelect.value));

// Cambio di lingua: i testi si aggiornano sul posto, senza perdere il lavoro in corso
languageSelect.addEventListener('change', async () => {
  await saveLanguage(languageSelect.value);
  await loadLanguage();
  localizePage();
  updateTitle();
  drawDocument();
});

// Dopo la scelta, il fuoco torna alla pagina: così Canc e le scorciatoie funzionano subito
zoomSelect.addEventListener('change', () => {
  const choice = zoomSelect.value;
  setZoom(Number(choice) || choice);
});

for (const control of [widthSelect, sizeSelect, formatSelect, languageSelect, zoomSelect]) {
  control.addEventListener('change', () => control.blur());
}

window.addEventListener('keydown', (e) => {
  if ($('#ask').open) return; // una domanda aperta: i tasti sono suoi (Esc la chiude)
  const key = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (key === 'escape' && !menu.hidden) return hideMenu();
  if (key === 'escape' && !markMenu.hidden) {
    markMenu.hidden = true;
    return;
  }
  if (key === 'escape' && dropdown) return closeDropdown();
  // Ctrl+F cerca nel testo della cattura: la ricerca di Chrome vedrebbe solo i pulsanti dell'editor
  if (mod && key === 'f' && !e.shiftKey) {
    e.preventDefault();
    commitText();
    openFind();
    return;
  }
  // Un segno scelto o un ritaglio in corso vengono prima: il primo Esc è per loro
  if (key === 'escape' && (e.target.id === 'find-input' || (!chosen().length && !state.pendingCrop && !state.editing)) && escapeFind()) return;
  if (e.target === textEditor) {
    // Esc o Ctrl+Invio confermano il testo; tutti gli altri tasti servono per scrivere
    if (key === 'escape' || (key === 'enter' && mod)) commitText();
    return;
  }
  if (e.target.matches('input, select')) return;

  let handled = true;
  // Livelli: Ctrl+↑ e Ctrl+↓ di un passo, con Maiusc fino in cima o in fondo. Le frecce, a differenza
  // di [ e ], sono uguali su ogni tastiera, e Ctrl++ è già lo zoom del browser.
  if (mod && chosen().length && (key === 'arrowup' || key === 'arrowdown')) {
    moveLayer(key === 'arrowup' ? (e.shiftKey ? 'front' : 'forward') : (e.shiftKey ? 'back' : 'backward'));
  } else if (mod && key === 'z') travel(e.shiftKey ? 1 : -1);
  else if (mod && key === 'y') travel(1);
  else if (mod && key === 's') save();
  // La stampa del browser stamperebbe l'editor con tutte le sue barre: qui si stampa l'immagine
  else if (mod && key === 'p') print();
  // Con un oggetto selezionato Ctrl+C copia l'oggetto (vedi copyObject); senza, o con Maiusc, l'immagine
  else if (mod && key === 'c' && (e.shiftKey || !chosen().length)) copyImage();
  // Ctrl+A: tutti i segni, con «Seleziona»
  else if (mod && key === 'a' && state.objects.length) {
    setTool('select');
    selectMany(state.objects);
  }
  else if (key === 'delete' || key === 'backspace') deleteSelected();
  else if (key === 'enter' && state.pendingCrop) applyCrop();
  else if (key === 'escape' && state.pendingCrop) cancelCrop();
  else if (key === 'escape' && state.tool === 'picker') setTool(state.toolBeforePicker);
  else if (key === 'escape' && chosen().length) select(null);
  else if (key === 'escape') setTool('select');
  else if (!mod && (key === '+' || key === '=')) stepZoom(1);
  else if (!mod && key === '-') stepZoom(-1);
  else if (!mod && key === '0') setZoom(1);
  else handled = false;
  if (handled) e.preventDefault();
});

for (const swatch of document.querySelectorAll('[data-color]')) swatch.style.background = swatch.dataset.color;
if (FORMATS.includes(localStorage.getItem('format'))) formatSelect.value = localStorage.getItem('format');
showFormat();

init().catch((error) => {
  console.error(error);
  fail(t('errorOpen', error.message));
});
