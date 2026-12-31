// Lettore dei PDF condiviso (1.10): la pagina dei PDF e il pannello del documento ci chiedono le pagine di un PDF
// come immagini, con il loro testo. A leggere è PDF.js, chiuso nelle pagine isolate pdf-sandbox.html (vedi lì);
// qui si tiene il colloquio con loro e si controlla ciò che restituiscono.
// - Più lettori in parallelo (uno per processore, al massimo MAX_LANES): le pagine si disegnano insieme.
// - Una pagina che non torna entro il limite di tempo fa fallire la richiesta con l'errore 'stuck'; quel
//   lettore si ricarica e riapre il PDF da solo, così le richieste successive funzionano.
import { POINTS_PER_CSS_PIXEL } from './pdf.js';

// Pixel per pixel CSS delle pagine «grandi»: due, come una cattura su uno schermo ad alta densità.
// Un foglio A4 diventa un'immagine di 1588 × 2246 pixel.
export const UNIT = 2;
export const PAGE_SCALE = UNIT / POINTS_PER_CSS_PIXEL; // pixel per punto tipografico
// Gli stessi limiti di pdf-sandbox.js, per sapere in anticipo quanto sarà grande una pagina
const MAX_PIXELS = 40_000_000;
// Limiti per ciò che arriva dalla pagina isolata
const MAX_PAGES = 5000;
const MAX_WORDS = 100000;
const MAX_WORD = 500;
const MAX_LANES = 4;
export const PAGE_LIMIT = 30000;

// Quanto manca, a parole: «40 s», «3 min»
export const timeLeft = (ms) => (ms < 60000 ? `${Math.max(5, Math.round(ms / 5000) * 5)} s` : `${Math.round(ms / 60000)} min`);

// Misura in pixel di una pagina disegnata a PAGE_SCALE, come la calcola la pagina isolata
export function pageSize({ width, height }, scale = PAGE_SCALE) {
  const fit = Math.min(scale, Math.sqrt(MAX_PIXELS / (width * height)));
  return { width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)), unit: fit * POINTS_PER_CSS_PIXEL };
}

// Ciò che torna dalla pagina isolata si controlla campo per campo: un PDF costruito ad arte non
// deve poter far arrivare qui altro che un'immagine e delle parole
function cleanPage(result) {
  const number = (value) => typeof value === 'number' && Number.isFinite(value);
  const image = (result?.blob instanceof Blob && /^image\/(png|jpeg)$/.test(result.blob.type))
    || (result?.bitmap instanceof ImageBitmap);
  const ok = image && number(result.width) && number(result.height) && number(result.scale) && result.scale > 0;
  if (!ok) throw new Error('reader');
  const words = (Array.isArray(result.words) ? result.words.slice(0, MAX_WORDS) : [])
    .filter((word) => word && typeof word.t === 'string' && word.t.length <= MAX_WORD
      && typeof word.s === 'string' && /^[ \n]{0,2}$/.test(word.s) && ['x', 'y', 'w', 'h'].every((key) => number(word[key])))
    .map(({ t: text, s, x, y, w, h }) => ({ t: text, s, x, y, w, h }));
  return {
    blob: result.blob instanceof Blob ? result.blob : undefined,
    bitmap: result.bitmap instanceof ImageBitmap ? result.bitmap : undefined,
    width: result.width, height: result.height, unit: result.scale * POINTS_PER_CSS_PIXEL, words,
    turned: result.turned === true, // c'è anche del testo ruotato, che in words non c'è
  };
}

// Una pagina isolata, con la sua coda di richieste (le esegue una alla volta, nell'ordine)
function createLane(host) {
  const frame = document.createElement('iframe');
  frame.src = 'pdf-sandbox.html';
  frame.title = 'PDF.js';
  frame.hidden = true;
  const waiting = new Map();
  let nextId = 1;
  let markReady;
  let ready = new Promise((resolve) => { markReady = resolve; });
  let opened = null; // { blob, password }: il PDF da riaprire se la pagina va ricaricata
  let opening = Promise.resolve(); // le pagine si chiedono solo a PDF aperto

  const onMessage = (event) => {
    if (event.source !== frame.contentWindow) return;
    const data = event.data || {};
    if (data.ready) return markReady();
    const pending = waiting.get(data.id);
    if (!pending) return;
    waiting.delete(data.id);
    if (data.error !== undefined) pending.reject(new Error(String(data.error)));
    else pending.resolve(data.result);
  };
  window.addEventListener('message', onMessage);
  // La pagina isolata annuncia di essere pronta appena parte; se fosse partita prima, glielo si chiede
  frame.addEventListener('load', () => frame.contentWindow?.postMessage({ ping: true }, '*'));
  host.append(frame);

  const ask = async (action, request, transfer = []) => {
    await ready;
    const id = nextId++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      frame.contentWindow.postMessage({ id, action, ...request }, '*', transfer);
    });
  };

  const open = (blob, password) => {
    const done = (async () => {
      const data = await blob.arrayBuffer();
      const result = await ask('open', { data, password }, [data]);
      opened = { blob, password };
      return result;
    })();
    opening = done.catch(() => {});
    return done;
  };

  // Ricarica la pagina isolata (una pagina del PDF la tiene occupata) e riapre il PDF
  const restart = async () => {
    for (const pending of waiting.values()) pending.reject(new Error('reader'));
    waiting.clear();
    ready = new Promise((resolve) => { markReady = resolve; });
    frame.src = 'pdf-sandbox.html';
    if (opened) await open(opened.blob, opened.password);
  };

  return {
    get busy() { return waiting.size; },
    open,
    restart,
    async render(request, limit) {
      await opening;
      let timer;
      const timeout = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('stuck')), limit); });
      try {
        return await Promise.race([ask('render', request), timeout]);
      } catch (error) {
        if (error.message === 'stuck') restart().catch((again) => console.warn('lettore', again));
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      for (const pending of waiting.values()) pending.reject(new Error('reader'));
      waiting.clear();
      window.removeEventListener('message', onMessage);
      frame.remove();
    },
  };
}

// Quanti lettori in parallelo: uno per processore, lasciandone uno al resto del computer
export const laneCount = () => Math.max(1, Math.min(MAX_LANES, (navigator.hardwareConcurrency || 2) - 1));

// Un lettore di PDF: lanes pagine isolate che lavorano insieme sullo stesso PDF.
// open(blob, password) → { pages, sizes } (sizes in punti); render(number, options) → { blob | bitmap, width,
// height, unit, words }. options: scale (pixel per punto, di serie PAGE_SCALE), text (anche il testo), textScale (le sue misure, di
// serie quelle dell'immagine), type
// ('image/png' o 'image/jpeg') oppure bitmap: true (un'immagine pronta da disegnare, senza comprimerla), limit.
export function createReader({ host = document.body, lanes = laneCount() } = {}) {
  const all = [createLane(host)];
  let extra = lanes - 1; // le altre si aprono solo quando servono (molte pagine da disegnare)
  let current = null; // il PDF aperto: { blob, password }

  const grow = async () => {
    if (extra <= 0 || !current) return;
    extra--;
    const lane = createLane(host);
    all.push(lane);
    await lane.open(current.blob, current.password).catch((error) => {
      console.warn('lettore in più', error);
      all.splice(all.indexOf(lane), 1);
      lane.close();
    });
  };

  return {
    async open(blob, password) {
      current = null;
      // Un PDF nuovo: si torna a un lettore solo, che lo apre; gli altri si aggiungono quando servono
      for (const lane of all.splice(1)) lane.close();
      extra = lanes - 1;
      const result = await all[0].open(blob, password);
      current = { blob, password };
      const sizes = Array.isArray(result?.sizes) ? result.sizes.slice(0, MAX_PAGES) : [];
      return {
        pages: sizes.length,
        sizes: sizes.map(({ width, height }) => ({ width: Number(width) || 595, height: Number(height) || 842 })),
      };
    },
    async render(number, { scale = PAGE_SCALE, text = false, textScale = scale, type = 'image/png', bitmap = false, limit = PAGE_LIMIT } = {}) {
      // Il lettore meno occupato; se sono tutti al lavoro se ne apre un altro, finché ce n'è
      let lane = all.reduce((best, one) => (one.busy < best.busy ? one : best));
      if (lane.busy > 0 && extra > 0) {
        await grow();
        lane = all.reduce((best, one) => (one.busy < best.busy ? one : best));
      }
      return cleanPage(await lane.render({ page: number, scale, text, textScale, type, bitmap }, limit));
    },
    close() {
      for (const lane of all.splice(0)) lane.close();
      current = null;
    },
  };
}
