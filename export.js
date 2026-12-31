// Esportazione: immagine finale, conversione nel formato scelto e download.
import { t } from './i18n.js';
import { POINTS_PER_CSS_PIXEL, canvasToPdf } from './pdf.js';
import { drawScene } from './shapes.js';

const JPEG_QUALITY = 0.92;

// Disegna schermata e annotazioni su un canvas nuovo, limitato all'area di ritaglio. rows: solo le prime righe (per la
// miniatura basta la cima, e un'immagine lunghissima non si ridisegna tutta a ogni segno)
export function compose({ base, objects, crop }, rows = crop.h) {
  const canvas = document.createElement('canvas');
  canvas.width = crop.w;
  canvas.height = Math.max(1, Math.min(crop.h, Math.ceil(rows)));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.translate(-crop.x, -crop.y);
  drawScene(ctx, base, objects, null, canvas.height < crop.h ? { y: crop.y, h: canvas.height } : null);
  return canvas;
}

// format: 'png' | 'jpeg' | 'pdf'; unit: pixel dell'immagine per pixel CSS della pagina;
// words: il testo che vi si legge, che nel PDF diventa cercabile (vedi pdf.js); info: le proprietà del PDF;
// options.light: PDF leggero, con le immagini in JPEG («Ottimizza»)
export async function encode(canvas, format, unit = 1, words = undefined, info = undefined, options = undefined) {
  if (format === 'pdf') return canvasToPdf(canvas, unit / POINTS_PER_CSS_PIXEL, words, info, options);
  const type = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, JPEG_QUALITY));
  if (!blob) throw new Error(t('errorTooLarge'));
  return blob;
}

// Quanto pesa un file, da dire dopo il salvataggio: «6,2 MB», «340 kB»
export function fileSize(bytes) {
  const number = (value) => new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumFractionDigits: 1 }).format(value);
  return bytes >= 1e6 ? `${number(bytes / 1e6)} MB` : `${number(Math.max(1, Math.round(bytes / 1e3)))} kB`;
}

// Il peso del PDF, scelto nella tendina di Salva (Radu, 2/12: una scelta che si vede prima di salvare, non un pulsante
// che compare dopo): «Pieno» (immagini senza perdita, fedeli), «Leggero» (immagini in JPEG, il vecchio «Ottimizza»),
// «Per email» (leggero e, se serve, con meno pixel per stare sotto EMAIL_TARGET; mai sotto il limite di leggibilità di
// pdf.js). Vale per tutti i PDF salvati dall'editor e dalla raccolta, in ogni scheda.
export const WEIGHTS = ['full', 'light', 'email'];
export const pdfWeight = () => (WEIGHTS.includes(localStorage.getItem('weight')) ? localStorage.getItem('weight') : 'full');
export const setPdfWeight = (weight) => localStorage.setItem('weight', weight);

// Oltre questo peso un PDF non passa come allegato in molte caselle email (con la codifica degli allegati cresce di
// un terzo): l'avviso dopo il salvataggio lo dice (riscontro di Cacao Design, 1/12). «Per email» punta a 7,5 MB: con
// la codifica il messaggio resta sotto i 10 MB, il limite delle caselle più strette (Radu, 1/12: "un filo sotto").
export const HEAVY_PDF = 10e6;
const EMAIL_TARGET = 7.5e6;

// Fa il PDF con il peso scelto. make(options) prepara il PDF con { light, shrink } e lo restituisce come blob.
// «Per email»: prima leggero; se pesa più di EMAIL_TARGET si rifà con meno pixel per lato, calcolati dal peso appena
// ottenuto (il peso delle immagini JPEG va più o meno con il numero di pixel). Dà { blob, shrunk }.
export async function weighedPdf(make, weight = pdfWeight()) {
  const blob = await make({ light: weight !== 'full' });
  if (weight !== 'email' || blob.size <= EMAIL_TARGET) return { blob, shrunk: false };
  const shrink = Math.min(0.9, 0.95 * Math.sqrt(EMAIL_TARGET / blob.size));
  return { blob: await make({ light: true, shrink }), shrunk: true };
}

// Che cosa aggiungere all'avviso dopo aver salvato un PDF di "size" byte con il peso "weight": { note, action } o
// null. Troppo pesante per l'email: lo dice e propone «Salva per email» (redo('email') rifà il PDF); se era già «Per
// email», dice che più leggero diventerebbe difficile da leggere. Ridotto per l'email e sotto il limite: lo dice.
export function weightNotice(size, weight, shrunk, redo) {
  if (size <= HEAVY_PDF) return shrunk ? { note: t('pdfForEmail'), action: null } : null;
  if (weight === 'email') return { note: t('pdfCannotShrink'), action: null };
  return { note: t('pdfHeavy'), action: { label: t('saveForEmail'), run: () => redo('email') } };
}

// Data e ora di adesso nella forma usata nei nomi dei file: 2026-10-11_15-30-00
export function timeStamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  return `${date}_${time}`;
}

// Nome proposto nella finestra di salvataggio. url: l'indirizzo della pagina, solo con gli strumenti di
// verifica accesi, e allora il nome dice anche il sito. Spenti, il nome non rivela da dove viene l'immagine.
export function buildFileName(format, url = '') {
  let host = '';
  try {
    if (url) host = new URL(url).hostname.replace(/^www\./, '').replace(/[^a-z0-9.-]/gi, '');
  } catch {
    // Pagina senza indirizzo utilizzabile: il nome resta senza sito
  }
  const extension = format === 'jpeg' ? 'jpg' : format;
  return `screenshot_${host ? `${host}_` : ''}${timeStamp()}.${extension}`;
}

// Chiede sempre all'utente dove salvare. Risolve con il nome del file scritto, che l'utente può aver
// cambiato nella finestra di salvataggio, oppure false se ha annullato.
export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    let settled = false;
    let downloadId;
    // state ed error sono quelli di chrome.downloads: 'complete', 'interrupted', 'USER_CANCELED'...
    const settle = (state, error) => {
      if (settled || state === 'in_progress') return;
      settled = true;
      URL.revokeObjectURL(url);
      if (state === 'complete') {
        chrome.downloads.search({ id: downloadId }, ([item]) => resolve(item?.filename.split(/[\\/]/).pop() || filename));
      } else if (/cancel/i.test(error)) resolve(false);
      else reject(new Error(error || t('errorDownload')));
    };

    chrome.downloads.download({ url, filename, saveAs: true }, (id) => {
      downloadId = id;
      if (id === undefined) return settle('interrupted', chrome.runtime.lastError?.message);
      chrome.downloads.onChanged.addListener(function onChanged(delta) {
        if (delta.id !== id || !delta.state) return;
        if (delta.state.current !== 'in_progress') chrome.downloads.onChanged.removeListener(onChanged);
        settle(delta.state.current, delta.error?.current);
      });
      // Nel caso il download sia già finito prima che l'ascolto fosse attivo
      chrome.downloads.search({ id }, ([item]) => item && settle(item.state, item.error));
    });
  });
}
