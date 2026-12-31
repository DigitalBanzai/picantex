// Apertura dei PDF: le pagine diventano immagini, con il loro testo, da annotare nell'editor o da
// mettere nel documento a più pagine. A leggere il PDF è PDF.js, chiuso nella pagina isolata
// pdf-sandbox.html: questa pagina gli manda il file e ne riceve soltanto immagini e parole, che
// controlla prima di usarle.
import './vanish-page.js';
import { loadLanguage, localizePage, t } from './i18n.js';
import { createReader, pageSize, timeLeft } from './pdf-reader.js';
import { countPages, linkCapture, loadCapture, purgeOldCaptures, saveCapture, savePage, savePages, saveSource } from './store.js';
import { draggedFrom } from './files.js';
import { findEditable } from './editable.js';
import { fetchFromTab, isLocalFile } from './tab-file.js';
const $ = (selector) => document.querySelector(selector);
// Il lettore dei PDF (vedi pdf-reader.js): più pagine isolate che disegnano insieme
const pdf = createReader();
const pageList = $('#pages');
const fileInput = $('#file');

const THUMB_WIDTH = 170; // pixel CSS

const state = {
  name: '',
  blob: null,
  sizes: [],          // misure delle pagine, in punti
  chosen: new Set(),  // numeri delle pagine scelte
  anchor: null,       // ultima pagina cliccata, per scegliere un intervallo con Maiusc
  busy: false,
  stop: false,        // «Ferma» premuto durante la preparazione delle pagine
  from: 'file:',      // da dove viene il PDF (vedi openFile)
  password: undefined, // quella con cui il PDF si è aperto, per riaprirlo se la pagina isolata va riavviata
};

// --- Avvisi ---

let toastTimer;
// action: { label, run } per un pulsante nell'avviso
// Con lo stesso action dell'avviso già aperto (avanzamento con «Ferma») cambia solo il testo: il pulsante resta lo
// stesso, altrimenti un clic cadrebbe a metà fra due pulsanti e Chrome non lo conterebbe
let toastAction = null;
function toast(text, duration = 3500, action = null) {
  const el = $('#toast');
  if (action && action === toastAction && !el.hidden && el.firstChild?.nodeType === Node.TEXT_NODE) {
    el.firstChild.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, duration);
    return;
  }
  toastAction = action;
  el.replaceChildren(text);
  if (action) {
    const button = document.createElement('button');
    button.className = 'btn';
    button.textContent = action.label;
    button.addEventListener('click', action.run);
    el.append(button);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, duration);
}

// --- Apertura ---

// Mostra l'invito a scegliere un PDF; message lo sostituisce con una spiegazione
function showChoose(message = t('pdfChoosePrompt')) {
  $('#choose p').textContent = message;
  $('#choose').hidden = false;
}

// Un PDF aperto in una scheda di Chrome: lo si riprende da lì (vedi tab-file.js). Se non si riesce lo
// si spiega, e si propone di sceglierlo dal computer.
async function fromUrl(src, name, tabId) {
  $('#file-name').textContent = name;
  toast(t('pdfDownloading'), 120000);
  const blob = await fetchFromTab(src, tabId, isPdfData);
  if (blob) return openFile(blob, name, src);
  $('#toast').hidden = true;
  showChoose(t(isLocalFile(src) ? 'pdfLocalHint' : 'pdfDownloadFailed', name));
}

// Al posto del PDF un sito può rispondere con una pagina (per esempio quella di accesso)
async function isPdfData(blob) {
  return (await blob.slice(0, 1024).text()).includes('%PDF');
}

const isImageFile = (file, name = file.name || '') => /^image\//.test(file.type) || /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name);

// Un'immagine qui non serve: si apre nell'editor, come se l'avessi aperta da lì
async function openImageInEditor(blob, name, from) {
  try {
    (await createImageBitmap(blob)).close();
  } catch {
    toast(t('errorImage'), 6000);
    return showChoose();
  }
  const id = crypto.randomUUID();
  await purgeOldCaptures();
  await saveCapture({ id, created: Date.now(), mode: 'image', title: name, url: '', from, frames: [{ blob, y: 0 }] });
  location.replace(`editor.html?id=${id}`);
}

// Un file modificabile non è un PDF da sfogliare ma un'immagine con i suoi segni: lo apre l'editor, che chiede la password
async function openEditableInEditor(blob, name, from) {
  const id = crypto.randomUUID();
  await purgeOldCaptures();
  await saveCapture({ id, created: Date.now(), mode: 'file', title: name, url: '', from, blob });
  location.replace(`editor.html?file=${id}`);
}

// from: l'indirizzo, se il PDF viene da una scheda di Chrome: la raccolta dice da quale sito
// plain: un file modificabile di cui si vogliono le pagine come sono (vedi openPdf in editor.js)
async function openFile(blob, name, from = 'file:', plain = false) {
  if (!plain && await findEditable(blob).catch(() => null)) return openEditableInEditor(blob, name, from);
  if (isImageFile(blob, name)) return openImageInEditor(blob, name, from);
  state.from = from;
  state.blob = blob;
  state.source = null;
  state.name = name || 'PDF';
  state.chosen.clear();
  state.sizes = [];
  drawPages(); // via le pagine del PDF di prima
  $('#file-name').textContent = state.name;
  document.title = `${state.name} – ${t('pdfTitle')}`;
  $('#choose').hidden = true;
  await readPdf();
}

async function readPdf(password) {
  toast(t('pdfLoading'), 120000);
  try {
    const result = await pdf.open(state.blob, password);
    state.password = password;
    state.sizes = result.sizes;
    $('#password').hidden = true;
    $('#toast').hidden = true;
    drawPages();
  } catch (error) {
    $('#toast').hidden = true;
    // PDF protetto: si chiede la password (code 2: quella data è sbagliata)
    if (error.message.startsWith('password:')) {
      $('#password').hidden = false;
      $('#password-note').textContent = error.message === 'password:2' ? t('pdfPasswordWrong') : '';
      $('#password-input').value = '';
      $('#password-input').focus();
      return;
    }
    console.warn('PDF', error);
    toast(t('pdfError'), 9000);
    showChoose();
  }
}

$('#password').addEventListener('submit', (e) => {
  e.preventDefault();
  readPdf($('#password-input').value);
});

// --- Pagine ---

function drawPages() {
  for (const image of pageList.querySelectorAll('img')) URL.revokeObjectURL(image.src);
  pageList.replaceChildren(...state.sizes.map((size, index) => {
    const item = document.createElement('li');
    item.dataset.page = index + 1;
    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    sheet.style.setProperty('--ratio', String(size.width / size.height));
    const number = document.createElement('span');
    number.className = 'number';
    number.textContent = index + 1;
    const tick = document.createElement('span');
    tick.className = 'tick';
    tick.textContent = '✓';
    item.append(sheet, number, tick);
    thumbs.observe(item);
    return item;
  }));
  $('#hint').hidden = state.sizes.length === 0;
  for (const action of ['all', 'none']) $(`[data-action="${action}"]`).hidden = state.sizes.length < 2;
  updateChoice();
}

// Le miniature si disegnano quando la pagina sta per comparire sullo schermo
const thumbs = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    thumbs.unobserve(entry.target);
    drawThumb(entry.target);
  }
}, { rootMargin: '400px' });

async function drawThumb(item) {
  const number = Number(item.dataset.page);
  const scale = (THUMB_WIDTH * (window.devicePixelRatio || 1)) / state.sizes[number - 1].width;
  try {
    const { blob } = await pdf.render(number, { scale, type: 'image/jpeg' });
    const image = new Image();
    image.alt = '';
    image.src = URL.createObjectURL(blob);
    item.querySelector('.sheet').append(image);
  } catch (error) {
    // pagina che non si disegna: resta il foglio bianco
    console.warn('miniatura', number, error);
  }
}

function updateChoice() {
  const pages = state.sizes.length;
  const chosen = state.chosen.size;
  for (const item of pageList.children) item.classList.toggle('chosen', state.chosen.has(Number(item.dataset.page)));
  $('#count').textContent = pages
    ? `${t(pages === 1 ? 'pdfPagesOne' : 'pdfPagesMany', pages)}${chosen ? ` · ${t(chosen === 1 ? 'pdfChosenOne' : 'pdfChosen', chosen)}` : ''}`
    : '';
  for (const action of ['editor', 'document', 'dossier']) {
    const button = $(`[data-action="${action}"]`);
    if (button) button.disabled = !chosen || state.busy;
  }
  // Il nome del pulsante dice che cosa si apre: «Apri la pagina», «Apri 7 pagine»
  const editor = $('[data-action="editor"]');
  editor.textContent = chosen > 1 ? t('pdfOpenMany', chosen) : chosen === 1 ? t('pdfOpenOne') : t('pdfOpenEditor');
  editor.title = t('pdfOpenEditorTitle');
}

// Clic: sceglie o lascia una pagina; con Maiusc tutte quelle fino all'ultima cliccata
pageList.addEventListener('click', (e) => {
  const item = e.target.closest('li');
  if (!item) return;
  const number = Number(item.dataset.page);
  if (e.shiftKey && state.anchor) {
    const [from, to] = [state.anchor, number].sort((a, b) => a - b);
    for (let n = from; n <= to; n++) state.chosen.add(n);
  } else if (state.chosen.has(number)) {
    state.chosen.delete(number);
  } else {
    state.chosen.add(number);
  }
  state.anchor = number;
  updateChoice();
});

// Doppio clic: quella pagina, da sola, nell'editor
pageList.addEventListener('dblclick', (e) => {
  const item = e.target.closest('li');
  if (!item) return;
  state.chosen = new Set([Number(item.dataset.page)]);
  updateChoice();
  openInEditor();
});

// --- Dove vanno le pagine ---

// Dopo «Aggiungi al documento» il documento si apre in una scheda accanto, senza portarci lì: si resta sul PDF a
// scegliere. Una scheda sola: se il documento è già aperto, quella scheda si aggiorna da sola (BroadcastChannel)
// e non se ne apre un'altra. Restituisce la scheda.
const DOCUMENT_URL = chrome.runtime.getURL('editor.html#document');
async function documentBeside() {
  // Le pagine di Picantex aperte nelle schede: le vede senza permessi in più
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] }).catch(() => []);
  const open = contexts.find((context) => context.documentUrl === DOCUMENT_URL && context.tabId >= 0);
  if (open) return chrome.tabs.get(open.tabId);
  const here = await chrome.tabs.getCurrent();
  return chrome.tabs.create({ url: DOCUMENT_URL, index: here.index + 1, openerTabId: here.id, active: false });
}

// L'avviso dopo l'aggiunta: quante pagine, dov'è il documento e «Passa al documento»
async function addedToDocument(count) {
  const tab = await documentBeside();
  toast(`${t('pdfAddedDocument', count)}. ${t('pdfDocumentBeside')}`, 10000, {
    label: t('pdfGoToDocument'),
    run: async () => {
      // Chiusa nel frattempo: si riapre, questa volta davanti
      const still = await chrome.tabs.get(tab.id).catch(() => null);
      if (still) {
        await chrome.tabs.update(still.id, { active: true });
        chrome.windows.update(still.windowId, { focused: true }).catch(() => {});
      } else {
        chrome.tabs.create({ url: DOCUMENT_URL });
      }
    },
  });
}

const chosenPages = () => [...state.chosen].sort((a, b) => a - b);
const pageTitle = (number) => t('pdfPageTitle', state.name.replace(/\.pdf$/i, ''), number);


// Disegna le pagine scelte, a grandezza piena e con il testo, una alla volta; each(page, number, index).
// L'avviso dice a che punto è (e, con molte pagine, quanto manca) e ha «Ferma»: ciò che è già fatto resta.
// Una pagina che non è pronta entro 30 secondi (vedi pdf-reader.js) ferma tutto con una spiegazione.
// Restituisce false se qualcosa è andato storto (l'avviso lo dice già), true se è finita o è stata fermata.
// progress(numero, totale): il testo dell'avviso durante il lavoro (di serie «Preparo le pagine: 3 di 40»)
async function eachChosen(each, progress = (n, total) => t('pdfPreparing', n, total)) {
  if (state.busy) return false;
  state.busy = true;
  state.stop = false;
  updateChoice();
  const numbers = chosenPages();
  const started = Date.now();
  const stop = { label: t('pdfStop'), run: () => { state.stop = true; } };
  let current = null;
  try {
    for (const [index, number] of numbers.entries()) {
      if (state.stop) break;
      current = number;
      const left = numbers.length - index;
      const eta = index >= 8 && numbers.length > 10 ? timeLeft(((Date.now() - started) / index) * left) : '';
      toast(eta ? t('pdfPreparingEta', index + 1, numbers.length, eta) : progress(index + 1, numbers.length), 60000, stop);
      await each(await pdf.render(number, { text: true }), number, index);
    }
  } catch (error) {
    console.error(error);
    if (error.message === 'stuck') {
      toast(t('pdfPageStuck', current), 12000);
      // Il lettore riparte da solo: le miniature rimaste a metà si ridisegnano quando tornano sullo schermo
      setTimeout(() => { for (const item of pageList.children) if (!item.querySelector('img')) thumbs.observe(item); }, 1000);
    } else {
      toast(t('errorFailed', error.message), 7000);
    }
    return false;
  } finally {
    state.busy = false;
    updateChoice();
  }
  return true;
}

// Ogni pagina si apre nell'editor in una scheda sua, come una cattura: con il testo da copiare
// «Apri nell'editor». Una pagina si apre nell'editor, da sola. Più pagine vanno nel documento e l'editor si apre
// sulla prima, con il pannello del documento accanto: le altre sono lì, a un doppio clic (Radu, 30/11: più semplice
// per chi lavora, e molto più leggero di una scheda per pagina). L'editor lo dice appena si apre.
async function openInEditor() {
  const numbers = chosenPages();
  if (!numbers.length || state.busy) return;
  await purgeOldCaptures();
  const tab = await chrome.tabs.getCurrent();
  if (numbers.length === 1) {
    const done = await eachChosen(async (page, number) => {
      const id = crypto.randomUUID();
      await saveCapture({
        id, created: Date.now(), mode: 'image', title: pageTitle(number), url: '', from: state.from, dpr: page.unit,
        frames: [{ blob: page.blob, y: 0 }], text: { scale: 1, words: page.words }, turned: page.turned,
      });
      await chrome.tabs.create({ url: `editor.html?id=${id}`, index: tab.index + 1, openerTabId: tab.id, active: true });
    });
    if (done) $('#toast').hidden = true;
    return;
  }
  const before = await countPages().catch(() => 0);
  const added = await putInDocument(numbers);
  if (!added) return;
  // La prima pagina, disegnata per l'editor: «Aggiorna la pagina» la rimette al suo posto nel documento
  state.busy = true;
  updateChoice();
  try {
    toast(t('preparing'), 60000);
    const first = added[0];
    const page = first.blob ? first : await pdf.render(first.number, { text: true });
    const id = crypto.randomUUID();
    await saveCapture({
      id, created: Date.now(), mode: 'image', title: pageTitle(first.number), url: '', from: state.from, dpr: page.unit,
      frames: [{ blob: page.blob, y: 0 }], text: { scale: 1, words: page.words }, docPage: first.id,
      pdfPages: { count: added.length, before, ids: added.map((one) => one.id) },
    });
    $('#toast').hidden = true;
    await chrome.tabs.create({ url: `editor.html?id=${id}#document`, index: tab.index + 1, openerTabId: tab.id, active: true });
  } catch (error) {
    console.error(error);
    toast(error.message === 'stuck' ? t('pdfPageStuck', added[0].number) : t('errorFailed', error.message), 10000);
  } finally {
    state.busy = false;
    updateChoice();
  }
}

// Miniatura per il pannello del documento: la parte alta della pagina, rimpicciolita (come in document.js)
async function thumbnailOf(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, 440 / bitmap.width);
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.min(Math.round(bitmap.height * scale), 520)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, bitmap.width, canvas.height / scale, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
}

// Nel documento le pagine vanno «leggere» (1.10): il PDF una volta sola e, per ogni pagina, il suo numero e la sua
// misura. Si disegnano solo quando servono (miniatura nel pannello, editor, salvataggio, stampa): così anche
// centinaia di pagine entrano in un attimo, e in incognito non riempiono la memoria. Un PDF protetto da password
// no: la password non si conserva, e le sue pagine si disegnano subito, come prima.
async function addToDocument() {
  const added = await putInDocument(chosenPages());
  if (added) await addedToDocument(added.length);
}

// Mette nel documento le pagine indicate, leggere (vedi sopra) o, per i PDF protetti, già disegnate. Restituisce le
// pagine aggiunte ({ id, number } e, se disegnate, anche blob, unit e words), oppure null se non è andata.
async function putInDocument(numbers) {
  if (state.busy || !numbers.length) return null;
  if (state.password !== undefined) return putRenderedPages(numbers);
  // Lo stesso PDF aggiunto più volte resta nell'archivio una volta sola
  const source = state.source ??= crypto.randomUUID();
  const now = Date.now();
  await saveSource({ id: source, blob: state.blob, name: state.name, pages: state.sizes.length, created: now });
  const pages = numbers.map((number, index) => ({
    id: crypto.randomUUID(), order: now + index, created: now, source, number,
    ...pageSize(state.sizes[number - 1]), title: pageTitle(number), url: '', from: state.from,
  }));
  await savePages(pages);
  if (params.has('id')) await linkCapture(params.get('id'), { source });
  // Le schede dell'editor aperte aggiornano il loro pannello del documento
  new BroadcastChannel('document').postMessage('changed');
  return pages.map(({ id, number }) => ({ id, number }));
}

// Le pagine disegnate subito, una per una (PDF protetti da password)
async function putRenderedPages() {
  const added = [];
  const done = await eachChosen(async (page, number) => {
    const id = crypto.randomUUID();
    await savePage({
      id, order: Date.now() + added.length, created: Date.now(),
      blob: page.blob, thumb: await thumbnailOf(page.blob), width: page.width, height: page.height,
      unit: page.unit, title: pageTitle(number), url: '', from: state.from, words: page.words, turned: page.turned,
    });
    added.push({ id, number, blob: page.blob, unit: page.unit, words: page.words });
  });
  if (params.has('id')) await linkCapture(params.get('id'), { copyOf: added.map((one) => one.id) });
  new BroadcastChannel('document').postMessage('changed');
  return done ? added : null;
}

// --- Avviso sul lettore dei PDF ---

async function showNotice(show) {
  $('#notice').hidden = !show;
}

// --- Comandi ---

const actions = {
  info: () => showNotice($('#notice').hidden),
  'notice-ok': () => {
    showNotice(false);
    chrome.storage.local.set({ pdfNotice: 'seen' });
  },
  choose: () => fileInput.click(),
  all: () => {
    state.chosen = new Set(state.sizes.map((size, index) => index + 1));
    updateChoice();
  },
  none: () => {
    state.chosen.clear();
    updateChoice();
  },
  editor: openInEditor,
  document: addToDocument,
};

document.addEventListener('click', (e) => {
  const button = e.target.closest('button[data-action]');
  if (button && !button.disabled) actions[button.dataset.action]();
});

fileInput.addEventListener('change', () => {
  const [file] = fileInput.files;
  if (file) openFile(file, file.name);
  fileInput.value = '';
});

// Un PDF trascinato sulla pagina si apre al posto di quello mostrato
const carriesFiles = (e) => e.dataTransfer?.types.includes('Files');
window.addEventListener('dragover', (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  document.body.classList.add('drop');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('drop');
});
window.addEventListener('drop', (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  document.body.classList.remove('drop');
  // Un PDF, oppure un'immagine (che va nell'editor)
  const files = [...e.dataTransfer.files];
  const file = files.find((entry) => entry.type === 'application/pdf' || /\.pdf$/i.test(entry.name)) || files.find((entry) => isImageFile(entry));
  if (file) openFile(file, file.name, draggedFrom(e.dataTransfer));
});

await loadLanguage();
localizePage();
// La prima volta si spiega come lavora il lettore dei PDF
const { pdfNotice } = await chrome.storage.local.get('pdfNotice');
showNotice(pdfNotice !== 'seen');
// Un PDF passato dall'editor (aperto o trascinato lì) arriva dall'archivio locale, come una cattura;
// uno aperto in una scheda di Chrome arriva come indirizzo, e lo si scarica da lì
const params = new URLSearchParams(location.search);
const capture = params.has('id') ? await loadCapture(params.get('id')) : null;
if (capture?.mode === 'pdf' && capture.blob) openFile(capture.blob, capture.title, capture.from, capture.plain);
else if (params.has('src')) fromUrl(params.get('src'), params.get('name') || 'PDF', params.get('tab'));
else showChoose();
