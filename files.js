// Salvare più file insieme (vedi batch.js e la raccolta in document.js): la persona sceglie una cartella con la
// finestra di Chrome e Picantex ci crea dentro una sottocartella; dove la finestra non c'è, una cartella nuova nei
// download. Nomi dei file puliti e mai sovrascritti.
import { t } from './i18n.js';

// La finestra di Chrome per scegliere una cartella. Risponde con la cartella, con null se la finestra è stata
// chiusa senza scegliere, con undefined dove la finestra non esiste (allora si salva nei download).
// L'id fa riaprire la finestra sull'ultima cartella scelta qui; la prima volta parte dai download.
export async function chooseFolder(id) {
  if (typeof window.showDirectoryPicker !== 'function') return undefined;
  try {
    return await window.showDirectoryPicker({ id, mode: 'readwrite', startIn: 'downloads' });
  } catch (error) {
    if (error?.name === 'AbortError') return null;
    console.error(error);
    return undefined;
  }
}

// Scrive un file nella cartella scelta, senza mai sovrascriverne uno che c'è già: «nome (2).png»
export async function writeFile(folder, blob, file) {
  const name = await freeName(folder, file);
  const writable = await (await folder.getFileHandle(name, { create: true })).createWritable();
  await writable.write(blob);
  await writable.close();
  return { name };
}

export async function freeName(folder, name) {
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
// Il sito di un indirizzo, senza «www.»
export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

// Da dove viene un'immagine, per le righe della raccolta: { kind, name }. address: l'indirizzo della pagina o del file aperto
// da una scheda; per le pagine di Chrome e delle estensioni, che un sito non ce l'hanno, name è il titolo.
export function originOf(address, title = '') {
  let url;
  try {
    url = new URL(address);
    if (url.protocol === 'blob:') url = new URL(url.origin);
  } catch {
    return { kind: 'computer', name: '' };
  }
  if (url.protocol === 'clipboard:') return { kind: 'clipboard', name: '' };
  if (/^https?:$/.test(url.protocol)) return { kind: 'site', name: hostOf(url.href) };
  if (url.protocol === 'file:') return { kind: 'computer', name: '' };
  return { kind: 'page', name: title || url.href };
}

// Un'immagine trascinata da una pagina web arriva come file, con accanto il suo indirizzo: viene da quel sito, non dal computer.
// Prima quello dell'immagine: se fa da link, l'altro è la pagina a cui porta. Si legge subito, nell'evento.
export function draggedFrom(data) {
  if (data.files.length !== 1) return undefined;
  const picture = new DOMParser().parseFromString(data.getData('text/html'), 'text/html').querySelector('img')?.getAttribute('src');
  return [picture, data.getData('text/uri-list')].find((address) => /^https?:/i.test(address || ''));
}

export function safeName(text = '') {
  return clip(String(text).normalize('NFC').replace(/[^\p{L}\p{N} ._()-]+/gu, ' ').replace(/\s+/g, ' '), 80);
}

// Accorcia all'ultima parola intera (non «…chi compra D»), senza spazi, punti o trattini in fondo
export function clip(text, max) {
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
export function quietDownload(blob, filename) {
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
