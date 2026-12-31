// Fantasma: cancellare tutto ciò che Chrome tiene per Picantex e che non si è salvato in un file (Radu, 30/12/2026). Restano i file,
// le preferenze e i dossier. Lo fa la sua pagina (ghost.js), e il servizio se la pagina si chiude a metà. In incognito Picantex vede
// solo il lavoro fatto lì (manifest: "split"), e si cancella solo quello; chrome.storage invece è lo stesso per le due parti, e le cose
// dell'incognito vi sono segnate.
import { countAll, eraseAll } from './store.js';

// Ciò che si cercava in una scheda dell'editor, in chrome.storage.session (vedi find.js)
export const findKey = (tabId) => `find:${tabId}`;
// Dove le versioni prima della 1.14 copiavano le note durante un aggiornamento, in chrome.storage.local: lo legge chi arriva da lì
// (vedi background.js). Dalla 1.14 la copia sta nell'archivio (vedi store.js)
export const CARRIED = 'notesCarried';
// In chrome.storage.local: si è cominciato a cancellare e non si è finito
const STARTED = 'vanishing';
const INCOGNITO = chrome.extension.inIncognitoContext;
const isNote = (key) => key.startsWith('note:');

async function forgetSession() {
  const held = await chrome.storage.session.get(null);
  // updateReady: c'è un aggiornamento pronto, non è una traccia (vedi carryNotes in background.js)
  const mine = INCOGNITO
    ? Object.keys(held).filter((key) => held[key]?.incognito || key === 'incognitoExportedAt')
    : Object.keys(held).filter((key) => key !== 'updateReady');
  if (INCOGNITO) for (const { id } of await chrome.tabs.query({})) mine.push(findKey(id));
  await chrome.storage.session.remove(mine);
}

async function forgetLocal() {
  const kept = Object.keys(await chrome.storage.local.get(null));
  await chrome.storage.local.remove([CARRIED, 'notesExportedAt', ...kept.filter(isNote)]);
}

// I file salvati da Picantex, tolti dall'elenco dei download di Chrome: i file restano dove sono
async function forgetDownloads() {
  const all = await chrome.downloads.search({ limit: 0 });
  for (const { id } of all.filter((one) => one.byExtensionId === chrome.runtime.id && one.state !== 'in_progress')) await chrome.downloads.erase({ id });
}

// Cancella tutto e controlla. overwritten: è riuscito anche a scrivere sopra ai dati vecchi nei file di Chrome (serve posto sul disco); in
// incognito non serve, sono solo in memoria
export async function vanish() {
  if (!INCOGNITO) await chrome.storage.local.set({ [STARTED]: true });
  await forgetSession();
  if (!INCOGNITO) await forgetLocal();
  let overwritten = true;
  try {
    await eraseAll({ overwrite: !INCOGNITO });
  } catch (error) {
    console.error(error);
    overwritten = false;
    await eraseAll({ overwrite: false });
  }
  await forgetDownloads();
  const left = Object.values(await countAll()).reduce((sum, count) => sum + count, 0);
  if (left) throw new Error(String(left));
  if (!INCOGNITO) await chrome.storage.local.remove(STARTED);
  return { overwritten };
}

// La pagina, Picantex o Chrome si sono chiusi a metà: si finisce qui. Ci si prova una volta sola: se il segno restasse, a un avvio dopo
// si cancellerebbe anche il lavoro fatto nel frattempo
export async function finishVanish() {
  if (INCOGNITO || !(await chrome.storage.local.get(STARTED))[STARTED]) return;
  try {
    await vanish();
  } finally {
    await chrome.storage.local.remove(STARTED);
  }
}
