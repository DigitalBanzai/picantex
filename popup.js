import { loadLanguage, localizePage, t } from './i18n.js';
import { openFileUrl, tabFileType } from './tab-file.js';
import { countPages } from './store.js';
import { openHelp, setupHints } from './hint.js';
// <notes>
import { firstWords, focusInPanel, listNotes, noteMemory, notesAllowed, pageKey, sideShortcut, siteKey } from './note.js';
// </notes>
await loadLanguage();
localizePage();

// Vista divisa di Chrome: due schede affiancate nella stessa finestra, come Jumpy con l'articolo aperto «Accanto».
// Chrome le dà entrambe per selezionate, e attiva quella su cui si è cliccato per ultima.
const SPLIT_NONE = chrome.tabs.SPLIT_VIEW_ID_NONE ?? -1;
const inSplit = (tab) => tab?.splitViewId !== undefined && tab.splitViewId !== SPLIT_NONE;
// Picantex può entrare nella scheda (uno script vuoto, che non legge nulla della pagina). Parte subito, senza aspettare
// che la pagina finisca di caricarsi: il menu deve rispondere anche su una pagina lenta.
const canScript = (tab) => chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => true, injectImmediately: true })
  .then(() => true, () => false);
// La scheda da catturare: quella attiva. Nella vista divisa, se la metà attiva non si lascia catturare (Jumpy, una pagina
// di Chrome) e l'altra sì, l'altra: l'articolo accanto a Jumpy (Radu, 15/12/2026). Chrome dà l'accesso all'altra metà
// solo con il permesso facoltativo delle più schede; senza, il menu dice di cliccare prima lì (vedi più sotto).
const captureTarget = (async () => {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const scriptable = await canScript(active);
  if (scriptable || !inSplit(active)) return { tab: active, scriptable, split: false };
  const other = (await chrome.tabs.query({ windowId: active.windowId })).find((tab) => tab.splitViewId === active.splitViewId && tab.id !== active.id);
  if (other && await canScript(other)) return { tab: other, scriptable: true, split: true };
  return { tab: active, scriptable: false, split: true };
})();

// I comandi vanno collegati subito: ciò che segue aspetta l'archivio e non deve ritardarli

// Avvia la cattura scelta sulla scheda da catturare (vedi captureTarget), poi chiude il popup
for (const button of document.querySelectorAll('button[data-mode]')) {
  button.addEventListener('click', async () => {
    const { tab } = await captureTarget;
    const { mode, seconds } = button.dataset;
    await chrome.runtime.sendMessage({ type: 'capture', mode, seconds: Number(seconds) || undefined, tabId: tab.id });
    window.close();
  });
}

// Più schede selezionate nella finestra: le si cattura tutte, una dopo l'altra (vedi captureTabs in background.js).
// Il permesso di accedere ai siti si chiede la prima volta, da una pagina che spiega a cosa serve (batch.html)
const highlighted = (await chrome.tabs.query({ currentWindow: true, highlighted: true })).sort((a, b) => a.index - b.index);
// Le due metà di una vista divisa risultano entrambe selezionate, ma non le ha scelte l'utente: non contano come più
// schede (Radu, 15/12/2026), quando una delle due non si può catturare per intero (Jumpy, una pagina di Chrome). Se sono
// due siti, sì: «Cattura le 2 schede affiancate», tutte e due a pagina intera (Radu, 21/12). L'indirizzo dell'altra metà
// Chrome lo fa leggere solo con il permesso delle più schede: senza, non si sa se è un sito, e il pulsante non compare.
// Se ne ha selezionate altre con Ctrl+clic, contano tutte, come sempre.
const front = highlighted.find((tab) => tab.active);
const splitOnly = inSplit(front) && highlighted.every((tab) => tab.splitViewId === front.splitViewId);
const isWeb = (tab) => /^(https?|file):/i.test(tab?.url || '');
const twoSites = splitOnly && highlighted.length === 2 && highlighted.every(isWeb);
const selectedTabs = splitOnly && !twoSites ? [front] : highlighted;
const tabsButton = document.querySelector('#tabs-capture');
if (selectedTabs.length > 1) {
  tabsButton.querySelector('b').textContent = twoSites ? t('popupTabsSplit') : t('popupTabs', String(selectedTabs.length));
  tabsButton.hidden = false;
  document.querySelector('#work-while-row').hidden = false;
}
// «Continua a lavorare mentre cattura»: la serie usa una finestra di cattura tutta sua (spento di serie)
const workWhile = document.querySelector('#work-while');
workWhile.addEventListener('change', () => chrome.storage.local.set({ workWhileCapturing: workWhile.checked }));
workWhile.checked = (await chrome.storage.local.get('workWhileCapturing')).workWhileCapturing === true;
tabsButton.addEventListener('click', async () => {
  const ids = selectedTabs.map((tab) => tab.id);
  if (await chrome.permissions.contains({ origins: ['<all_urls>'] })) {
    await chrome.runtime.sendMessage({ type: 'capture-tabs', tabIds: ids });
  } else {
    await chrome.tabs.create({ url: `batch.html?ask=${ids.join(',')}` });
  }
  window.close();
});

// Apre Picantex senza catturare: dall'editor si aprono immagini, PDF, il documento e i dossier
document.querySelector('[data-open]').addEventListener('click', async () => {
  await chrome.tabs.create({ url: 'editor.html' });
  window.close();
});

// Un PDF o un'immagine aperti direttamente in Chrome si possono solo fotografare: con Picantex si hanno
// tutte le pagine e il testo del PDF, o l'immagine originale. Le voci compaiono solo lì (vedi più sotto).
for (const button of document.querySelectorAll('[data-tab-file]')) {
  button.addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = openFileUrl(button.dataset.tabFile, tab.url, tab.title, tab.id);
    await chrome.tabs.create({ url, index: tab.index + 1, openerTabId: tab.id });
    window.close();
  });
}

// Interruttore dei riquadri che scorrono: resta salvato e vale per le catture da qui in avanti
const panels = document.querySelector('#panels');
panels.addEventListener('change', () => chrome.storage.local.set({ panels: panels.checked }));
panels.checked = (await chrome.storage.local.get('panels')).panels !== false; // acceso di serie (1.10)

// «Senza pubblicità» (1.13): nasconde le pubblicità solo nella cattura; spento di serie, resta salvato
const noAds = document.querySelector('#no-ads');
noAds.addEventListener('change', () => chrome.storage.local.set({ noAds: noAds.checked }));
noAds.checked = (await chrome.storage.local.get('noAds')).noAds === true;

const [current] = await chrome.tabs.query({ active: true, currentWindow: true });

// Sulle pagine di Chrome stesso, sullo store e nelle pagine delle altre estensioni Chrome non lascia entrare
// nessuna estensione: lì si può fotografare solo ciò che si vede. Il menu lo dice subito, invece di farlo scoprire dopo
// la cattura. Nella vista divisa la cattura può andare all'altra metà (vedi captureTarget).
const target = await captureTarget;
// scriptable: la scheda attiva (per le note e la ripresa, che riguardano lei)
const scriptable = target.tab.id === current.id && target.scriptable;
if (!target.scriptable) {
  for (const mode of ['selection', 'element', 'full']) document.querySelector(`.modes [data-mode="${mode}"]`).disabled = true;
  const restricted = document.querySelector('#restricted');
  // Nella vista divisa: come catturare l'altra metà, se è lei quella che serve
  if (target.split) restricted.textContent = t('popupSplitHint');
  restricted.hidden = false;
}

// <notes>
// Note (vedi note.js). Versione gratuita: «Aggiungi una nota» apre il pannello laterale con una nota nuova,
// che cita il testo scelto e ricorda questa pagina. Fascia Dossier: la nota si attacca alla pagina. In cima
// al menu, le note che vengono da questo sito: sulla pagina o nel pannello. In incognito solo le note del
// pannello, e solo quelle prese in incognito.
const SITE_NOTES_SHOWN = 5;
const incognito = Boolean(current.incognito);
const memory = (await noteMemory()) && !incognito;
const allowed = scriptable && notesAllowed(current.url);
// Il pannello si apre subito, nel clic: dopo un'attesa Chrome non lo permetterebbe più
const openPanel = () => chrome.sidePanel.open({ windowId: current.windowId }).catch(() => {});
// Il pannello per scriverci subito: lo apre il servizio, che ha ancora il clic, quando questo menu si è già
// chiuso. Aperto da qui, chiudendosi il menu Chrome ridarebbe la tastiera alla pagina, e scrivendo non si
// scriverebbe nella nota. message: cosa fare insieme (vedi background.js)
const panelToWrite = (message) => {
  chrome.runtime.sendMessage({ ...message, windowId: current.windowId }).catch(() => {});
  window.close();
};
// Nota a margine: una nota a fianco, nel pannello. La crea il servizio (vedi panelNote in background.js)
const sideNote = () => panelToWrite({ type: 'panel-note', tabId: current.id });
const noteSide = document.querySelector('[data-note-side]');
noteSide.addEventListener('click', sideNote);
// Il suggerimento dice anche la scorciatoia, come l'ha impostata l'utente (vedi sideShortcut)
const sideKey = await sideShortcut();
if (sideKey) noteSide.title += ` (${sideKey})`;
// Il pannello laterale (vedi follow.js)
document.querySelector('[data-note-follow]').addEventListener('click', async () => {
  await openPanel();
  window.close();
});
if (notesAllowed(current.url)) {
  const page = pageKey(current.url);
  const site = siteKey(current.url);
  const notes = (await listNotes(incognito)).filter((note) => note.site === site && (memory || note.follow)).sort((a, b) => b.updated - a.updated);
  // Nell'elenco del sito, le note con qualcosa scritto
  const written = notes.filter((note) => note.text.trim());
  if (written.length) showSiteNotes(written, page);
}

// Una nota del pannello: il pannello si apre e porta il cursore su di lei
function openInPanel(note) {
  focusInPanel(note.id, current.windowId);
  panelToWrite({ type: 'open-panel' });
}

function showSiteNotes(notes, page) {
  document.querySelector('#site-notes-head span').textContent = notes.length === 1 ? t('pageNoteSiteOne') : t('pageNoteSiteMany', notes.length);
  const list = document.querySelector('#site-notes-list');
  for (const [index, note] of notes.slice(0, SITE_NOTES_SHOWN).entries()) {
    const button = document.createElement('button');
    const words = document.createElement('b');
    words.textContent = `${index + 1}. ${t('pageNoteQuote', firstWords(note.text))}`;
    const where = document.createElement('small');
    const place = note.page === page ? t('pageNoteThisPage') : note.title || note.url;
    where.textContent = note.follow ? `${t('pageNoteInPanel')} · ${place}` : place;
    button.append(words, where);
    button.addEventListener('click', async () => {
      if (note.follow) {
        await openInPanel(note);
        return;
      }
    });
    const item = document.createElement('li');
    item.append(button);
    list.append(item);
  }
  // Tutte le note del sito ed esportarle: nella versione gratuita stanno nel pannello, con la fascia
  // Dossier nella pagina delle note, già filtrata
  const toAll = async () => {
    if (!memory) return openInPanel(notes[0]);
  };
  if (notes.length > SITE_NOTES_SHOWN) {
    const more = document.createElement('button');
    more.className = 'more';
    more.textContent = t('pageNoteMore', notes.length);
    more.addEventListener('click', toAll);
    list.append(more);
  }
  // Nella versione gratuita il pulsante apre il pannello; con la fascia Dossier esporta
  const toAllButton = document.querySelector('#site-notes-export');
  toAllButton.addEventListener('click', toAll);
  document.querySelector('#site-notes').hidden = false;
}
// </notes>

// Una cattura in corso in questa scheda si può solo fermare: della pagina intera resta la parte già
// catturata, il conto alla rovescia non cattura nulla
const running = await chrome.runtime.sendMessage({ type: 'capture-state', tabId: current.id }).catch(() => null);
if (running) {
  document.body.classList.add('capturing');
  document.querySelector('#stop').hidden = false;
  document.querySelector('#stop-note').textContent = t(running === 'full' ? 'popupStopFull' : 'popupStopDelayed');
}
// Avanzamento: la pagina intera di questa scheda, oppure la serie di schede (anche da un'altra scheda: la serie
// lavora nella sua finestra di cattura). Si aggiorna finché il menu resta aperto.
let batchTab = null;
async function showProgress() {
  const state = await chrome.runtime.sendMessage({ type: 'capture-progress', tabId: current.id }).catch(() => null);
  const box = document.querySelector('#progress');
  const [head, value] = document.querySelectorAll('#progress-head span');
  if (state?.batch) {
    batchTab = state.batch.tabId;
    const { index, total, percent } = state.batch;
    head.textContent = t('progressBatch', String(Math.min(index + 1, total)), String(total));
    value.textContent = `${Math.floor(((index + percent) / total) * 100)}%`;
    document.querySelector('#progress-title').textContent = state.batch.title;
    document.querySelector('#progress .bar i').style.width = `${((index + percent) / total) * 100}%`;
    document.body.classList.add('capturing');
    document.querySelector('#stop').hidden = false;
    document.querySelector('#stop-note').textContent = t('popupStopBatch');
  } else if (state?.mode === 'full' && state.percent !== null) {
    head.textContent = t('progressFull');
    value.textContent = `${Math.floor(state.percent * 100)}%`;
    document.querySelector('#progress-title').textContent = current.title || '';
    document.querySelector('#progress .bar i').style.width = `${state.percent * 100}%`;
  } else {
    box.hidden = true;
    return false;
  }
  box.hidden = false;
  return true;
}
if (await showProgress()) {
  const timer = setInterval(async () => { if (!(await showProgress())) { clearInterval(timer); window.close(); } }, 500);
}
// Una pagina intera rimasta a metà perché la pagina si è ricaricata durante la cattura: Chrome aveva tolto
// l'accesso a Picantex, e lo ridà con questo clic sull'icona. Si riprende dal punto in cui si era fermata.
const resumeKey = `resume:${current.id}`;
const pending = (await chrome.storage.session.get(resumeKey).catch(() => ({})))[resumeKey];
if (pending && pending.url === current.url && !running && scriptable) {
  const resume = document.querySelector('#resume');
  resume.hidden = false;
  resume.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'resume-capture', tabId: current.id, url: pending.url, from: pending.from, reach: pending.reach }).catch(() => {});
    window.close();
  });
  // «Non continuare»: chi si accontenta di ciò che ha. Si toglie solo la proposta; le parti restano nel documento
  const skip = document.querySelector('#resume-skip');
  skip.hidden = false;
  skip.addEventListener('click', async () => {
    await chrome.storage.session.remove(resumeKey).catch(() => {});
    resume.hidden = true;
    skip.hidden = true;
  });
}
document.querySelector('#stop').addEventListener('click', async () => {
  // Durante una serie si ferma la scheda che si sta catturando, ovunque sia (e con lei la serie)
  await chrome.runtime.sendMessage({ type: 'stop-capture', tabId: batchTab ?? current.id });
  window.close();
});
const kind = await tabFileType(current);
for (const button of document.querySelectorAll('[data-tab-file]')) button.hidden = button.dataset.tabFile !== kind;

document.querySelector('#version').textContent = `Picantex ${chrome.runtime.getManifest().version}`;

// Novità: dopo un aggiornamento (vedi onInstalled in background.js) il riquadro resta finché non lo chiudi.
// «Tutte le novità» apre la pagina del sito nella lingua di Picantex.
const { news, newsFix } = await chrome.storage.local.get(['news', 'newsFix']);
const version = chrome.runtime.getManifest().version;
// Le novità sono della versione vera e propria: la 1.9.1 mostra quelle della 1.9 (vedi background.js)
const release = version.split('.').slice(0, 2).join('.');
// La correzione della 1.13.2 passa davanti alle novità: chi ha file salvati con quel difetto deve ricontrollarli
if (newsFix) {
  document.querySelector('#news-title').textContent = t('newsFixTitle');
  document.querySelector('#news-title').style.display = 'block';
  document.querySelector('#news-text').textContent = t('newsFixText');
  document.querySelector('#news').hidden = false;
} else if (news === release && t('newsText') !== 'newsText') {
  document.querySelector('#news-title').textContent = t('newsTitle', release);
  document.querySelector('#news').hidden = false;
}
// Chiusa la correzione, le novità si vedono la volta dopo che si apre il menu: due avvisi insieme non si leggono
const closeNews = () => chrome.storage.local.remove(newsFix ? 'newsFix' : 'news');
document.querySelector('#news-close').addEventListener('click', async () => {
  await closeNews();
  document.querySelector('#news').hidden = true;
});
document.querySelector('#news-all').addEventListener('click', async () => {
  const code = (document.documentElement.lang || 'en').slice(0, 2);
  const folder = ['it', 'es', 'de', 'fr'].includes(code) ? `${code}/` : '';
  await chrome.storage.local.remove(['news', 'newsFix']); // la pagina del sito le ha tutte e due
  await chrome.tabs.create({ url: `https://picantex.app/${folder}news.html` });
  window.close();
});
setupHints();
document.querySelector('#help-link').addEventListener('click', async () => {
  await openHelp();
  window.close();
});

// Accanto a «Apri Picantex», quante pagine contiene già il documento
const pageCount = await countPages();
document.querySelector('#pages').textContent = pageCount;
document.querySelector('#pages').hidden = pageCount === 0;

// La raccolta non è vuota: il riquadro lo dice prima di catturare, perché le catture lunghe e le pagine dei PDF vi si
// aggiungono in fondo. «Svuota…» apre la raccolta con la domanda già pronta (lì c'è anche «Annulla» per 15 secondi).
if (pageCount > 0) {
  document.querySelector('#collection-text').textContent = pageCount === 1 ? t('popupCollectionOne') : t('popupCollection', pageCount);
  document.querySelector('#collection').hidden = false;
}
for (const [id, hash] of [['#collection-open', 'document'], ['#collection-clear', 'clear']]) {
  document.querySelector(id).addEventListener('click', async () => {
    await chrome.tabs.create({ url: `editor.html#${hash}` });
    window.close();
  });
}
