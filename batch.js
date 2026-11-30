// Cattura di più schede: la pagina che chiede il permesso la prima volta (?ask=id,id,…) e quella di riepilogo
// che si apre alla fine (?run=…): le catture, e due modi di salvarle tutte insieme. Le catture le fa
// background.js (captureTabs), senza aprire l'editor; qui si salvano come farebbe l'editor, con timbro,
// proprietà e impronta quando gli strumenti di verifica sono accesi.
import { loadLanguage, localizePage, t } from './i18n.js';
import { loadCapture, removePages, savePage } from './store.js';
import { buildBase } from './frames.js';
import { encode, timeStamp } from './export.js';
import { addStamp, embedStamp, pdfInfo, sha256, verifyEnabled } from './verify.js';

await loadLanguage();
localizePage();

const $ = (selector) => document.querySelector(selector);
const params = new URLSearchParams(location.search);
const THUMB_WIDTH = 440;

if (params.has('ask')) ask(params.get('ask').split(',').map(Number).filter(Boolean));
else if (params.has('run')) summary(params.get('run'));
else $('#expired').hidden = false;

// --- Prima volta: il permesso facoltativo ---
// Chrome lo chiede con la sua finestra, solo in risposta a un clic: per questo c'è un pulsante
function ask(tabIds) {
  $('#ask').hidden = false;
  $('[data-action="grant"]').addEventListener('click', async () => {
    const granted = await chrome.permissions.request({ origins: ['<all_urls>'] }).catch(() => false);
    if (!granted) {
      $('#denied').hidden = false;
      return;
    }
    await chrome.runtime.sendMessage({ type: 'capture-tabs', tabIds });
    // Questa pagina non serve più: alla fine se ne aprirà una nuova con il riepilogo
    const self = await chrome.tabs.getCurrent();
    if (self) chrome.tabs.remove(self.id);
  });
}

// --- Riepilogo ---

let items = [];
let before = []; // le pagine che il documento aveva prima della serie

async function summary(run) {
  const key = `batch:${run}`;
  const stored = (await chrome.storage.session.get(key))[key];
  if (!stored) {
    $('#expired').hidden = false;
    return;
  }
  items = stored.items;
  before = stored.before || [];
  const done = items.filter((item) => item.id);
  const long = items.filter((item) => item.parts);
  const skipped = items.filter((item) => item.skipped);
  $('#summary').hidden = false;
  $('#counts').textContent = t('batchCounts', String(done.length + long.length), String(items.length))
    + (skipped.length ? ` · ${t('batchSkippedCount', String(skipped.length))}` : '');
  const verify = await verifyEnabled();
  $('#verify-note').textContent = t(verify ? 'batchVerifyOn' : 'batchVerifyOff');
  if (typeof window.showDirectoryPicker !== 'function') $('#every-file').hidden = false; // si salverà nei download
  if (!done.length) for (const button of document.querySelectorAll('[data-action="document"], [data-action="files"]')) button.disabled = true;

  const list = $('#items');
  for (const item of items) {
    const li = document.createElement('li');
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = item.title || item.url || '—';
    const host = document.createElement('div');
    host.className = 'host';
    host.textContent = hostOf(item.url);
    if (item.id) {
      const img = document.createElement('img');
      img.className = 'thumb';
      img.alt = '';
      li.append(img, title, host);
      const open = document.createElement('a');
      open.href = `editor.html?id=${item.id}`;
      open.target = '_blank';
      open.textContent = t('batchOpenEditor');
      li.append(open);
      if (item.stopped) li.append(note(t('batchPartial')));
      thumbnailOf(item.id).then((url) => { if (url) img.src = url; });
    } else if (item.parts) {
      li.append(title, host, note(t('batchLong', String(item.parts))));
    } else {
      li.className = 'skipped';
      const why = document.createElement('div');
      why.className = 'why';
      why.textContent = t(item.skipped || 'batchSkipFailed');
      li.append(title, host, why);
    }
    list.append(li);
  }

  $('[data-action="document"]').addEventListener('click', () => work(toDocument));
  $('[data-action="files"]').addEventListener('click', () => work(() => toFiles($('#format').value)));
  $('[data-action="download-settings"]').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://settings/downloads' }));
  $('[data-action="keep-only"]').addEventListener('click', () => askKeep(true));
  $('[data-action="keep-no"]').addEventListener('click', () => askKeep(false));
  $('[data-action="keep-yes"]').addEventListener('click', () => work(keepOnlyNew));
  // Le pagine lunghe sono già nel documento: se c'erano altre pagine, lo si dice subito
  if (long.length) offerKeep();
}

// --- «Tieni solo queste» ---

function offerKeep() {
  if (!before.length) return;
  $('#keep-text').textContent = before.length === 1 ? t('docHadPagesOneEditor') : t('docHadPagesEditor', String(before.length));
  $('#keep-ask').textContent = before.length === 1 ? t('keepOnlyAskOne') : t('keepOnlyAsk', String(before.length));
  $('#keep').hidden = false;
  askKeep(false);
}

function askKeep(asking) {
  $('#keep-offer').hidden = asking;
  $('#keep-confirm').hidden = !asking;
}

async function keepOnlyNew() {
  await removePages(before);
  before = [];
  new BroadcastChannel('document').postMessage('changed'); // le schede dell'editor già aperte aggiornano il pannello
  $('#keep').hidden = true;
  status(t('keptOnlyNew'));
}

function note(text) {
  const div = document.createElement('div');
  div.className = 'note';
  div.textContent = text;
  return div;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

// Miniatura: la parte alta dell'immagine, come quelle del documento
async function thumbnailOf(id) {
  const capture = await loadCapture(id);
  if (!capture) return null;
  const canvas = await buildBase(capture);
  const blob = await thumbnail(canvas);
  return URL.createObjectURL(blob);
}

function thumbnail(canvas) {
  const scale = Math.min(1, THUMB_WIDTH / canvas.width);
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(canvas.width * scale));
  small.height = Math.max(1, Math.min(Math.round(canvas.height * scale), 520));
  const ctx = small.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, small.width, small.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, canvas.width, small.height / scale, 0, 0, small.width, small.height);
  return new Promise((resolve) => small.toBlob(resolve, 'image/jpeg', 0.85));
}

// Il testo della pagina portato sui pixel dell'immagine, come fa l'editor (placeWords)
function wordsOf(capture) {
  const { scale, words } = capture.text || {};
  if (!words) return [];
  return words.map((word) => ({ t: word.t, s: word.s, x: word.x * scale, y: word.y * scale, w: word.w * scale, h: word.h * scale }));
}

let busy = false;
async function work(task) {
  if (busy) return;
  busy = true;
  for (const button of document.querySelectorAll('.actions button')) button.disabled = true;
  try {
    await task();
  } catch (error) {
    console.error(error);
    status(t('errorFailed', error.message));
  } finally {
    busy = false;
    for (const button of document.querySelectorAll('.actions button')) button.disabled = false;
  }
}

function status(text) {
  $('#status').textContent = text;
  $('#status').hidden = false;
}

// Tutte le catture in fondo al documento, nell'ordine delle schede
async function toDocument() {
  const done = items.filter((item) => item.id);
  let added = 0;
  for (const [index, item] of done.entries()) {
    status(t('batchWorking', String(index + 1), String(done.length)));
    const capture = await loadCapture(item.id);
    if (!capture) continue;
    const canvas = await buildBase(capture);
    await savePage({
      id: crypto.randomUUID(),
      order: Date.now() + index, // dopo tutte le altre, e fra loro nell'ordine delle schede
      created: Date.now(),
      captured: capture.captured ?? capture.created,
      blob: await encode(canvas, 'png'),
      thumb: await thumbnail(canvas),
      width: canvas.width,
      height: canvas.height,
      unit: capture.dpr || 1,
      title: capture.title || '',
      url: capture.url || '',
      words: wordsOf(capture),
    });
    added++;
  }
  new BroadcastChannel('document').postMessage('changed'); // le schede dell'editor già aperte aggiornano il pannello
  status(t('batchAddedToDocument', String(added)));
  // Il documento si gestisce nell'editor: lo si apre con la barra delle miniature, e lì c'è anche l'avviso
  // sulle pagine di prima
  const here = await chrome.tabs.getCurrent();
  await chrome.tabs.create({ url: `editor.html?batch=${new URLSearchParams(location.search).get('run')}&added=${added}#document`, index: here ? here.index + 1 : undefined, openerTabId: here?.id });
}

// Un file per cattura. Con gli strumenti di verifica accesi: timbro, proprietà, nome con il sito e un file con
// tutte le impronte; spenti, i nomi sono solo numeri (come nell'editor, il nome non rivela da dove viene
// l'immagine).
// Dove: la persona sceglie una cartella con la finestra di Chrome (una sola finestra per tutta la serie, che si
// apre sull'ultima cartella usata) e Picantex ci crea dentro una sottocartella per questo salvataggio. Il
// permesso di scriverci vale solo per questa pagina; nessun permesso nuovo nell'estensione.
// Riserva, dove la finestra della cartella non c'è (Brave, per esempio): una cartella nuova dentro i download.
// Lì, se in Chrome è accesa «Chiedi dove salvare ciascun file», Chrome apre la sua finestra per ogni file
// (l'impostazione dell'utente vince, e un'estensione non la può leggere): chi cambia nome trova nelle impronte
// il nome scelto; chi chiude la finestra senza salvare ferma la serie.
async function toFiles(format) {
  // La finestra della cartella si apre solo subito dopo il clic: va chiesta prima di tutto il resto
  const picked = await chooseFolder();
  if (picked === null) return; // finestra chiusa senza scegliere: non succede niente
  const verify = await verifyEnabled();
  const stamp = timeStamp();
  let save;
  let where;
  if (picked) {
    const folder = await picked.getDirectoryHandle(await freeName(picked, `Picantex ${stamp}`), { create: true });
    save = (blob, file) => writeFile(folder, blob, file);
    where = `${picked.name}/${folder.name}`;
  } else {
    $('#every-file').hidden = false;
    const folder = `Picantex/${stamp}`;
    save = (blob, file) => quietDownload(blob, `${folder}/${file}`);
    where = folder;
  }
  const extension = format === 'jpeg' ? 'jpg' : format;
  const done = items.filter((item) => item.id);
  const fingerprints = [];
  let saved = 0;
  for (const [index, item] of done.entries()) {
    status(t('batchWorking', String(index + 1), String(done.length)));
    const capture = await loadCapture(item.id);
    if (!capture) continue;
    const unit = capture.dpr || 1;
    const meta = { url: capture.url, title: capture.title, captured: capture.captured ?? capture.created };
    let image = await buildBase(capture);
    let words = format === 'pdf' ? wordsOf(capture) : undefined;
    if (verify) ({ canvas: image, words } = addStamp(image, meta, unit, words));
    let blob = await encode(image, format, unit, words, verify ? pdfInfo(meta) : undefined);
    if (verify) blob = await embedStamp(blob, format, meta);
    const number = String(index + 1).padStart(2, '0');
    const name = verify ? clip(`${number} ${safeName(hostOf(capture.url))} ${safeName(capture.title)}`, 120) : number;
    const file = `${name}.${extension}`;
    const result = await save(blob, file);
    if (result.cancelled) {
      status(t(verify ? 'batchSaveCancelledStamp' : 'batchSaveCancelled', String(saved), String(done.length)));
      return;
    }
    if (verify) fingerprints.push(`${await sha256(blob)}  ${result.name || file}`);
    saved++;
  }
  // Le impronte di tutti i file, nel formato di sha256sum: «sha256sum -c» le controlla tutte insieme
  if (fingerprints.length) {
    const result = await save(new Blob([`${fingerprints.join('\n')}\n`], { type: 'application/octet-stream' }), 'impronte.sha256');
    if (result.cancelled) {
      status(t('batchSaveCancelledStamp', String(saved), String(done.length)));
      return;
    }
  }
  status(t(picked ? 'batchSavedFolder' : 'batchSavedFiles', String(saved), where));
}

// La finestra di Chrome per scegliere una cartella. Risponde con la cartella, con null se la finestra è stata
// chiusa senza scegliere, con undefined dove la finestra non esiste (allora si salva nei download).
// L'id fa riaprire la finestra sull'ultima cartella scelta qui; la prima volta parte dai download.
async function chooseFolder() {
  if (typeof window.showDirectoryPicker !== 'function') return undefined;
  try {
    return await window.showDirectoryPicker({ id: 'picantex-tabs', mode: 'readwrite', startIn: 'downloads' });
  } catch (error) {
    if (error?.name === 'AbortError') return null;
    console.error(error);
    return undefined;
  }
}

// Scrive un file nella cartella scelta, senza mai sovrascriverne uno che c'è già: «nome (2).png»
async function writeFile(folder, blob, file) {
  const name = await freeName(folder, file);
  const writable = await (await folder.getFileHandle(name, { create: true })).createWritable();
  await writable.write(blob);
  await writable.close();
  return { name };
}

async function freeName(folder, name) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let n = 2; await taken(folder, candidate); n++) candidate = `${base} (${n})${extension}`;
  return candidate;
}

async function taken(folder, name) {
  for (const kind of ['getFileHandle', 'getDirectoryHandle']) {
    try {
      await folder[kind](name);
      return true;
    } catch {
      // non c'è, o è dell'altro tipo
    }
  }
  return false;
}

// Nel nome di un file restano lettere, cifre, spazi e pochi segni sicuri: Chrome e i sistemi operativi
// rifiutano molti caratteri (& : / ? … su Windows, certi segni su Chrome stesso)
function safeName(text = '') {
  return clip(String(text).normalize('NFC').replace(/[^\p{L}\p{N} ._()-]+/gu, ' ').replace(/\s+/g, ' '), 80);
}

// Accorcia all'ultima parola intera (non «…chi compra D»), senza spazi, punti o trattini in fondo
function clip(text, max) {
  let out = text.trim();
  if (out.length > max) {
    const cut = out.slice(0, max + 1);
    const space = cut.lastIndexOf(' ');
    out = space > max / 2 ? cut.slice(0, space) : out.slice(0, max);
  }
  return out.replace(/^[ .]+|[ .-]+$/g, '');
}

// Scarica un file e aspetta che sia finito. Risponde { name } con il nome che il file ha davvero (cambia se
// nella finestra di Chrome se ne sceglie un altro) oppure { cancelled: true } se la finestra è stata chiusa
// senza salvare: in quel caso Chrome annulla il download o lo cancella del tutto dall'elenco.
function quietDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    chrome.downloads.download({ url, filename, saveAs: false, conflictAction: 'uniquify' }, (id) => {
      if (chrome.runtime.lastError || id === undefined) {
        URL.revokeObjectURL(url);
        reject(new Error(chrome.runtime.lastError?.message || t('errorDownload')));
        return;
      }
      let settled = false;
      const finish = async (state, error) => {
        if (settled) return;
        settled = true;
        chrome.downloads.onChanged.removeListener(changed);
        chrome.downloads.onErased.removeListener(erased);
        URL.revokeObjectURL(url);
        if (state === 'complete') {
          const [item] = await chrome.downloads.search({ id }).catch(() => []);
          resolve({ name: item?.filename ? item.filename.split(/[\\/]/).pop() : '' });
        } else if (state === 'erased' || error === 'USER_CANCELED') {
          resolve({ cancelled: true });
        } else {
          reject(new Error(t('errorDownload')));
        }
      };
      const changed = (delta) => {
        if (delta.id === id && delta.state && delta.state.current !== 'in_progress') finish(delta.state.current, delta.error?.current);
      };
      const erased = (erasedId) => {
        if (erasedId === id) finish('erased');
      };
      chrome.downloads.onChanged.addListener(changed);
      chrome.downloads.onErased.addListener(erased);
      // Se nel frattempo era già finito, non arriverà più nessun avviso
      chrome.downloads.search({ id }).then(([item]) => {
        if (item && item.state !== 'in_progress') finish(item.state, item.error);
      }).catch(() => {});
    });
  });
}
