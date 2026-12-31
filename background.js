import { pickElement, selectArea } from './content_selection.js';
import { loadLanguage, t } from './i18n.js';
import { CARRIED, findKey, finishVanish } from './vanish.js';
import { buildBase } from './frames.js';
import { quietRow } from './pdf.js';
import { closeCaptureWindow, moveBack, moveIn, openCaptureWindow, retryTabs } from './capture-window.js';
import { countPages, deletePage, loadCarried, loadMarks, loadPages, pageIds, purgeOldCaptures, removeStaleDatabases, saveCapture, saveCarried, savePage, savePages, savePlainPage } from './store.js';
// <notes>
import {
  addPanelNote, focusInPanel, incognitoSession, isNoteKey, listNotes, NOTE_PREFIX, noteMemory, notesAllowed, notesChanged,
  releaseNoteTab,
} from './note.js';
// </notes>
// Altezza massima, in pixel reali, di un'immagine nell'editor: una cattura a pagina intera più lunga
// procede a tappe di questa misura, e ogni tappa diventa una pagina del documento (vedi captureFull)
const MAX_FULL_HEIGHT = 30000;
// Rete di sicurezza contro le pagine senza fine: oltre questa altezza, in pixel CSS, la cattura si ferma
const MAX_TOTAL_CSS = 1_000_000;
// Chrome consente al massimo 2 chiamate al secondo a captureVisibleTab
// Chrome permette due foto al secondo (MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND): un piccolo margine sopra i 500 ms
const CAPTURE_INTERVAL_MS = 530;

// Se la finestra cambia misura durante una pagina intera, la cattura ricomincia dall'inizio al massimo tante volte (poi si
// ferma e lo dice); si riparte solo quando la finestra è ferma da STILL_MS
const MAX_RESTARTS = 2;
const STILL_MS = 1000;
const RESTART = Symbol('restart');

// Stile applicato alla pagina mentre viene catturata per intero
const CAPTURE_CSS = `
  html { scroll-behavior: auto !important; scrollbar-width: none !important; }
  html::-webkit-scrollbar { display: none !important; }
  [data-picantex-hidden] {
    visibility: hidden !important; opacity: 0 !important;
    transition: none !important; animation: none !important;
  }`;

// Voci del menu contestuale: modalità di cattura -> chiave del testo in _locales
const MENU_ITEMS = {
  visible: 'menuVisible', selection: 'menuSelection', element: 'menuElement', full: 'menuFull',
};
const MENU_ROOT = 'picantex';
const MENU_CONTEXTS = ['page', 'selection', 'link', 'image', 'video', 'audio', 'editable', 'frame'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Nelle finestre in incognito lavora una parte di Picantex tutta sua (manifest: "incognito": "split"), con
// un suo servizio: catture, documenti, dossier e download dell'incognito restano lì, nella memoria di
// Chrome, e spariscono con la sessione in incognito. chrome.storage invece è lo stesso per le due parti.
const INCOGNITO = chrome.extension.inIncognitoContext;

// Scelta dell'utente, dal menu dell'icona: far scorrere anche i riquadri interni delle pagine.
// È spenta finché non la accende: senza, si cattura solo ciò che scorre con la pagina.
// «Scorri anche le sezioni interne»: acceso di serie (dalla 1.10), chi non lo vuole lo spegne
const followsPanels = async () => (await chrome.storage.local.get('panels')).panels !== false;
// «Senza pubblicità» (1.13): spento di serie, chi lo vuole lo accende dal menu dell'icona
const hidesAds = async () => (await chrome.storage.local.get('noAds')).noAds === true;

// Nasconde le pubblicità prima dello scatto, se l'utente lo ha chiesto (vedi pageHideAds). area: un'area disegnata
// sulla pagina, che non deve spostarsi. Restituisce quante ne ha nascoste; una pagina dove gli script non sono
// ammessi resta com'è.
// null: l'interruttore è spento, non c'è niente da rimettere a posto. inView: solo ciò che si vede nella finestra (una
// foto sola, senza scorrere): il resto non finirebbe comunque nell'immagine, e il numero nell'avviso sarebbe falso.
async function hideAds(tab, area = false, inView = false) {
  if (!(await hidesAds())) return null;
  return runInPage(tab, pageHideAds, [AD_RULES, area, inView]).catch(() => 0);
}
// Quante pubblicità sono state nascoste finora in questa scheda (anche quelle comparse scorrendo)
const adsHidden = (tab) => runInPage(tab, () => window.__picantexAds?.count || 0).catch(() => 0);
// Rimette le pubblicità al loro posto: per le catture che non passano da pageRestore
const showAds = (tab) => runInPage(tab, () => window.__picantexAds?.restore()).catch(() => {});

// Le regole di «Senza pubblicità»: nostre, scritte qui, niente elenchi esterni (Radu, 13/12/2026). Prudenti: meglio
// lasciare una pubblicità che togliere un pezzo di articolo (vedi pageHideAds per ciò che non si tocca mai).
const AD_RULES = {
  // Spazi pubblicitari riconoscibili dal loro nome: Google (AdSense, Ad Manager), AMP, Taboola e Outbrain
  selectors: [
    'ins.adsbygoogle', '[id^="google_ads_iframe"]', '[id^="aswift_"]', 'div[id^="div-gpt-ad"]', '[data-google-query-id]',
    'amp-ad',
  ],
  // Riquadri di «contenuti sponsorizzati»: hanno dentro molti titoli, e la regola sul testo vero non vale per loro
  feeds: ['.trc_related_container', '[id^="taboola-"]', '.OUTBRAIN', '.ob-widget', 'amp-embed[type="taboola"]', 'amp-embed[type="outbrain"]'],
  // Cornici che caricano da indirizzi pubblicitari noti
  hosts: [
    'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'adservice.google.com', 'amazon-adsystem.com',
    'adnxs.com', 'criteo.com', 'criteo.net', 'teads.tv', 'smartadserver.com', 'rubiconproject.com', 'pubmatic.com',
    'openx.net', 'adform.net', 'yieldlab.net', '360yield.com', 'seedtag.com', '3lift.com', 'taboola.com', 'outbrain.com',
  ],
  // Nomi di classe o id che le pagine danno agli spazi pubblicitari: uguali, o seguiti da «-» o «_»
  names: ['adv', 'advert', 'advertisement', 'advertising', 'adslot', 'ad-slot', 'adunit', 'ad-unit', 'gpt-ad', 'dfp-ad', 'banner-adv', 'box-adv'],
  // …e questi solo uguali: «ad-» comincia troppe parole (address, admin)
  exact: ['ad', 'ads', 'ad-container', 'ad-wrapper', 'ad-banner'],
  // Le etichette sopra o sotto uno spazio pubblicitario, nelle cinque lingue e in inglese
  labels: [
    'pubblicità', 'pubblicita', 'sponsorizzato', 'contenuto sponsorizzato', 'advertisement', 'advertising', 'ad', 'ads',
    'sponsored', 'publicidad', 'anuncio', 'patrocinado', 'anzeige', 'werbung', 'gesponsert', 'publicité', 'sponsorisé',
  ],
};

// Testi che vivono fuori dalle pagine dell'estensione: menu contestuale e suggerimento sull'icona.
// Una volta per volta: due rifacimenti accavallati (la lingua cambiata due volte di fila, o l'avvio
// insieme a un aggiornamento) creerebbero due volte le stesse voci.
let languageApplied = Promise.resolve();
function applyLanguage() {
  languageApplied = languageApplied.then(() => rebuildMenu(), () => rebuildMenu());
  return languageApplied;
}

// Crea una voce del menu e aspetta che Chrome l'abbia fatta; restituisce l'errore, se c'è (senza lasciarlo «non
// controllato» nella pagina delle estensioni)
const menuItem = (props) => new Promise((resolve) => {
  chrome.contextMenus.create(props, () => resolve(chrome.runtime.lastError?.message || null));
});

async function rebuildMenu(retry = true) {
  await loadLanguage();
  chrome.action.setTitle({ title: t('actionTitle') });
  await chrome.contextMenus.removeAll();
  const errors = [];
  const add = async (props) => { const error = await menuItem(props); if (error) errors.push(error); };
  // Una voce "Picantex" con dentro i tre comandi: senza, Chrome userebbe come titolo il nome lungo dell'estensione
  await add({ id: MENU_ROOT, title: 'Picantex', contexts: MENU_CONTEXTS });
  for (const [id, key] of Object.entries(MENU_ITEMS)) {
    await add({ id, parentId: MENU_ROOT, title: t(key), contexts: MENU_CONTEXTS });
  }
  // <notes>
  // Le note: Chrome concede a un'estensione una sola voce principale, quindi stanno qui sotto. La nota a
  // margine (a fianco, nel pannello).
  await add({ id: 'notes-line', parentId: MENU_ROOT, type: 'separator', contexts: MENU_CONTEXTS });
  await add({ id: 'add-side-note', parentId: MENU_ROOT, title: t('pageNoteSide'), contexts: MENU_CONTEXTS });
  // </notes>
  // Qualcosa ha tolto il menu a metà (per esempio l'altra parte di Picantex, quella dell'incognito, che lo rifaceva
  // nello stesso momento): lo si rifà una volta
  if (errors.length && retry) await rebuildMenu(false);
}

chrome.runtime.onInstalled.addListener(() => {
  applyLanguage();
  removeStaleDatabases();
  purgeOldCaptures().catch(() => {});
  // <notes>
  markNoteSites();
  followPanel();
  // </notes>
});
// A ogni avvio: la lingua del browser può essere cambiata, e le catture più vecchie di 24 ore si
// cancellano anche se Picantex non viene usato
// La parte in incognito parte con la prima finestra in incognito, e non riceve né l'uno né l'altro avviso:
// il menu del tasto destro e il pannello laterale li prepara subito
if (INCOGNITO) {
  applyLanguage();
  // <notes>
  followPanel();
  // </notes>
}
chrome.runtime.onStartup.addListener(() => {
  applyLanguage();
  purgeOldCaptures().catch(() => {});
});
// Quando l'utente sceglie un'altra lingua dall'editor (o cambia la fascia: le voci delle note cambiano)
chrome.storage.onChanged.addListener((changes) => {
  if (changes.language || changes.tier) applyLanguage();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab && info.menuItemId in MENU_ITEMS) capture(info.menuItemId, tab);
  // <notes>
  // Su un testo selezionato la nota nasce con quel testo
  if (tab && info.menuItemId === 'add-side-note') addSideNote(tab, info.selectionText);
  // </notes>
});

// Jumpy, la rassegna stampa di DigitalBanzai, chiede «ci sei?» per proporre «Catturalo con Picantex» accanto a un
// articolo (decisione di Radu del 12/12/2026, tramite Pepe). Si risponde solo a Jumpy, con il numero di versione e
// nient'altro; alle altre estensioni niente, perché non sappiano nemmeno che Picantex è installato. Le pagine web non
// possono scrivere qui (manca externally_connectable). Nessun permesso, nessun dato che esce dal computer.
const JUMPY_IDS = new Set([
  'neecmgbdldaomgfaapnbcgpjkgdchhpp', // Jumpy non impacchettato di Radu (cartella Progettazione-Software/Jumpy-rassegna)
  // l'id dello store di Jumpy, quando sarà pubblicato
]);
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'jumpy-hello' || !JUMPY_IDS.has(sender.id)) return;
  sendResponse({ picantex: true, version: chrome.runtime.getManifest().version });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'capture') {
    // Richiesta dal popup: scheda e modalità scelte dall'utente. Nella vista divisa può essere l'altra metà (l'articolo
    // accanto a Jumpy, vedi popup.js): prima la si porta davanti, perché Chrome fotografa la metà attiva
    chrome.tabs.get(message.tabId).then(async (tab) => {
      if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true });
        await sleep(300);
        tab = await chrome.tabs.get(tab.id);
      }
      capture(message.mode, tab, message.seconds);
    }, () => {});
    sendResponse(true);
  } else if (message.type === 'selection-done' && sender.tab) {
    // L'utente ha finito di tracciare il rettangolo sulla pagina
    capture('visible', sender.tab, { mode: 'selection', rect: message.rect, dpr: message.dpr, vw: message.vw });
  } else if (message.type === 'element-picked' && sender.tab) {
    // L'utente ha cliccato l'elemento da catturare
    capture('picked', sender.tab);
  } else if (message.type === 'resume-capture') {
    // "Continua da qui" nell'editor: si torna alla scheda della pagina e si riprende dal punto indicato,
    // solo se la scheda c'è ancora e mostra la stessa pagina
    resumeCapture(message, sender.tab?.id).then(sendResponse, () => sendResponse(false));
    return true;
  } else if (message.type === 'capture-tabs' && sender.url?.startsWith(chrome.runtime.getURL(''))) {
    // Dal menu dell'icona o dalla pagina che chiede il permesso: le schede selezionate, una dopo l'altra
    captureTabs(message.tabIds).catch((error) => console.error(error));
    sendResponse(true);
  } else if (message.type === 'capture-state') {
    // Il popup chiede se nella scheda c'è una cattura in corso, e di che tipo
    sendResponse(capturing.get(message.tabId) || null);
  } else if (message.type === 'capture-progress') {
    // Il riquadro di avanzamento nel menu dell'icona: la pagina intera di questa scheda e la serie in corso
    const tab = batchRun?.tab;
    sendResponse({
      mode: capturing.get(message.tabId) || null,
      percent: progress.get(message.tabId) ?? null,
      batch: batchRun ? {
        index: batchRun.index ?? 0, total: batchRun.total ?? 0,
        title: tab?.title || '', percent: tab ? progress.get(tab.id) ?? 0 : 0, tabId: tab?.id ?? null,
      } : null,
    });
  } else if (message.type === 'stop-capture') {
    // Esc sulla pagina (sender.tab) oppure il pulsante del popup (tabId). Uno script in una scheda
    // può fermare solo la cattura della sua scheda.
    const tabId = sender.tab ? sender.tab.id : message.tabId;
    if (capturing.has(tabId)) stopping.add(tabId);
    // Durante una serie di schede, fermare la cattura in corso ferma anche le successive
    if (batchRun && capturing.has(tabId)) batchRun.stop = true;
    sendResponse(capturing.has(tabId));
  }
  // <notes>
  // Dal menu dell'icona, per scrivere subito nel pannello: si apre qui, a menu chiuso, così Chrome gli dà la
  // tastiera (vedi panelToWrite in popup.js). Con la nota a margine, una nota nel pannello nata da questa scheda
  if ((message.type === 'panel-note' || message.type === 'open-panel') && !sender.tab) {
    chrome.sidePanel.open({ windowId: message.windowId }).catch(() => {});
  }
  if (message.type === 'panel-note' && !sender.tab) chrome.tabs.get(message.tabId).then((tab) => panelNote(tab), () => {});
  // </notes>
});

// --- Fantasma (vedi ghost.js) ---
// Finché la sua pagina cancella tutto tiene aperto un collegamento: qui si ferma ogni cattura, e non ne comincia un'altra. Una
// cattura fermata salva ciò che ha fatto, quindi prima di cancellare si aspetta che abbia finito.
const works = new Set(); // le catture in corso, fino all'apertura dell'editor
let vanishing = 0;
// Una cancellazione rimasta a metà si finisce appena riparte il servizio, prima di qualunque cattura
let finished = finish();
function finish() {
  return finishVanish().catch((error) => console.error(error));
}
async function working(job) {
  await finished;
  if (vanishing) return;
  const work = job();
  works.add(work);
  try {
    await work;
  } finally {
    works.delete(work);
  }
}
const STILL_BY = 20000; // oltre, la cattura non si ferma: la pagina lo dice e non cancella niente
chrome.runtime.onConnect.addListener(async (port) => {
  if (port.name !== 'vanish') return;
  vanishing++;
  port.onDisconnect.addListener(() => {
    finished = finish(); // la pagina chiusa a metà
    vanishing--;
  });
  if (batchRun) batchRun.stop = true;
  for (const id of capturing.keys()) stopping.add(id);
  const still = (async () => {
    while (works.size) await Promise.allSettled([...works]);
    return true;
  })();
  // Una scheda che sta dietro a Fantasma Chrome la mette in pausa, e la cattura non sente lo stop: viene davanti un momento
  if (!(await Promise.race([still, sleep(1500).then(() => false)]))) {
    for (const id of capturing.keys()) await chrome.tabs.update(id, { active: true }).catch(() => {});
  }
  const done = await Promise.race([still, sleep(STILL_BY).then(() => false)]);
  if (port.sender.tab) await chrome.tabs.update(port.sender.tab.id, { active: true }).catch(() => {});
  if (vanishing) port.postMessage({ still: done });
});
// Chrome chiuso a metà: basta che il servizio parta (vedi finished)
chrome.runtime.onStartup.addListener(() => {});

// detail: i secondi di attesa per 'delayed', i dati della selezione per 'visible'
const capture = (mode, tab, detail) => working(() => captureNow(mode, tab, detail));
async function captureNow(mode, tab, detail) {
  // Una cattura alla volta per scheda: una seconda (dal menu del tasto destro) si contenderebbe lo scorrimento
  if (capturing.has(tab.id)) return;
  try {
    if (mode === 'selection') await startSelection(tab);
    else if (mode === 'element') await startElementPicker(tab);
    else if (mode === 'picked') await captureElement(tab);
    else if (mode === 'full') await captureFull(tab);
    else if (mode === 'resume') await captureFull(tab, false, detail.from, detail.reach, false, detail.group, detail.home, detail.size);
    else if (mode === 'delayed') await captureDelayed(tab, detail);
    else await captureVisible(tab, detail);
  } catch (error) {
    // Scheda chiusa mentre la si catturava: non c'è più nessuno a cui mostrare l'errore
    if (!(await chrome.tabs.get(tab.id).catch(() => null))) return;
    console.error(error);
    chrome.tabs.create({
      url: `editor.html?error=${encodeURIComponent(error.message)}`,
      index: tab.index + 1,
      windowId: tab.windowId,
    });
  }
}

// --- Più schede insieme ---
// L'utente seleziona più schede (Ctrl+clic o Maiusc+clic sulle linguette) e chiede di catturarle: Picantex le porta
// davanti una alla volta (si fotografa solo la scheda visibile) e fa la pagina intera di ciascuna, senza aprire
// l'editor. Alla fine si apre una pagina di riepilogo (batch.html) da cui si mette tutto nel documento o si salva
// tutto come file. Serve il permesso facoltativo di accedere ai siti, chiesto al primo uso (vedi batch.js).
let batchRun = null; // la serie in corso: { stop, tab } (tab: la scheda che si sta catturando)

// Durante una serie la finestra non viene portata davanti, quindi resta usabile: ma se nella finestra della
// cattura si sceglie un'altra scheda, quella in cattura torna subito davanti. Chrome fotografa solo la scheda
// visibile, e una scheda dietro non viene più ridisegnata: lo scorrimento resterebbe in attesa.
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const current = batchRun?.tab;
  if (current && current.windowId === windowId && current.id !== tabId) {
    retryTabs(() => chrome.tabs.update(current.id, { active: true })).catch(() => {});
  }
});

// La finestra di cattura chiusa a mano: la serie si ferma (la scheda che vi stava è chiusa con lei)
chrome.windows.onRemoved.addListener((windowId) => {
  if (batchRun?.lane?.id === windowId) {
    batchRun.stop = true;
    batchRun.lane = null;
  }
});

const captureTabs = (tabIds) => working(() => captureEach(tabIds));
async function captureEach(tabIds) {
  if (batchRun || !Array.isArray(tabIds) || !tabIds.length) return;
  if (!(await chrome.permissions.contains({ origins: ['<all_urls>'] }))) return;
  batchRun = { stop: false };
  const items = [];
  // Le pagine che il documento ha già: il riepilogo lo dice e propone di tenere solo le nuove
  const before = await pageIds().catch(() => []);
  let windowId;
  // Finestra di cattura (vedi capture-window.js), solo con «Continua a lavorare mentre cattura» acceso: se si
  // apre, ogni scheda vi passa il tempo della sua cattura
  const { workWhileCapturing } = await chrome.storage.local.get('workWhileCapturing');
  const first = await chrome.tabs.get(tabIds[0]).catch(() => null);
  const lane = first && workWhileCapturing === true ? await openCaptureWindow(first.windowId) : null;
  batchRun.lane = lane;
  batchRun.total = tabIds.length;
  try {
    for (const [index, tabId] of tabIds.entries()) {
      batchRun.index = index;
      // Su tutte le schede l'icona dice a che punto è la serie (la scheda in cattura mostra la sua percentuale)
      chrome.action.setBadgeBackgroundColor({ color: '#c62828' }).catch(() => {});
      chrome.action.setBadgeText({ text: `${index + 1}/${tabIds.length}` }).catch(() => {});
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) continue; // chiusa nel frattempo
      windowId ??= tab.windowId;
      const item = { title: tab.title || '', url: tab.url || '' };
      items.push(item);
      if (batchRun.stop) { item.skipped = 'batchSkipStopped'; continue; }
      // Una pagina di Chrome, dello store o di un'altra estensione (Jumpy): niente pagina intera, ma la parte visibile
      // sì, come con una scheda sola (Radu, 15/12/2026). Chrome la lascia fotografare solo alla scheda su cui si è
      // cliccata l'icona; per le altre il riepilogo lo dice.
      const onlyVisible = !/^(https?|file):/i.test(tab.url || '');
      let place = null;
      try {
        // Con la finestra di cattura la scheda vi si sposta: la persona resta libera nella sua finestra.
        // Senza: si cambia scheda dentro la sua finestra, senza portarla davanti alle altre (intanto si può
        // lavorare in altri programmi o in un'altra finestra di Chrome).
        if (lane) place = await moveIn(lane, tab);
        else await retryTabs(() => chrome.tabs.update(tab.id, { active: true }));
        // Chrome fotografa solo ciò che mostra: una finestra ridotta a icona va riaperta
        const shownIn = lane ? lane.id : tab.windowId;
        const win = await chrome.windows.get(shownIn).catch(() => null);
        if (win?.state === 'minimized') await chrome.windows.update(shownIn, { state: 'normal' }).catch(() => {});
        await tabReady(tab.id);
        const current = await chrome.tabs.get(tab.id);
        Object.assign(item, { title: current.title || item.title, url: current.url || item.url });
        batchRun.tab = current;
        const result = await (onlyVisible ? batchVisible(current) : captureFull(current, false, null, null, true)
          .catch((error) => (error?.message === 'batchSkipBlocked' ? batchVisible(current) : Promise.reject(error))))
          .finally(() => { batchRun.tab = null; });
        if (!result) item.skipped = 'batchSkipFailed';
        else Object.assign(item, result);
      } catch (error) {
        const known = /^batchSkip/.test(error?.message); // un motivo da dire nel riepilogo, non un errore
        if (!known) console.error(error);
        item.skipped = known ? error.message : 'batchSkipFailed';
      } finally {
        if (place) await moveBack(tab.id, place);
      }
    }
  } finally {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
    await closeCaptureWindow(lane);
    batchRun = null;
  }
  const run = crypto.randomUUID();
  await chrome.storage.session.set({ [`batch:${run}`]: { created: Date.now(), items, before, incognito: INCOGNITO } });
  const last = await chrome.tabs.get(tabIds.at(-1)).catch(() => null);
  await chrome.tabs.create({ url: `batch.html?run=${run}`, windowId: last?.windowId ?? windowId, index: last ? last.index + 1 : undefined });
}

// Una scheda della serie che non si lascia catturare per intero: la sua parte visibile, come con una scheda sola.
// Se Chrome non lascia fotografare nemmeno quella, la serie la salta e il riepilogo dice perché.
async function batchVisible(tab) {
  let blob;
  try {
    blob = await grab(tab);
  } catch {
    throw new Error('batchSkipRefused');
  }
  const id = crypto.randomUUID();
  await saveCapture({
    id, created: Date.now(), title: tab.title || '', url: tab.url || '', pdf: false, tabId: tab.id,
    mode: 'visible', frames: [{ blob, y: 0 }],
  });
  return { id, visibleOnly: true };
}

// Rimette davanti la scheda della serie e aspetta che Chrome la ridisegni
async function backInFront(tab) {
  await retryTabs(() => chrome.tabs.update(tab.id, { active: true })).catch(() => {});
  await sleep(400);
  return Boolean((await chrome.tabs.get(tab.id).catch(() => null))?.active);
}

// Aspetta che la scheda abbia finito di caricare (al massimo 20 secondi) e che Chrome l'abbia disegnata
async function tabReady(tabId) {
  for (let i = 0; i < 40; i++) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.status === 'complete') break;
    await sleep(500);
  }
  await sleep(700);
}

// Scrive sull'icona dell'estensione, per la sola scheda indicata. Se la scheda è stata chiusa non fa nulla.
// color: lo sfondo del contatore (rosso durante la pagina intera, per vederlo bene)
function setBadge(tab, text, color) {
  if (color) chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color }).catch(() => {});
  chrome.action.setBadgeText({ tabId: tab.id, text }).catch(() => {});
}

// Catture in corso, scheda per scheda: si fermano con Esc sulla pagina o dal menu dell'icona. Una pagina
// intera fermata a metà tiene gli scatti fatti fin lì; un conto alla rovescia fermato non cattura nulla.
const capturing = new Map(); // id della scheda -> 'full' | 'delayed'
const stopping = new Set();  // schede in cui l'utente ha chiesto di fermarsi
const progress = new Map();  // id della scheda -> avanzamento della pagina intera, da 0 a 1 (per il menu dell'icona)

async function startTracking(tab, kind) {
  capturing.set(tab.id, kind);
  stopping.delete(tab.id);
  await loadLanguage();
  // Il suggerimento dell'icona lo dice: Esc ferma la cattura (sulla pagina non si scrive nulla, finirebbe nello scatto)
  chrome.action.setTitle({ tabId: tab.id, title: t('actionStopTitle') }).catch(() => {});
}

function stopTracking(tab) {
  capturing.delete(tab.id);
  stopping.delete(tab.id);
  chrome.action.setTitle({ tabId: tab.id, title: t('actionTitle') }).catch(() => {});
}

let lastCaptureAt = 0;
// Fotografa l'area visibile della scheda rispettando il limite di frequenza di Chrome
// Chrome rifiuta più di 2 foto al secondo: aspetta che sia passato l'intervallo dall'ultima
async function captureSpacing() {
  const wait = lastCaptureAt + CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
}

async function grab(tab) {
  await captureSpacing();
  // Il limite di Chrome conta le richieste da quando partono: la pausa si misura dall'inizio di questa
  const startedAt = Date.now();
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return await (await fetch(dataUrl)).blob();
  } finally {
    lastCaptureAt = startedAt;
  }
}

// Salva la cattura e apre l'editor accanto alla scheda di origine.
// data.note, se presente, è la chiave di un avviso che l'editor mostrerà tradotto.
async function openEditor(tab, data) {
  const id = crypto.randomUUID();
  // Una cattura di un PDF aperto nel lettore di Chrome: l'editor proporrà di aprire il PDF con Picantex
  const pdf = await runInPage(tab, () => document.contentType === 'application/pdf').catch(() => false);
  await purgeOldCaptures();
  await saveCapture({ id, created: Date.now(), title: tab.title || '', url: tab.url || '', pdf, tabId: tab.id, ...data });
  await chrome.tabs.create({
    url: `editor.html?id=${id}`,
    index: tab.index + 1,
    windowId: tab.windowId,
    openerTabId: tab.id,
  });
}

// Testo che si vede nella scheda, con la posizione di ogni parola: l'editor lo usa per copiare il
// testo di un'area. null nelle pagine dove gli script non sono ammessi.
function readText(tab) {
  return runInPage(tab, pageText).catch(() => null);
}

async function captureVisible(tab, extra = {}) {
  // «Senza pubblicità»: un'area disegnata sulla pagina resta ferma, le pubblicità vi diventano uno spazio vuoto
  const ads = await hideAds(tab, extra.mode === 'selection', true);
  let text;
  let blob;
  try {
    text = await readText(tab);
    blob = await grab(tab);
  } finally {
    if (ads !== null) await showAds(tab);
  }
  const { vw, ...rest } = extra;
  // Un'area scelta sulla pagina si ritaglia, e il testo si colloca, con le misure della foto (vedi photoScale)
  if (vw && rest.dpr) rest.dpr = await photoScale(blob, vw, rest.dpr);
  if (text?.vw) text.scale = await photoScale(blob, text.vw, text.scale);
  await openEditor(tab, { mode: 'visible', frames: [{ blob, y: 0 }], text, ...rest, ads: ads || undefined });
}

// Cattura l'area visibile dopo un conto alla rovescia: dà il tempo di aprire menu e
// suggerimenti che sparirebbero cliccando l'icona dell'estensione
async function captureDelayed(tab, seconds) {
  const count = Math.min(Math.max(Math.round(seconds) || 3, 1), 30);
  await startTracking(tab, 'delayed');
  // Il contatore compare sull'icona e, dove Chrome lo permette, in un angolo della pagina
  const onPage = chrome.scripting
    .executeScript({ target: { tabId: tab.id }, func: pageCountdown, args: [count] })
    .catch(() => {});
  let stopped = false;
  try {
    for (let tick = count * 10; tick > 0 && !stopped; tick--) {
      setBadge(tab, String(Math.ceil(tick / 10)));
      await sleep(100);
      stopped = stopping.has(tab.id);
    }
  } finally {
    setBadge(tab, '');
    stopTracking(tab);
  }
  if (stopped) {
    // Fermato: si toglie il contatore dalla pagina e non si cattura nulla
    await runInPage(tab, () => window.__picantexCountdown?.stop()).catch(() => {});
    return;
  }
  await onPage; // la pagina ha tolto il suo contatore e si è ridisegnata
  // Si fotografa ciò che la finestra mostra: dev'essere ancora questa scheda (se è stata chiusa, tabs.get fallisce).
  // Indirizzo e titolo sono quelli di adesso: durante l'attesa la pagina può averli cambiati.
  const current = await chrome.tabs.get(tab.id);
  if (!current.active) throw new Error('errorTabChanged'); // chiave: la traduce l'editor
  await captureVisible(current);
}

async function startSelection(tab) {
  try {
    await loadLanguage();
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: selectArea,
      args: [t('selectionHint'), { capture: t('areaCapture'), cancel: t('areaCancel'), adjust: t('areaAdjustHint') }],
    });
  } catch {
    // Pagine protette (chrome://, Web Store...): gli script non sono ammessi
    await captureVisible(tab, { note: 'noteSelectionBlocked' });
  }
}

async function startElementPicker(tab) {
  try {
    await loadLanguage();
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: pickElement, args: [t('elementHint'), await followsPanels()],
    });
  } catch {
    await captureVisible(tab, { note: 'noteSelectionBlocked' });
  }
}

// Pixel reali per pixel CSS di una foto della scheda. Di solito è la densità dello schermo, ma nella
// modalità dispositivo dello strumento per sviluppatori la pagina dichiara la densità del telefono
// emulato mentre la foto ha quella dello schermo vero: contano le misure della foto.
async function photoScale(blob, cssWidth, declared) {
  const bitmap = await createImageBitmap(blob);
  const measured = bitmap.width / cssWidth;
  bitmap.close();
  return Math.abs(measured - declared) > 0.02 ? measured : declared;
}

// Esegue una funzione dentro la pagina e ne restituisce il risultato
async function runInPage(tab, func, args = []) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
  return result;
}

// Cattura l'elemento scelto dall'utente. Se si vede tutto basta uno scatto; se è più grande della
// finestra, o è un riquadro con del contenuto nascosto, lo si fa scorrere e si tiene solo la sua area.
async function captureElement(tab) {
  // «Senza pubblicità»: prima di misurare l'elemento, che senza le pubblicità può essere più corto
  const ads = await hideAds(tab);
  let view = null;
  try {
    view = await runInPage(tab, pageRevealElement, [await followsPanels()]);
  } finally {
    if (!view && ads !== null) await showAds(tab);
  }
  if (!view) throw new Error('errorElementGone'); // chiave: la traduce l'editor
  if (!view.fits) return captureFull(tab, true);
  let blob;
  let text;
  try {
    text = await readText(tab);
    blob = await grab(tab);
  } finally {
    await runInPage(tab, pageRestore).catch(() => {});
  }
  if (text?.vw) text.scale = await photoScale(blob, text.vw, text.scale);
  await openEditor(tab, {
    mode: 'selection',
    frames: [{ blob, y: 0 }],
    rect: view.rect,
    dpr: await photoScale(blob, view.vw, view.dpr),
    text,
    note: view.missed ? 'notePanelsOff' : undefined,
    ads: ads || undefined,
  });
}

// Cattura tutto ciò che scorre: la pagina oppure, se l'utente lo ha chiesto, il riquadro che scorre
// al suo interno quando la pagina sta ferma. usePicked: si cattura l'elemento scelto con startElementPicker.
// resumeFrom: "Continua da qui", pixel CSS dall'inizio della pagina da cui riprendere una cattura fermata;
// reachBefore: quanto era lungo il contenuto quando la cattura si è fermata
// batch: cattura di più schede (vedi captureTabs). Invece di aprire l'editor, la cattura resta salvata e la
// funzione dice dove: { id } per un'immagine, { parts } per una pagina lunga finita nel documento a tappe.
// group: la cattura a cui appartengono le parti (vedi savePart); una ripresa continua quella di prima
// home: la scheda dell'editor da cui è partita la ripresa (vedi backToEditor)
// sizeBefore: la misura che la finestra aveva nella cattura da riprendere
// Se la finestra cambia misura a metà, la pagina si impagina in un altro modo e ciò che resta non combacia più con le foto
// già fatte: righe perse, senza che si veda (Radu, 29/12/2026). Allora si ricomincia dall'inizio (vedi captureOnce).
async function captureFull(...request) {
  const old = []; // le parti dei tentativi interrotti, in ordine di pagina, finché non ce n'è una nuova al loro posto
  for (let restarts = 0; ; restarts++) {
    const result = await captureOnce(restarts, old, ...request);
    if (result !== RESTART) return result;
  }
}

async function captureOnce(restarts, old, tab, usePicked = false, resumeFrom = null, reachBefore = null, batch = false, group = null, home = null, sizeBefore = null) {
  const captureGroup = group ?? crypto.randomUUID();
  // Una ripresa ricomincia dallo spazio vuoto sopra l'ultima riga della parte già salvata (vedi seamBefore)
  const seam = resumeFrom === null ? null : await seamBefore(captureGroup, resumeFrom).catch(() => null);
  const target = { tabId: tab.id };
  // Una cattura nuova della scheda sostituisce una ripresa rimasta in sospeso
  if (resumeFrom === null) await dropResume(tab.id);

  let page;
  // «Senza pubblicità»: prima di misurare la pagina, che senza le pubblicità è più corta (le toglie pageRestore)
  const noAds = (await hideAds(tab)) !== null;
  try {
    await chrome.scripting.insertCSS({ target, css: CAPTURE_CSS });
    page = await runInPage(tab, pagePrepare, [MAX_FULL_HEIGHT, MAX_TOTAL_CSS, usePicked, await followsPanels(), seam ? seam.to : resumeFrom]);
  } catch (error) {
    // pagePrepare può essersi fermata a metà: la pagina torna com'era (anche l'ascoltatore di Esc)
    await runInPage(tab, pageRestore).catch(() => {});
    await chrome.scripting.removeCSS({ target, css: CAPTURE_CSS }).catch(() => {});
    // Una ripresa partita dall'editor dopo che la pagina si è ricaricata: Chrome non dà più l'accesso finché
    // non si clicca l'icona, e lì il menu proporrà «Continua da qui»
    if (resumeFrom !== null && accessLost(error)) {
      await keepResume(tab, resumeFrom, reachBefore, captureGroup, sizeBefore, true);
      throw new Error('errorAccessLostResume'); // chiave: la traduce l'editor
    }
    if (batch) throw new Error('batchSkipBlocked');
    await captureVisible(tab, { note: 'noteFullBlocked' });
    return;
  }

  // Una pagina che, ricaricata, è molto più corta di quando ci si era fermati (i contenuti aggiunti con «Mostra
  // altri» o scorrendo sono spariti): il punto da cui riprendere non esiste più, e riprendere farebbe credere il
  // contrario. Si dice perché e come fare; le parti già fatte restano nel documento.
  if (resumeFrom !== null && page && reachBefore && (page.reach < reachBefore * 0.9 || page.reach <= resumeFrom)) {
    await runInPage(tab, pageRestore).catch(() => {});
    await chrome.scripting.removeCSS({ target, css: CAPTURE_CSS }).catch(() => {});
    // La proposta resta: ricaricati i contenuti fino a quel punto, «Continua da qui» funziona di nuovo
    await keepResume(tab, resumeFrom, reachBefore, captureGroup, sizeBefore);
    throw new Error('errorResumeShorter'); // chiave: la traduce l'editor
  }
  // La finestra non ha più la misura di quando ci si era fermati: alla stessa altezza c'è un altro testo (Brace, 29/12/2026).
  // Conta la larghezza; l'altezza solo se con lei è cambiata la lunghezza della pagina
  if (resumeFrom !== null && page && sizeBefore && (page.view.w !== sizeBefore.w || (page.view.h !== sizeBefore.h && page.reach !== reachBefore))) {
    await runInPage(tab, pageRestore).catch(() => {});
    await chrome.scripting.removeCSS({ target, css: CAPTURE_CSS }).catch(() => {});
    await keepResume(tab, resumeFrom, reachBefore, captureGroup, sizeBefore);
    throw new Error('errorResumeWindow'); // chiave: la traduce l'editor
  }

  let shots = [];
  const parts = []; // tappe già messe nel documento (vedi savePart)
  // Una ripresa comincia esattamente dove si era fermata la cattura precedente, e va tutta nel documento
  const resuming = resumeFrom !== null && Boolean(page?.staged);
  let begins = resuming ? page.from : null; // dove comincia la parte in corso, se non al suo primo scatto
  const top = () => begins ?? shots[0].y;
  // La parte che la ripresa continua si accorcia solo adesso che ce n'è una nuova da mettere dopo
  const saveStage = async (...args) => {
    if (seam && !parts.length) await trimPart(seam).catch((error) => console.error(error));
    const part = await savePart(tab, page, ...args);
    if (part) await dropOld(1);
    return part;
  };
  // Niente doppioni: le parti del tentativo interrotto escono dalla raccolta, ma solo quando c'è qualcosa al loro posto: una per
  // ogni parte nuova, e tutte quando la cattura arriva in fondo. Se quella nuova si ferma prima (Esc, si cambia scheda, la
  // pagina si ricarica) le altre restano. Una parte in cui intanto si è coperto o scritto qualcosa resta sempre (Brace e
  // Pepe, 29/12/2026). Se ne resta qualcuna, l'editor lo dice (left)
  let keptOld = 0;
  const dropOld = async (count = old.length) => {
    const going = old.splice(0, count);
    if (!going.length) return;
    for (const one of (await loadPages()).filter((page) => going.includes(page.id))) {
      if (await touched(one)) keptOld += 1;
      else await deletePage(one.id);
    }
    new BroadcastChannel('document').postMessage('changed');
  };
  const started = Date.now();
  // Pagine che il documento aveva già: l'editor lo dice e propone di tenere solo le nuove (non per una ripresa,
  // che continua la stessa cattura)
  const before = resuming ? 0 : Math.max(0, await countPages().catch(() => 0) - old.length);
  let stopped = false;
  // La pagina si è ricaricata o ha cambiato indirizzo a metà: Chrome può aver tolto l'accesso (gli scatti
  // vengono rifiutati) oppure no (la pagina è un'altra, tornata in cima): in entrambi i casi ci si ferma
  let pageChanged = false;
  // La finestra ha cambiato misura (vedi captureFull): si ricomincia, oppure ci si ferma con ciò che c'è
  let restarting = false;
  let windowStopped = false;
  let cancelled = false; // fermata prima ancora della prima foto
  await loadLanguage();
  await startTracking(tab, 'full');
  try {
    if (!page) throw new Error('errorElementGone'); // chiave: la traduce l'editor
    page.group = captureGroup; // le parti di questa cattura (anche quelle di una ripresa) si riconoscono fra loro
    let { positions } = page;
    let seen = { w: page.view.w, h: page.view.h, dpr: page.dpr, reach: page.reach, resized: 0 }; // la pagina all'ultima foto buona
    for (let index = 0; index < positions.length; index++) {
      const y = positions[index];
      const count = positions.length;
      // Fermata con Esc, dal riquadro o dal menu dell'icona: si tengono gli scatti fatti (almeno il primo)
      if (index > 0 && stopping.has(tab.id)) {
        stopped = true;
        break;
      }
      // L'avanzamento si vede sull'icona, in rosso, e davanti al titolo della scheda: niente sulla pagina,
      // che finirebbe nelle foto (e nasconderlo a ogni scatto la farebbe lampeggiare)
      const percent = `${Math.floor((index / count) * 100)}%`;
      progress.set(tab.id, index / count);
      // Sull'icona solo il numero: Chrome dà al riquadrino tre caratteri, e «85%» verrebbe tagliato
      setBadge(tab, percent.slice(0, -1), '#c62828');
      runInPage(tab, pageTitleProgress, [`⏺ ${percent}`]).catch(() => {});
      let scrolledTo;
      let text;
      let blob;
      let bar = null;
      try {
        scrolledTo = await runInPage(tab, pageScrollTo, [y, index, count, resuming]);
        if (!(await chrome.tabs.get(tab.id)).active) {
          // In una serie la scheda torna davanti da sola (vedi tabs.onActivated): si aspetta che ci sia
          if (!batch || !(await backInFront(tab))) throw new Error('errorTabChanged'); // chiave: la traduce l'editor
        }
        if (scrolledTo !== null) {
          // L'attesa obbligata fra due foto si fa qui, prima del secondo controllo: così ciò che la pagina
          // fa comparire dopo lo scorrimento ha il tempo di comparire, e viene nascosto prima del testo e della foto
          await captureSpacing();
          await runInPage(tab, pageRehide).catch(() => false);
          // Il testo si legge mentre Chrome fa la foto: la pagina è ferma, e così non si aspetta due volte
          [text, blob] = await Promise.all([readText(tab), grab(tab)]);
          // Ricaricata proprio fra lo scorrimento e la foto: la foto è della pagina nuova, non vale
          if (!(await runInPage(tab, () => Boolean(window.__picantexCapture)))) scrolledTo = null;
          // Nell'ultima foto ci sono le barre fisse in basso (un banner dei cookie): se vanno oltre il riquadro che
          // scorre, la composizione le riporta intere, da bordo a bordo (vedi arrange)
          else if (index === count - 1 && page.layout === 'page' && page.clip) {
            bar = await runInPage(tab, pageBottomBar, [page.clip]).catch(() => null);
          }
        }
      } catch (error) {
        if (!accessLost(error) && !captureFailed(error)) throw error;
        // La foto non è riuscita (Chrome stava ridisegnando la scheda, per esempio durante un ricaricamento):
        // se la pagina è ancora quella si riprova una volta, altrimenti ci si ferma come per un ricaricamento
        if (captureFailed(error) && scrolledTo !== null && await stillPrepared(tab)) {
          try {
            await sleep(600); // anche oltre il limite di due foto al secondo
            [text, blob] = await Promise.all([readText(tab), grab(tab)]);
            if (!(await stillPrepared(tab))) scrolledTo = null;
          } catch (again) {
            if (!accessLost(again) && !captureFailed(again)) throw again;
            scrolledTo = null;
          }
        } else {
          scrolledTo = null;
        }
      }
      if (scrolledTo === null) {
        // Si tiene ciò che è già stato catturato. Prima del primo scatto non c'è nulla da tenere: lo dice
        // l'editor, con una spiegazione.
        if (!shots.length && !parts.length) throw new Error('errorAccessLost');
        pageChanged = true;
        break;
      }
      const now = await runInPage(tab, pageMeasure).catch(() => null);
      if (now && !sameWindow(now, seen)) {
        // La finestra è cambiata prima o durante questa foto: la foto non vale. Si aspetta che stia ferma, poi si guarda com'è
        const still = await windowStill(tab);
        if (stopping.has(tab.id)) {
          stopped = true;
          cancelled = !shots.length && !parts.length;
          break;
        }
        if (still && still.w === seen.w && still.dpr === seen.dpr) {
          const begun = shots.length || parts.length;
          if (still.h === seen.h) {
            // È tornata com'era: si rifà solo questa foto
            seen = { ...seen, resized: still.resized };
            index -= 1;
            continue;
          }
          if (!page.clip && begun && still.reach === seen.reach) {
            // Cambiata solo in altezza, con la pagina disposta come prima: si prosegue da dove si era, con il passo nuovo
            const from = shots.length ? shotEnd(page, shots.at(-1)) - 1 : begins;
            positions = [...positions.slice(0, index), ...await runInPage(tab, pageNewHeight, [from, page.to])];
            page.view = { ...page.view, h: still.h };
            seen = still;
            index -= 1;
            continue;
          }
        }
        // Un'area o un elemento scelto e una ripresa non si rifanno da soli: ciò che c'è si tiene, e si dice come fare
        if (still && !usePicked && resumeFrom === null && restarts < MAX_RESTARTS) {
          // Lo si dice subito, sulla pagina: vedere l'avanzamento tornare a zero sembrerebbe un guasto (Brace)
          await runInPage(tab, pageNotice, [t('windowRestarting')]).catch(() => {});
          await sleep(2500);
          await runInPage(tab, pageNotice, ['']).catch(() => {});
          // Esc mentre si legge l'avviso: non si ricomincia, e si tiene ciò che c'è
          restarting = !stopping.has(tab.id);
          stopped = !restarting;
          cancelled = stopped && !shots.length && !parts.length;
          break;
        }
        windowStopped = true;
        stopped = true;
        break;
      }
      if (now) seen = now;
      if (index === 0) page.dpr = await photoScale(blob, page.view.w, page.dpr);
      // Tappa piena: ciò che è stato catturato fin qui diventa una pagina del documento e lascia la memoria;
      // la tappa successiva comincia esattamente dove finisce questa: in uno spazio vuoto fra due righe dell'ultimo
      // scatto (vedi quietEnd), che quindi serve anche alla tappa dopo
      // Con un riquadro che scorre, nella parte c'è anche ciò che gli sta sopra e sotto (around)
      const around = page.layout === 'page' ? page.view.h - page.clip.h : 0;
      if (page.staged && shots.length && (scrolledTo + seenHeight(page) - top() + around) * page.dpr > MAX_FULL_HEIGHT) {
        if (noAds) page.ads = await adsHidden(tab);
        const part = await saveStage(shots, scrolledTo, started, top(), !resuming && !parts.length);
        parts.push(part);
        shots = part.end < scrolledTo ? [shots.at(-1)] : [];
        begins = part.end;
      }
      shots.push({ blob, y: scrolledTo, h: page.view.h, words: text?.words, links: text?.links, index, bar });
    }
  } finally {
    setBadge(tab, '');
    progress.delete(tab.id);
    stopTracking(tab);
    // Anche quelle comparse scorrendo; le conta prima che pageRestore le rimetta al loro posto
    if (noAds && page) page.ads = await adsHidden(tab);
    await runInPage(tab, pageRestore).catch(() => {});
    await chrome.scripting.removeCSS({ target, css: CAPTURE_CSS }).catch(() => {});
  }

  if (restarting) {
    old.unshift(...parts.map((part) => part.id)); // vedi dropOld
    return RESTART;
  }
  if (cancelled) {
    if (resuming) await keepResume(tab, resumeFrom, reachBefore, captureGroup, sizeBefore); // la proposta resta
    return undefined;
  }
  if (windowStopped && !shots.length && !parts.length) {
    if (!resuming) throw new Error('errorWindowSize'); // chiavi: le traduce l'editor
    await keepResume(tab, resumeFrom, reachBefore, captureGroup, sizeBefore);
    throw new Error('errorResumeWindow');
  }

  // Fermata a metà (o al limite di sicurezza): l'editor potrà proporre di continuare da dove finisce
  const last = shots.at(-1);
  const size = { w: page.view.w, h: page.view.h };
  let resume = page.staged && last && (stopped || page.truncated || pageChanged)
    ? { tabId: tab.id, url: tab.url, from: Math.round(shotEnd(page, last)), reach: page.reach, group: captureGroup,
      // Se questa parte non è ancora nella raccolta, ci va quando si continua (vedi resumeCapture in editor.js)
      span: { from: top(), to: Math.round(shotEnd(page, last)), rows: contentRows(page, shotEnd(page, last) - top(), true) } }
    : undefined;
  // L'editor può non avere più l'accesso per far ripartire la cattura: lo farà il menu dell'icona, al prossimo
  // clic, che lo ridà sempre
  if (pageChanged && resume) {
    await keepResume(tab, resume.from, resume.reach, captureGroup, size, true);
    resume = undefined;
  }
  // Anche quando l'editor la propone, la ripresa resta nel menu dell'icona: chi chiude l'avviso per rivedere le
  // parti può riprendere da lì (o scegliere «Non continuare»)
  if (resume) await keepResume(tab, resume.from, resume.reach, captureGroup, size);
  const lostNote = (pageChanged && (page.staged ? 'noteAccessLostResume' : 'noteAccessLost'))
    || (windowStopped && (resume ? 'noteWindowStopped' : 'noteWindowRedo'));
  const againNote = restarts ? 'noteWindowRestarted' : undefined;
  const whole = !stopped && !pageChanged;

  if (parts.length || resuming) {
    // Cattura a tappe: anche l'ultima va nel documento; l'editor si apre sulla prima, che vi si aggiorna al suo posto.
    // Se la pagina finiva proprio dove finiva la tappa precedente, l'ultima è vuota e non si aggiunge: nel PDF
    // sarebbe una pagina con il solo timbro.
    const lastPart = await saveStage(shots, null, started, top(), !resuming && !parts.length, parts.length > 0);
    if (lastPart) parts.push(lastPart);
    // Una pubblicità comparsa scorrendo, dopo che le prime parti erano già nella raccolta: il timbro di tutte le parti
    // deve dirlo, la cattura è una sola
    if (page.ads) await markPartsAds(parts.map((part) => part.id), page.ads);
    if (whole) await dropOld();
    const news = {
      long: { parts: parts.length, resumed: resuming, before: before && before + keptOld + old.length, ids: parts.map((part) => part.id) },
      resume,
      note: lostNote || (stopped ? 'noteStopped' : page.truncated ? 'noteTruncated' : againNote),
      left: keptOld + old.length || undefined,
      ads: page.ads || undefined,
    };
    // Una ripresa torna nella scheda dell'editor che ha già aperta questa cattura (Radu, 28/12/2026)
    const back = resuming && !batch ? await backToEditor(captureGroup, home, news).catch(() => null) : null;
    new BroadcastChannel('document').postMessage('changed'); // le schede dell'editor già aperte aggiornano il pannello
    if (batch) return { parts: parts.length, stopped: stopped || pageChanged };
    if (back !== null) {
      const shown = await chrome.tabs.update(back, { active: true }).catch(() => null);
      if (shown) {
        await chrome.windows.update(shown.windowId, { focused: true }).catch(() => {});
        return;
      }
    }
    const [first] = parts;
    await openEditor(tab, {
      mode: 'full',
      dpr: page.dpr,
      frames: [{ blob: first.blob, y: 0 }],
      text: { scale: 1, words: first.words, links: first.links },
      docPage: first.id,
      captured: started,
      ...news,
    });
    return;
  }

  if (whole) await dropOld();
  const arranged = arrange(page, shots);
  // Fermata a metà: l'area dell'elemento scelto non va oltre ciò che è stato catturato
  if (stopped && arranged.rect) {
    const height = arranged.size ? arranged.size.h : shotEnd(page, last) - shots[0].y;
    arranged.rect.h = Math.max(1, Math.min(arranged.rect.h, height - arranged.rect.y));
  }
  if (batch) {
    const id = crypto.randomUUID();
    await saveCapture({
      id, created: Date.now(), captured: started, title: tab.title || '', url: tab.url || '', pdf: false, tabId: tab.id,
      mode: 'full', dpr: page.dpr, ...arranged, ads: page.ads || undefined,
    });
    return { id, stopped: stopped || pageChanged };
  }
  await openEditor(tab, {
    mode: 'full',
    dpr: page.dpr,
    resume,
    ...arranged,
    note: lostNote || (stopped ? 'noteStopped' : page.truncated ? 'noteTruncated' : page.missed ? 'notePanelsOff' : againNote),
    left: keptOld + old.length || undefined,
    ads: page.ads || undefined,
  });
}

// «Senza pubblicità» in una cattura a tappe: tutte le sue parti nella raccolta dicono quante pubblicità sono state
// nascoste (vedi savePart); quelle salvate prima che ne comparisse una scorrendo si aggiornano qui
async function markPartsAds(ids, ads) {
  const wanted = new Set(ids);
  const stale = (await loadPages()).filter((part) => wanted.has(part.id) && part.ads !== ads);
  if (stale.length) await savePages(stale.map((part) => ({ ...part, ads })));
}

// Chrome dà l'accesso alla pagina con il clic sull'icona (activeTab) e lo toglie quando la pagina si ricarica o
// cambia indirizzo: da lì gli scatti e gli script vengono rifiutati con questi messaggi
const accessLost = (error) => /activeTab|all_urls|Cannot access|cannot be scripted|permission/i.test(String(error?.message || error));
// La foto della scheda non riuscita: Chrome non aveva un'immagine pronta (pagina che si ricarica o si ridisegna)
// Anche il limite di Chrome sulle foto al secondo (MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND): si aspetta e si riprova
const captureFailed = (error) => /Failed to capture tab|readback|MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(String(error?.message || error));
// La pagina è ancora quella preparata per la cattura (non si è ricaricata e Picantex vi ha ancora accesso)
const stillPrepared = (tab) => runInPage(tab, () => Boolean(window.__picantexCapture)).catch(() => false);

// Una ripresa in sospeso per la scheda: il menu dell'icona la propone («Continua da qui») finché la scheda mostra
// la stessa pagina. Sta in chrome.storage.session: sparisce con la sessione di Chrome.
const resumeKey = (tabId) => `resume:${tabId}`;
// La propone anche la raccolta, con una striscia (vedi drawPending in document.js). lost: Chrome ha tolto l'accesso alla
// pagina, si riprende solo dal menu dell'icona
// size: la misura della finestra, che per riprendere dev'essere la stessa
function keepResume(tab, from, reach, group, size, lost = false) {
  return chrome.storage.session.set({ [resumeKey(tab.id)]: { url: tab.url, title: tab.title || '', from, reach, group, size, lost, at: Date.now(), incognito: INCOGNITO } }).catch(() => {});
}
function dropResume(tabId) {
  return chrome.storage.session.remove(resumeKey(tabId)).catch(() => {});
}
chrome.tabs.onRemoved.addListener((tabId) => {
  dropResume(tabId);
  chrome.storage.session.remove(findKey(tabId)).catch(() => {}); // ciò che si cercava in quella scheda
});
// Cambiato indirizzo: la ripresa non vale più (una pagina ricaricata allo stesso indirizzo invece sì)
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (!info.url) return;
  const key = resumeKey(tabId);
  const kept = (await chrome.storage.session.get(key).catch(() => ({})))[key];
  if (kept && kept.url !== info.url) dropResume(tabId);
});

// "Continua da qui": la scheda deve esserci ancora e mostrare la stessa pagina; la si rimette davanti
// (la foto si può fare solo della scheda visibile) e si riprende la pagina intera dal punto indicato
async function resumeCapture({ tabId, url, from, reach }, home = null) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.url !== url || capturing.has(tab.id)) return false;
  // La proposta deve essere ancora quella: già ripresa dall'altra parte (editor o menu), tolta con «Non
  // continuare» o sostituita da una cattura nuova, non si riprende due volte
  const kept = (await chrome.storage.session.get(resumeKey(tabId)).catch(() => ({})))[resumeKey(tabId)];
  if (!kept || kept.from !== from) return false;
  dropResume(tab.id);
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.update(tab.id, { active: true });
  await sleep(300);
  capture('resume', await chrome.tabs.get(tab.id), { from, reach, group: kept.group, home, size: kept.size });
  return true;
}

// Finita una ripresa: la scheda dell'editor che ha aperta una parte di quella cattura, se c'è, riceve l'avviso
// (vedi «resumed» in document.js). Prima quella da cui la ripresa è partita (home), poi l'ultima guardata. Dà il
// suo numero, o null: allora si apre una scheda nuova, come per ogni cattura.
async function backToEditor(group, home, news) {
  const channel = new BroadcastChannel('resumed');
  const ask = crypto.randomUUID();
  const answers = [];
  try {
    return await new Promise((resolve) => {
      let asked = null;
      const choose = () => {
        if (asked !== null) return;
        const best = answers.sort((a, b) => (b.tab === home) - (a.tab === home) || b.seen - a.seen)[0];
        if (!best) return resolve(null);
        asked = best.tab;
        channel.postMessage({ take: ask, tab: asked, news });
        setTimeout(() => resolve(null), 2000);
      };
      channel.onmessage = ({ data }) => {
        if (data.took === ask) resolve(data.tab);
        else if (data.here === ask) {
          answers.push(data);
          if (data.tab === home) choose();
        }
      };
      channel.postMessage({ ask, group, home });
      setTimeout(choose, 1000);
    });
  } finally {
    channel.close();
  }
}

// Fino a quale riga dell'immagine arriva il contenuto che scorre: sotto può esserci la barra del riquadro
const contentRows = (page, content, head) => Math.round((content + (page.layout === 'page' && head ? page.clip.y : 0)) * page.dpr);

// Uno spazio vuoto è alto almeno così (pixel CSS): meno, può essere il vuoto dentro una lettera
const MIN_GAP = 4;

// Dove finisce una parte (Radu, 27/12/2026; prima finiva dove finiva lo scatto, a volte a metà di una riga): nell'ultima
// metà dell'ultimo scatto, lo spazio vuoto fra due righe più vicino alla fine. Si guarda la parte già composta, con le
// colonne laterali dove cadono davvero. end: la fine piena; le misure sono pixel CSS.
async function quietEnd(page, frames, { width, height, end, start, lastY, sides }) {
  const { dpr } = page;
  // Le colonne laterali vanno del loro passo: di ognuna, il pezzo dopo il taglio deve essere nell'ultimo scatto
  const least = Math.max(lastY + 1, start + 1, ...sides.map((side) => start + side.base - page.clip.y + side.last - side.done));
  const reach = Math.min(seenHeight(page) / 2, end - least);
  if (reach < MIN_GAP * 2) return end;
  const from = height - reach;
  const near = frames.filter((frame) => frame.y + (frame.clip ? frame.clip.h : page.view.h) > from && frame.y < height)
    .map((frame) => ({ ...frame, y: frame.y - from }));
  if (!near.length) return end;
  const canvas = await buildBase({ dpr, frames: near, size: { w: width, h: reach }, fill: page.fill });
  const row = quietRow(canvas.getContext('2d'), canvas.width, 0, canvas.height, Math.round(MIN_GAP * dpr));
  return Math.min(end, Math.max(Math.ceil(least), Math.round(end - (canvas.height - row) / dpr)));
}

// Ha dei segni o un ritaglio. Una copertura messa e poi annullata lascia un elenco vuoto: non conta
async function touched(part) {
  const kept = await loadMarks(part.id);
  return Boolean(kept && (kept.objects.length || kept.crop.x || kept.crop.y || kept.crop.w !== part.width || kept.crop.h !== part.height));
}

// «Continua da qui»: la parte da continuare può finire a metà di una riga. Trova dove tagliarla, senza ancora toccarla:
// chi si ferma e non continua non perde niente. Se intanto è stata modificata, resta com'è. null se non c'è da tagliare.
async function seamBefore(group, end) {
  const part = (await loadPages()).find((one) => one.group === group && one.span?.to === end && !one.span.edited && one.blob);
  if (!part || await touched(part)) return null; // con dei segni o un ritaglio resta com'è
  const { unit } = part;
  const bitmap = await createImageBitmap(part.blob);
  const rows = Math.min(part.span.rows, bitmap.height);
  const reach = Math.floor(Math.min(400 * unit, rows / 2));
  const canvas = new OffscreenCanvas(bitmap.width, Math.max(1, reach));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, reach - rows);
  bitmap.close();
  if (reach < MIN_GAP * unit * 2) return null;
  const cut = quietRow(ctx, canvas.width, 0, reach, Math.round(MIN_GAP * unit));
  const to = Math.round(end - (reach - cut) / unit);
  if (to >= end || to <= part.span.from) return null;
  return { id: part.id, end, to, rows: rows - Math.round((end - to) * unit) };
}

async function trimPart({ id, end, to, rows }) {
  const part = (await loadPages()).find((one) => one.id === id);
  if (!part || part.span?.to !== end || part.span.edited || await touched(part)) return;
  const bitmap = await createImageBitmap(part.blob);
  const canvas = new OffscreenCanvas(bitmap.width, rows);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  const stays = (one) => one.y + one.h / 2 < rows;
  await savePlainPage({
    ...part, blob: await canvas.convertToBlob({ type: 'image/png' }), thumb: await partThumbnail(canvas), height: rows,
    words: (part.words || []).filter(stays), links: (part.links || []).filter(stays), span: { ...part.span, to, rows, trimmed: true },
  });
}

// Una tappa di una cattura lunga diventa una pagina del documento, con il suo testo cercabile.
// end: fin dove arrivano gli scatti (pixel CSS dall'inizio del contenuto che scorre); la parte finisce lì o poco prima
// (vedi quietEnd), e il punto preciso, da cui comincia la tappa successiva, torna in end; null per l'ultima.
// top: dove comincia questa tappa; in una ripresa vicino al fondo il browser può fermare lo scorrimento più
// in alto del punto richiesto, e ciò che sta sopra c'è già nella parte precedente: si taglia.
// head: è la prima parte di una cattura (non di una ripresa). Quando scorre un riquadro interno, le parti sono
// l'immagine di sempre tagliata a fette: la prima ha ciò che sta sopra e di fianco al riquadro, l'ultima la
// barra che gli sta sotto, quelle in mezzo il solo contenuto del riquadro, al suo posto.
// optional: la parte può mancare se non ha contenuto (meno di 2 pixel della pagina); allora restituisce null
async function savePart(tab, page, shots, end, captured, top = shots[0].y, head = true, optional = false) {
  const tail = end === null;
  const { clip, view } = page;
  let content = (end ?? (shots.length ? shotEnd(page, shots.at(-1)) : top)) - top;
  if (optional && content < 2) return null;
  const arranged = arrange(page, shots, { start: top, head, tail });
  let width = view.w;
  let offset = 0; // righe dell'immagine intera che questa parte non ha, in cima
  let height = content;
  if (page.layout === 'panel') width = clip.w;
  if (page.layout === 'page') {
    offset = head ? 0 : clip.y;
    height = (head ? clip.y : 0) + content + (tail ? view.h - clip.y - clip.h : 0);
  }
  const frames = arranged.frames.map((frame) => ({ ...frame, y: frame.y - offset }));
  if (!tail) {
    const quiet = await quietEnd(page, frames, { width, height, end, start: top, lastY: shots.at(-1).y, sides: arranged.sides })
      .catch(() => end);
    height -= end - quiet;
    content -= end - quiet;
    end = quiet;
    // Di ogni colonna laterale, fin dove si è vista: la tappa dopo riprende da lì
    page.sideDone = arranged.sides.map((side) => Math.max(side.done, Math.min(side.end, side.done + clip.y + content - side.base)));
  }
  const canvas = await buildBase({ dpr: page.dpr, frames, size: { w: width, h: height }, fill: page.fill });
  const scale = page.dpr;
  const words = arranged.text.words
    .map((word) => ({ ...word, y: word.y - offset }))
    // Una parola sta nella parte in cui cade il suo centro: è lo stesso criterio con cui pageText la legge
    // (si legge solo se il centro si vede), così sul confine fra due parti non si perde e non si ripete
    .filter((word) => word.y + word.h / 2 >= 0 && word.y + word.h / 2 < height)
    .map((word) => ({ t: word.t, s: word.s, ...(word.head && { head: 1 }), x: word.x * scale, y: word.y * scale, w: word.w * scale, h: word.h * scale }));
  // I link come le parole: quelli il cui centro cade in questa parte
  const links = (arranged.text.links || [])
    .map((link) => ({ ...link, y: link.y - offset }))
    .filter((link) => link.y + link.h / 2 >= 0 && link.y + link.h / 2 < height)
    .map((link) => ({ href: link.href, t: link.t, x: link.x * scale, y: link.y * scale, w: link.w * scale, h: link.h * scale }));
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const id = crypto.randomUUID();
  await savePage({
    id, order: Date.now(), created: Date.now(), captured, blob, thumb: await partThumbnail(canvas),
    width: canvas.width, height: canvas.height, unit: scale, title: tab.title || '', url: tab.url || '', words, links,
    // Il tratto della pagina che contiene, e la riga dell'immagine in cui finisce (vedi seamBefore, e follows in document.js)
    span: { from: top, to: tail ? Math.round(top + content) : end, rows: contentRows(page, content, head) },
    group: page.group, // la cattura a cui appartiene: nella raccolta e in «Salva» le parti sono «Tutta la cattura»
    ads: page.ads || undefined, // «Senza pubblicità»: quante ne sono state nascoste (il timbro lo dice, vedi verify.js)
  });
  return { id, blob, words, links, end };
}

// Altezza di ciò che si vede a ogni scatto: la finestra, oppure il riquadro che scorre
const seenHeight = (page) => (page.clip ? page.clip.h : page.view.h);
// Fin dove arriva uno scatto: la finestra può essere cambiata in altezza dopo di lui
const shotEnd = (page, shot) => shot.y + (page.clip ? page.clip.h : shot.h);

// La finestra è quella dell'ultima foto buona, e in mezzo non è mai cambiata
const sameWindow = (a, b) => a.w === b.w && a.h === b.h && a.dpr === b.dpr && a.resized === b.resized;

// Aspetta che la finestra stia ferma: trascinandone il bordo cambia decine di volte al secondo. Dà le misure, o null se la
// pagina non c'è più; smette se si ferma la cattura.
async function windowStill(tab) {
  let last = null;
  let since = 0;
  while (!stopping.has(tab.id)) {
    const now = await runInPage(tab, pageMeasure).catch(() => null);
    if (!now) return null;
    if (!last || !sameWindow(now, last)) since = Date.now();
    else if (Date.now() - since >= STILL_MS) return now;
    last = now;
    await sleep(200);
  }
  return last;
}

// Miniatura per il pannello del documento, come quelle che fa l'editor (vedi document.js)
async function partThumbnail(canvas) {
  const scale = Math.min(1, 440 / canvas.width);
  const small = new OffscreenCanvas(Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.min(Math.round(canvas.height * scale), 520)));
  const ctx = small.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, small.width, small.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, canvas.width, small.height / scale, 0, 0, small.width, small.height);
  return small.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
}

// Dispone gli scatti nell'immagine finale. Ogni scatto è l'intera finestra, fotografata dopo aver
// scorso fino a y. Se a scorrere è un riquadro interno, di ogni scatto serve solo la parte che lo
// mostra (clip), da mettere all'altezza del contenuto che si vede in quel momento.
// Nelle catture a tappe (vedi savePart) start è l'inizio della parte, head e tail dicono se la parte ha
// ciò che sta sopra e di fianco al riquadro (la prima) e la barra che gli sta sotto (l'ultima).
function arrange(page, shots, { start = shots[0].y, head = true, tail = true } = {}) {
  const { clip, view } = page;
  const last = shots.at(-1);
  const scrolled = last.y - start;
  // L'area dell'elemento scelto è misurata dall'inizio del contenuto: qui parte dal primo scatto
  const rect = page.rect ? { ...page.rect, y: page.rect.y - start } : undefined;

  // Pezzi dell'immagine: ognuno è uno scatto (o una sua parte) con la posizione in cui va messo
  let pieces;
  let extra = {};
  const sides = []; // per ogni colonna laterale, che cosa ne contiene questa parte (vedi savePart)
  if (!clip) {
    pieces = shots.map((shot) => ({ shot, y: shot.y - start }));
    // La finestra è cambiata in altezza a metà: le foto non sono tutte alte uguali (vedi buildBase)
    if (shots.some((shot) => shot.h !== last.h)) extra = { size: { w: view.w, h: scrolled + last.h } };
  } else if (page.layout === 'panel') {
    // Solo il contenuto del riquadro
    pieces = shots.map((shot) => ({ shot, y: shot.y - start, clip }));
    extra = { size: { w: clip.w, h: scrolled + clip.h } };
  } else {
    // Pagina intera: il primo scatto dà tutto ciò che sta sopra e di fianco al riquadro, i successivi
    // allungano solo il riquadro, l'ultimo dà la barra che gli sta sotto (strip). Dove non arriva
    // nessuno scatto resta lo sfondo della pagina.
    const { strip } = page;
    const [first] = shots;
    const below = clip.y + clip.h;
    const rest = view.h - below;
    pieces = [];
    if (head) {
      pieces.push({ shot: first, y: 0, clip: { x: 0, y: 0, w: view.w, h: below } });
      if (strip) {
        // Di fianco alla barra, le colonne laterali della prima schermata scendono fino in fondo alla finestra
        const end = strip.x + strip.w;
        if (strip.x > 0) pieces.push({ shot: first, y: below, clip: { x: 0, y: below, w: strip.x, h: rest } });
        if (end < view.w) pieces.push({ shot: first, x: end, y: below, clip: { x: end, y: below, w: view.w - end, h: rest } });
      }
    }
    pieces.push(...shots.slice(head ? 1 : 0).map((shot) => ({ shot, x: clip.x, y: clip.y + shot.y - start, clip })));
    // Le colonne laterali che scorrono: ogni scatto le mostra spostate dello stesso tratto del riquadro,
    // finché arrivano in fondo; di ogni scatto si prende solo la parte nuova. Poi, se c'era, il pezzo fermo
    // che stava sotto la colonna.
    // done: quanto della colonna sta già nelle tappe prima; base: da dove comincia in questa.
    for (const [i, { clip: side, max, under, step }] of (page.sides || []).entries()) {
      const at = (shot) => Math.min((shot.index ?? 0) * step, max);
      const done = head ? 0 : page.sideDone?.[i] ?? 0;
      const base = head ? side.y : Math.max(side.y, clip.y);
      const whole = max + side.h;
      const place = (offset) => base + offset - done;
      let covered = head ? side.h : done;
      for (const shot of shots) {
        const bottom = at(shot) + side.h;
        if (bottom <= covered) continue;
        const from = Math.max(at(shot), covered);
        pieces.push({ shot, x: side.x, y: place(from), clip: { x: side.x, y: side.y + (from - at(shot)), w: side.w, h: bottom - from } });
        covered = bottom;
      }
      let end = Math.max(covered, done);
      if (under && at(last) >= max && done < whole + under.h) {
        // Dal primo scatto: nell'ultimo ci sono le barre fisse in basso (un banner dei cookie), che non gli appartengono
        pieces.push({ shot: head ? shots[0] : last, x: under.x, y: place(whole), clip: under });
        end = whole + under.h;
      }
      sides.push({ base, done, end, last: done < end ? Math.min(at(last), end) : done });
    }
    if (strip && tail) {
      pieces.push({ shot: last, x: strip.x, y: below + scrolled, clip: { x: strip.x, y: below, w: strip.w, h: rest } });
    }
    // La barra fissa in basso dell'ultima foto, intera: sopra le colonne laterali, dove sarebbe mancata
    if (tail && last.bar) {
      const { bar } = last;
      pieces.push({ shot: last, x: bar.x, y: bar.y + scrolled, clip: bar });
    }
    extra = { size: { w: view.w, h: view.h + scrolled }, fill: page.fill };
  }

  return {
    frames: pieces.map(({ shot, ...place }) => ({ blob: shot.blob, ...place })),
    text: { scale: page.dpr, words: arrangeWords(pieces), links: arrangeWords(pieces, 'links') },
    rect,
    sides,
    ...extra,
  };
}

// Porta le parole lette a ogni scatto nella posizione che hanno nell'immagine finale. La stessa parola
// può comparire in due scatti che si toccano o si sovrappongono: si tiene una volta sola.
// field: 'words', oppure 'links' per le aree dei link, che fanno la stessa strada (un link è lo stesso se ha lo
// stesso indirizzo e lo stesso testo nello stesso punto)
function arrangeWords(pieces, field = 'words') {
  const words = [];
  const placed = new Map(); // testo della parola -> posizioni in cui è già stata messa
  for (const { shot, x = 0, y, clip } of pieces) {
    const area = clip || { x: 0, y: 0, w: Infinity, h: Infinity };
    for (const word of shot[field] || []) {
      // Vale ogni parola che tocca la parte di scatto usata
      if (word.x + word.w <= area.x || word.x >= area.x + area.w) continue;
      if (word.y + word.h <= area.y || word.y >= area.y + area.h) continue;
      const moved = { ...word, x: word.x - area.x + x, y: word.y - area.y + y };
      const key = word.href ? `${word.href}\n${word.t}` : word.t;
      const twins = placed.get(key) || [];
      if (twins.some((twin) => Math.abs(twin.x - moved.x) < 2 && Math.abs(twin.y - moved.y) < 2)) continue;
      placed.set(key, [...twins, moved]);
      words.push(moved);
    }
  }
  return words;
}

// <notes>
// --- Note sulle pagine (vedi note.js) ---

// I siti con delle note: è Chrome a segnare l'icona quando se ne apre una pagina. Un pallino giallo sulle
// pagine che hanno note, tre pallini piccoli sulle altre pagine del sito. Picantex gli consegna solo
// l'elenco delle pagine e dei siti e non viene a sapere quali pagine si visitano. Le regole restano
// salvate in Chrome; si riscrivono quando cambia l'elenco, una volta per volta.
// Dalla 1.14 è spento di serie (Radu, 30/12/2026): Chrome scrive quell'elenco sul disco e lì resta, anche tolte le note e riaperto
// Chrome, e Picantex non può cancellarlo. Lo accende chi vuole, in fondo al pannello delle note, che lo dice.
const marksOn = async () => (await chrome.storage.local.get('iconMarks')).iconMarks === true;
let noteSitesWritten = Promise.resolve();
let noteSites = null; // l'elenco scritto per ultimo, per non riscrivere le regole a ogni parola
function markNoteSites() {
  // In incognito l'icona non si segna: Chrome salva le regole sul disco
  if (INCOGNITO) return noteSitesWritten;
  noteSitesWritten = noteSitesWritten.then(writeNoteRules).catch((error) => {
    noteSites = null; // la prossima volta si riprova
    console.error(error);
  });
  return noteSitesWritten;
}

// Le regole di Chrome rispondono con chrome.runtime.lastError: qui diventa un errore vero
const ruled = (call) => new Promise((resolve, reject) => call(() => {
  if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
  else resolve();
}));

async function writeNoteRules() {
  // Ogni nota con una pagina d'origine la segna, anche quelle del pannello: tornando sul sito, l'icona
  // ricorda che ci sono. Una nota ancora vuota no.
  const notes = (await marksOn()) ? (await listNotes()).filter((note) => note.page && note.text.trim()) : [];
  const sites = [...new Set(notes.map((note) => note.site))].sort();
  const pages = [...new Set(notes.map((note) => note.page))].sort();
  if (`${sites}|${pages}` === noteSites) return;
  noteSites = `${sites}|${pages}`;
  const { onPageChanged, PageStateMatcher, SetIcon } = chrome.declarativeContent;
  await ruled((done) => onPageChanged.removeRules(undefined, done));
  if (!sites.length) return;
  // Una pagina con note: stesso indirizzo, a parte la parte dopo # (i parametri di tracciamento tolti
  // dalla nota fanno cadere il confronto: lì restano i tre pallini del sito). L'indirizzo intero: con
  // queryEquals vuoto Chrome non riconosce le pagine senza «?», cioè quasi tutte
  const pageMatcher = (key) => new PageStateMatcher({ pageUrl: { urlEquals: key } });
  // Le due regole non valgono mai insieme: quella del sito salta le pagine con note. Con una priorità più
  // alta per la pagina non basterebbe: quando una regola smette di valere Chrome lascia vuoto il suo posto,
  // e da lì in poi in quella scheda non mostra più le icone di priorità più bassa (i tre pallini)
  const [siteIcon, pageIcon] = [await markedIcon('site'), await markedIcon('page')];
  await ruled((done) => onPageChanged.addRules([{
    // Il sito, con e senza www: come l'elenco del sito nel menu dell'icona (vedi siteKey in note.js)
    conditions: sites.flatMap((site) => {
      const urlMatches = otherThan(notes.filter((note) => note.site === site).map((note) => note.page));
      return [site, `www.${site}`].map((host) => new PageStateMatcher({ pageUrl: { hostEquals: host, schemes: ['http', 'https'], urlMatches } }));
    }),
    actions: [new SetIcon({ imageData: siteIcon })],
  }, {
    conditions: pages.map(pageMatcher),
    actions: [new SetIcon({ imageData: pageIcon })],
  }], done));
}

// Un'espressione regolare (RE2, come le vuole Chrome) che vale per ogni indirizzo tranne quelli dati: le
// regole di Chrome non hanno un «diverso da». Gli indirizzi stanno in un albero di caratteri; a ogni
// carattere un indirizzo diverso può finire lì, prendere un carattere che nessuno prende, o proseguire.
function otherThan(urls) {
  const root = { next: new Map(), end: false };
  for (const url of new Set(urls)) {
    let node = root;
    for (const char of url) {
      if (!node.next.has(char)) node.next.set(char, { next: new Map(), end: false });
      node = node.next.get(char);
    }
    node.end = true;
  }
  const literal = (char) => (/[\\^$.|?*+()[\]{}\-/]/.test(char) ? `\\${char}` : char);
  const other = (node) => {
    const ways = node.end ? [] : [''];
    ways.push(node.next.size ? `[^${[...node.next.keys()].map(literal).join('')}].*` : '.+');
    for (const [char, next] of node.next) ways.push(literal(char) + other(next));
    return `(?:${ways.join('|')})`;
  };
  return `^${other(root)}$`;
}

chrome.runtime.onStartup.addListener(markNoteSites);

// Il pannello laterale con le note che ti seguono (vedi follow.js): resta aperto cambiando pagina, sito
// o scheda, e non sta dentro le pagine
function followPanel() {
  chrome.sidePanel.setOptions({ path: 'follow.html', enabled: true }).catch(() => {});
}
chrome.runtime.onStartup.addListener(followPanel);

// Le note che non restano (versione gratuita e incognito) stanno solo in memoria (vedi note.js): Chrome le
// toglie uscendo, e con loro quando sono state esportate. I passaggi che le spostano vanno uno alla volta,
// e quelli delle note normali li fa solo la parte normale di Picantex.
let notesMoved = Promise.resolve();
const moveNotes = (step) => {
  notesMoved = notesMoved.then(step).catch((error) => console.error(error));
  return notesMoved;
};
const noteKeys = (all, test = () => true) => Object.keys(all).filter((key) => isNoteKey(key) && test(all[key]));

// Un aggiornamento di Picantex svuota anche la memoria. Chrome lo installa quando Picantex è a riposo
// (pannello e menu chiusi), a qualunque ora: da quando è pronto, le note della versione gratuita hanno
// una copia nell'archivio che le segue, e installato l'aggiornamento tornano in memoria e la copia si toglie.
// Quelle in incognito no: per loro sparire è la promessa.
chrome.runtime.onUpdateAvailable.addListener(() => {
  if (!INCOGNITO) chrome.storage.session.set({ updateReady: true }).then(carryNotes, () => {});
});
function carryNotes() {
  if (INCOGNITO) return notesMoved;
  return moveNotes(async () => {
    const held = await chrome.storage.session.get(null);
    if (!held.updateReady) return;
    await saveCarried(noteKeys(held, (note) => !note.incognito).map((key) => held[key]));
  });
}
const isOlder = (version, than) => {
  const [a, b] = [version, than].map((v) => v.split('.').map(Number));
  const at = b.findIndex((n, i) => n !== (a[i] || 0));
  return at >= 0 && (a[at] || 0) < b[at];
};
chrome.runtime.onInstalled.addListener(({ reason, previousVersion }) => {
  if (reason !== 'update' || INCOGNITO) return;
  // Le novità di questa versione: il menu dell'icona le mostra finché non le chiudi (vedi popup.js). Solo quando
  // cambia la versione vera e propria (1.9 → 1.10), non per una correzione (1.9 → 1.9.1)
  const release = (version = '') => version.split('.').slice(0, 2).join('.');
  const current = release(chrome.runtime.getManifest().version);
  if (release(previousVersion) !== current) chrome.storage.local.set({ news: current }).catch(() => {});
  // La 1.13.2 corregge un difetto che riguarda i file già salvati: lo si dice a chiunque arrivi da una versione prima,
  // anche se salta alla 1.14 (Radu, 29/12/2026). Chi installa da zero non passa di qui
  if (previousVersion && isOlder(previousVersion, '1.13.2')) chrome.storage.local.set({ newsFix: true }).catch(() => {});
  // Il segno sull'icona si spegne: a chi ha delle note lo dice il pannello (vedi follow.js)
  if (previousVersion && isOlder(previousVersion, '1.14')) chrome.storage.local.set({ marksNews: true }).then(markNoteSites).catch(() => {});
  moveNotes(async () => {
    const { [CARRIED]: earlier = [] } = await chrome.storage.local.get(CARRIED); // da una versione prima della 1.14
    const notes = [...earlier, ...await loadCarried().catch(() => [])];
    if (notes.length) await chrome.storage.session.set(Object.fromEntries(notes.map((note) => [NOTE_PREFIX + note.id, note])));
    await chrome.storage.local.remove([CARRIED, 'notesExportedAt']);
    await saveCarried([]);
  });
});

// Riaprendo Chrome: la copia di un aggiornamento rimasto a metà si butta, e anche le note che ne fossero
// appena tornate (se l'aggiornamento si è installato all'avvio); Chrome può avvisare dell'avvio e
// dell'aggiornamento in un ordine o nell'altro, ma i passaggi vanno uno alla volta. Nella versione
// gratuita nemmeno sul disco restano note, per esempio da quando c'era la fascia Dossier.
chrome.runtime.onStartup.addListener(() => !INCOGNITO && moveNotes(async () => {
  await chrome.storage.local.remove([CARRIED, 'notesExportedAt']);
  await chrome.storage.session.remove(noteKeys(await chrome.storage.session.get(null)));
  if (!(await noteMemory())) await chrome.storage.local.remove(noteKeys(await chrome.storage.local.get(null)));
  await saveCarried([]);
}));

// Cambiando fascia le note cambiano posto: con la fascia Dossier restano (sul disco), senza stanno in
// memoria. Quelle in incognito restano comunque in memoria. Se una nota c'è già dall'altra parte, vale la
// più recente.
function placeNotes(kept) {
  if (INCOGNITO) return notesMoved;
  return moveNotes(async () => {
    const [from, to] = kept ? [chrome.storage.session, chrome.storage.local] : [chrome.storage.local, chrome.storage.session];
    const all = await from.get(null);
    const keys = noteKeys(all, (note) => !note.incognito);
    if (!keys.length) return;
    const there = await to.get(keys);
    await to.set(Object.fromEntries(keys.filter((key) => !(there[key]?.updated >= all[key].updated)).map((key) => [key, all[key]])));
    await from.remove(keys);
  });
}

// In incognito le note durano quanto la sessione in incognito: chiusa l'ultima finestra spariscono, e
// quelle di una sessione già finita (se Chrome non ha fatto in tempo a dirlo) si tolgono appena ne
// comincia un'altra (vedi incognitoSession in note.js). Lo fa la parte in incognito, l'unica che vede
// quelle finestre.
function forgetIncognitoNotes() {
  return moveNotes(async () => {
    const open = (await chrome.windows.getAll()).length > 0;
    const session = open ? await incognitoSession() : null;
    const held = await chrome.storage.session.get(null);
    const gone = noteKeys(held, (note) => note.incognito && note.incognito !== session);
    if (!open) gone.push('incognitoExportedAt');
    if (gone.length) await chrome.storage.session.remove(gone);
  });
}
if (INCOGNITO) {
  forgetIncognitoNotes();
  chrome.windows.onRemoved.addListener(forgetIncognitoNotes);
}
// Le schede chiuse non tengono più vivo il ricordo delle loro note (vedi goToNote in note.js)
chrome.tabs.onRemoved.addListener((tabId) => releaseNoteTab(tabId));

// La fascia, tenuta anche qui per decidere subito, nel tasto o nel clic, se aprire il pannello: dopo
// un'attesa Chrome non lo permetterebbe più (vedi addNote). Al primo risveglio del servizio vale la
// versione gratuita finché la lettura non arriva.
let memoryNow = false;
noteMemory().then((memory) => { memoryNow = memory; }, () => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.tier) {
    memoryNow = changes.tier.newValue === 'dossier';
    placeNotes(memoryNow);
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.iconMarks) markNoteSites();
  if (!notesChanged(changes)) return;
  markNoteSites();
  if (area === 'session') carryNotes();
});

// L'icona di Picantex segnata in basso a destra: kind 'page', un pallino giallo (note su questa pagina);
// 'site', tre pallini piccoli raggruppati (note su altre pagine del sito)
async function markedIcon(kind) {
  const icons = {};
  for (const size of [16, 32]) {
    const bitmap = await createImageBitmap(await (await fetch(chrome.runtime.getURL(`icons/icon${size}.png`))).blob());
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, size, size);
    const dot = (x, y, radius) => {
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = '#fdd835';
      ctx.fill();
      ctx.lineWidth = Math.max(1, size / 16);
      ctx.strokeStyle = '#26282c';
      ctx.stroke();
    };
    if (kind === 'page') {
      const radius = size * 0.24;
      dot(size - radius - size / 32, size - radius - size / 32, radius);
    } else {
      const radius = size * 0.13;
      const edge = size - radius - size / 24;
      dot(edge, edge, radius);
      dot(edge - radius * 2.3, edge, radius);
      dot(edge - radius * 1.15, edge - radius * 2.1, radius);
    }
    icons[size] = ctx.getImageData(0, 0, size, size);
  }
  return icons;
}

// Nota a margine: una nota a fianco, nel pannello, che si apre subito
function addSideNote(tab, quote) {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  panelNote(tab, quote);
}

// Una nota nel pannello, nata da una scheda: cita il testo scelto (quello del tasto destro, o quello
// selezionato sulla pagina) e ne ricorda la pagina. La crea il servizio, che resta in vita anche quando,
// aprendosi il pannello, il menu dell'icona si chiude. Il testo selezionato si legge subito, anche su una
// pagina che non ha finito di caricarsi, e anche nei riquadri della pagina dello stesso sito.
function panelNote(tab, quote) {
  (async () => {
    await loadLanguage();
    const chosen = quote ?? await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true }, func: () => String(getSelection() || ''), injectImmediately: true,
    }).then((frames) => frames.map((frame) => frame.result).find(Boolean) || '', () => '');
    await addPanelNote(tab, chosen);
  })().catch(() => {});
}

// Alt+M: la nota a margine. Alt+N (solo nella copia di lavoro, per ora): la nota sulla pagina con la
// fascia Dossier, a margine senza.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'add-side-note' && tab) addSideNote(tab);
  // Alt+P (Ctrl+Maiusc+P su Mac): la pagina intera della scheda davanti, come dal menu dell'icona (1.12, deciso il 28/11;
  // Alt+Maiusc+P Chrome non lo accetta come tasto proposto). Vale come un clic sull'icona: accesso solo a questa scheda
  if (command === 'capture-full' && tab) splitTarget(tab).then((target) => capture('full', target), () => capture('full', tab));
});

// Vista divisa di Chrome (l'articolo aperto «Accanto» a Jumpy): se la metà attiva non si lascia catturare e l'altra sì,
// si cattura l'altra, portandola davanti (Radu, 15/12/2026; come il menu dell'icona, vedi captureTarget in popup.js).
// Chrome dà l'accesso all'altra metà solo con il permesso facoltativo delle più schede; senza, resta la metà attiva.
async function splitTarget(tab) {
  const none = chrome.tabs.SPLIT_VIEW_ID_NONE ?? -1;
  if (tab.splitViewId === undefined || tab.splitViewId === none) return tab;
  const canScript = (id) => chrome.scripting.executeScript({ target: { tabId: id }, func: () => true }).then(() => true, () => false);
  if (await canScript(tab.id)) return tab;
  const other = (await chrome.tabs.query({ windowId: tab.windowId })).find((half) => half.splitViewId === tab.splitViewId && half.id !== tab.id);
  if (!other || !(await canScript(other.id))) return tab;
  await chrome.tabs.update(other.id, { active: true });
  await sleep(300);
  return chrome.tabs.get(other.id);
}

// </notes>

// --- Funzioni eseguite dentro la pagina (devono essere autosufficienti) ---

// Misura la pagina, decide che cosa far scorrere (la finestra oppure un riquadro interno) e calcola
// le posizioni da fotografare. usePicked: va catturato l'elemento scelto dall'utente.
// panels: i riquadri interni si possono far scorrere; altrimenti scorre solo la finestra.
// maxHeight: pixel reali di un'immagine; maxTotal: pixel CSS di una cattura a tappe. Le tappe valgono per
// tutto ciò che scorre per intero, la pagina o un riquadro interno; l'area di un elemento scelto resta in
// una sola immagine.
// resumeFrom: si riparte da quel punto del contenuto che scorre (non per un elemento scelto)
function pagePrepare(maxHeight, maxTotal, usePicked, panels, resumeFrom = null) {
  const MIN_HIDDEN = 8; // sotto questa misura, in pixel, il contenuto nascosto non fa di un riquadro uno che scorre
  // Esc ferma la cattura e tiene quello che è già stato catturato (lo toglie pageRestore)
  // Solo l'Esc dell'utente (isTrusted): uno script della pagina non deve poter troncare la cattura.
  // Un ascoltatore rimasto da una cattura precedente si toglie, se no Esc resterebbe bloccato.
  if (window.__picantexStop) window.removeEventListener('keydown', window.__picantexStop, true);
  window.__picantexStop = (e) => {
    if (!e.isTrusted || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    chrome.runtime.sendMessage({ type: 'stop-capture' });
  };
  window.addEventListener('keydown', window.__picantexStop, true);
  const dpr = window.devicePixelRatio;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const root = document.scrollingElement || document.documentElement;
  const picked = usePicked ? window.__picantexElement : null;
  if (usePicked && !picked?.isConnected) return null;

  // Il genitore di un nodo, uscendo anche dagli shadow DOM
  const parentOf = (node) => node.parentElement || node.getRootNode().host || null;
  const within = (node, container) => {
    for (let n = node; n; n = parentOf(n)) if (n === container) return true;
    return false;
  };
  // Un riquadro con del contenuto nascosto; scrolls dice se lo si può anche far scorrere
  const hides = (el) => el !== root && el.scrollHeight - el.clientHeight > MIN_HIDDEN
    && /auto|scroll|overlay/.test(getComputedStyle(el).overflowY);
  const scrolls = (el) => panels && hides(el);
  // Area interna di un riquadro, senza bordi né barre di scorrimento
  const innerBox = (el) => {
    const r = el.getBoundingClientRect();
    const left = r.left + el.clientLeft;
    const top = r.top + el.clientTop;
    return { left, top, right: left + el.clientWidth, bottom: top + el.clientHeight };
  };

  // Il riquadro principale tra quelli che scorrono: occupa almeno un quarto della finestra, è in
  // primo piano e, a parità di grandezza, è quello che nasconde più contenuto
  const findMain = () => {
    const found = [];
    const visit = (scope) => {
      for (const el of scope.querySelectorAll('*')) {
        if (el.shadowRoot) visit(el.shadowRoot);
        if (!hides(el) || !el.checkVisibility({ visibilityProperty: true })) continue;
        const box = innerBox(el);
        const left = Math.max(box.left, 0);
        const top = Math.max(box.top, 0);
        const w = Math.min(box.right, vw) - left;
        const h = Math.min(box.bottom, vh) - top;
        if (w <= 0 || h <= 0 || w * h < vw * vh * 0.25) continue;
        const front = document.elementFromPoint(left + w / 2, top + h / 2);
        if (!front || !(within(front, el) || within(el, front))) continue;
        found.push({ el, score: w * h * Math.sqrt(el.scrollHeight - el.clientHeight) });
      }
    };
    visit(document);
    found.sort((a, b) => b.score - a.score);
    return found[0]?.el || null;
  };

  let scroller = null; // null: scorre la finestra
  let whole = true;    // si cattura tutto ciò che scorre, non il solo elemento scelto
  // Vero se resta fuori il contenuto di un riquadro perché l'utente non ha chiesto di farli scorrere
  let missed = false;
  if (picked && scrolls(picked)) {
    scroller = picked;
  } else if (picked) {
    whole = false;
    missed = hides(picked);
    // Se l'elemento non sta nel riquadro che lo contiene, è quello a dover scorrere
    const size = picked.getBoundingClientRect();
    for (let a = parentOf(picked); a && !scroller; a = parentOf(a)) {
      if (scrolls(a) && (size.height > a.clientHeight + 1 || size.width > a.clientWidth + 1)) scroller = a;
    }
  } else {
    // La pagina è ferma (o quasi) se non ha altro da mostrare, o se il suo scorrimento è bloccato
    const html = getComputedStyle(document.documentElement).overflowY;
    const overflow = html === 'visible' && document.body ? getComputedStyle(document.body).overflowY : html;
    if (/hidden|clip/.test(overflow) || root.scrollHeight - vh <= vh * 0.1) {
      const main = findMain();
      if (panels) scroller = main;
      else missed = Boolean(main);
    }
  }

  // Posizioni da ripristinare alla fine: la finestra e ogni riquadro che può essere stato spostato
  const saved = window.__picantexCapture || { x: window.scrollX, y: window.scrollY, trail: [] };
  for (let node = scroller || picked; node; node = parentOf(node)) {
    if (!saved.trail.some(([known]) => known === node)) saved.trail.push([node, node.scrollLeft, node.scrollTop]);
  }
  if (picked) (scroller || picked).scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });

  let clip = null;                      // parte della finestra in cui si vede il riquadro
  let port = { top: 0, bottom: vh };    // bordi entro cui il contenuto scorre
  const overrides = [];
  if (scroller) {
    // Niente barra, niente agganci e niente animazioni mentre lo si fa scorrere
    for (const [name, value] of [['scrollbar-width', 'none'], ['scroll-snap-type', 'none'], ['scroll-behavior', 'auto']]) {
      overrides.push([name, scroller.style.getPropertyValue(name), scroller.style.getPropertyPriority(name)]);
      scroller.style.setProperty(name, value, 'important');
    }
    const box = innerBox(scroller);
    port = { top: box.top, bottom: box.bottom };
    // Solo ciò che cade nella finestra, e sui pixel interi dello schermo: un bordo a metà pixel
    // lascerebbe una riga sfumata a ogni giunzione
    const snap = (value, round) => round(value * dpr) / dpr;
    const x = snap(Math.max(box.left, 0), Math.ceil);
    const y = snap(Math.max(box.top, 0), Math.ceil);
    clip = {
      x, y,
      w: Math.max(1, snap(Math.min(box.right, vw), Math.floor) - x),
      h: Math.max(1, snap(Math.min(box.bottom, vh), Math.floor) - y),
    };
  }

  // Pagina intera con un riquadro che scorre: anche le colonne di fianco a lui che nascondono del contenuto
  // (l'indice di una documentazione, l'elenco delle conversazioni) scorrono, ognuna nella sua colonna, così
  // nell'immagine si vedono per intero. Sotto di loro, nella stessa colonna, può esserci un pezzo fermo (la
  // scelta della lingua): va messo dopo la fine della colonna (under).
  const sides = [];
  // (non in una ripresa: le colonne sono già nelle parti fatte prima)
  if (scroller && !picked && panels && resumeFrom === null) {
    const mainBox = innerBox(scroller);
    const visit = (scope) => {
      for (const el of scope.querySelectorAll('*')) {
        if (el.shadowRoot) visit(el.shadowRoot);
        if (el === scroller || within(el, scroller) || within(scroller, el)) continue;
        if (!hides(el) || !el.checkVisibility({ visibilityProperty: true })) continue;
        if (sides.some((side) => within(el, side.el) || within(side.el, el))) continue;
        const box = innerBox(el);
        const left = Math.max(box.left, 0);
        const right = Math.min(box.right, vw);
        const top = Math.max(box.top, 0);
        const bottom = Math.min(box.bottom, vh);
        // Una colonna vera: abbastanza grande, di fianco al riquadro (non sopra né sotto), in primo piano
        if (right - left < 60 || bottom - top < 100) continue;
        if (right > mainBox.left + 1 && left < mainBox.right - 1) continue;
        if (bottom <= mainBox.top || top >= mainBox.bottom) continue;
        const front = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        if (!front || !(within(front, el) || within(el, front))) continue;
        sides.push({ el, box: { left, right, top, bottom } });
      }
    };
    visit(document);
  }

  // Pagina intera che scorre tutta, con accanto una colonna agganciata o fissa che ha una barra sua (il menu di un
  // report, l'indice di una documentazione): negli scatti resterebbe ferma, e Picantex la nasconde dopo il primo per
  // non ripeterla, così le voci nascoste nella sua barra non si vedrebbero mai (il menu del report di TrustyRunner,
  // Radu, 5/12/2026). Per il tempo della cattura la si «srotola»: senza aggancio né limite d'altezza scorre con la
  // pagina e ci finisce intera, una volta sola. Anche in una ripresa, perché la pagina sia disposta come prima.
  if (!scroller && !picked) {
    const pinned = [];
    const visit = (scope) => {
      for (const el of scope.querySelectorAll('*')) {
        if (el.shadowRoot) visit(el.shadowRoot);
        // Anche una colonna agganciata senza niente di nascosto: se comincia a metà della prima schermata e finisce sotto
        // (il menu del report di TrustyRunner su uno schermo alto, Radu 6/12), dal secondo scatto è agganciata e viene
        // nascosta, e le voci sotto la prima schermata non le fotografa nessuno; se è più alta dello schermo, le voci si
        // ripeterebbero. Srotolata (resta al suo posto nella pagina) esce intera, una volta sola; corta, esce in cima
        // come prima.
        const sticky = getComputedStyle(el).position === 'sticky';
        if (!(hides(el) || sticky) || !el.checkVisibility({ visibilityProperty: true })) continue;
        if (pinned.some((column) => within(el, column.el) || within(column.el, el))) continue;
        // Ciò che la tiene ferma: lei stessa o un contenitore agganciato o fisso
        let pin = null;
        for (let node = el; node && node !== document.body && node !== document.documentElement; node = parentOf(node)) {
          if (/sticky|fixed/.test(getComputedStyle(node).position)) { pin = node; break; }
        }
        if (!pin) continue;
        // Una colonna: abbastanza grande ma stretta rispetto alla finestra (misurata tutta, non solo la parte che si vede)
        if (el.clientWidth < 60 || el.clientHeight < 100 || el.clientWidth > vw * 0.45) continue;
        // Se in questo momento se ne vede poco (comincia in fondo alla finestra o più giù, come il menu sotto i riquadri
        // di una scansione Free di TrustyRunner, Radu 6/12) la si porta in vista per guardarla; la finestra torna poi
        // dov'era, qui sotto
        let box = innerBox(el);
        if (Math.min(box.bottom, vh) - Math.max(box.top, 0) < Math.min(100, el.clientHeight)) {
          window.scrollBy({ top: box.top - vh / 4, behavior: 'instant' });
          box = innerBox(el);
        }
        const left = Math.max(box.left, 0);
        const right = Math.min(box.right, vw);
        const top = Math.max(box.top, 0);
        const bottom = Math.min(box.bottom, vh);
        if (right - left < 1 || bottom - top < 1) continue;
        // Fa parte della disposizione della pagina: sotto di lei ci sono solo i suoi contenitori. Un riquadro
        // sospeso sopra il contenuto (la chat di assistenza in un angolo) resta com'è.
        const beside = [0.25, 0.5, 0.75].every((fy) => {
          const stack = document.elementsFromPoint((left + right) / 2, top + (bottom - top) * fy);
          const at = stack.findIndex((node) => within(node, el));
          return at >= 0 && stack.slice(at + 1).every((node) => within(node, el) || within(el, node) || within(pin, node));
        });
        if (beside) pinned.push({ el, pin, hidden: hides(el) });
      }
    };
    const startX = window.scrollX;
    const startY = window.scrollY;
    visit(document);
    window.scrollTo({ left: startX, top: startY, behavior: 'instant' });
    // Spento l'interruttore, l'editor dice come averla intera; solo se nasconde davvero delle voci, non per ogni menu agganciato
    if (!panels && pinned.some((column) => column.hidden)) missed = true;
    if (panels) {
      const set = (el, name, value) => {
        overrides.push([name, el.style.getPropertyValue(name), el.style.getPropertyPriority(name), el]);
        el.style.setProperty(name, value, 'important');
      };
      for (const { el, pin } of pinned) {
        if (!saved.trail.some(([known]) => known === el)) saved.trail.push([el, el.scrollLeft, el.scrollTop]);
        el.scrollTo({ top: 0, behavior: 'instant' });
        const from = pin.getBoundingClientRect();
        if (getComputedStyle(pin).position === 'fixed') {
          // Fissa: diventa una colonna appoggiata alla pagina nello stesso punto, che scorre con lei
          set(pin, 'position', 'absolute');
          set(pin, 'top', '0px');
          set(pin, 'left', '0px');
          set(pin, 'right', 'auto');
          set(pin, 'bottom', 'auto');
          set(pin, 'width', `${from.width}px`);
          const origin = pin.getBoundingClientRect();
          set(pin, 'top', `${from.top - origin.top}px`);
          set(pin, 'left', `${from.left - origin.left}px`);
        } else {
          set(pin, 'position', 'static'); // agganciata: torna al suo posto nel flusso della pagina
        }
        // Dalla colonna al contenitore che la teneva ferma: niente limite d'altezza, niente barra
        for (let node = el; node; node = node === pin ? null : parentOf(node)) {
          set(node, 'max-height', 'none');
          set(node, 'height', 'auto');
        }
        set(el, 'overflow-y', 'visible');
        set(el, 'flex', 'none'); // in una colonna flessibile, alta quanto il suo contenuto
      }
    }
  }

  const size = clip ? clip.h : vh; // altezza di ciò che si vede a ogni tappa
  const reach = scroller ? scroller.scrollHeight - scroller.clientHeight + size : Math.max(root.scrollHeight, vh);
  let from = 0;
  let to = reach;
  let rect;
  if (picked && !whole) {
    // Area dell'elemento rispetto all'inizio del contenuto che scorre: basta fotografare quel tratto
    const r = picked.getBoundingClientRect();
    const top = r.top - (clip ? clip.y : 0) + (scroller ? scroller.scrollTop : window.scrollY);
    rect = { x: r.left - (clip ? clip.x : 0), y: top, w: r.width, h: r.height };
    from = Math.max(0, Math.floor(top));
    to = Math.min(reach, Math.ceil(top + r.height));
  }

  if (resumeFrom !== null && !picked) from = Math.max(0, Math.min(resumeFrom, reach - 1));

  // Nella pagina intera attorno al riquadro resta il resto della finestra, che conta nell'altezza finale
  const layout = !clip ? null : picked ? 'panel' : 'page';
  const around = layout === 'page' ? vh - size : 0;

  // Sotto il riquadro può esserci una barra larga quanto la finestra, oppure una barra solo sua con
  // di fianco le colonne laterali che scendono fino in fondo. strip dice quanta larghezza ne va presa.
  let strip = null;
  const below = clip ? clip.y + clip.h : vh;
  if (layout === 'page' && vh - below >= 1) {
    // La barra è il contenitore più esterno di ciò che sta sotto il riquadro, fra quelli che non
    // contengono anche il riquadro: la sua larghezza è quella da prendere
    let bar = null;
    const under = document.elementFromPoint(clip.x + clip.w / 2, (below + vh) / 2);
    for (let node = under; node && !within(scroller, node); node = parentOf(node)) bar = node;
    const end = clip.x + clip.w;
    const box = bar ? bar.getBoundingClientRect() : { left: clip.x, right: end };
    const left = Math.max(0, Math.floor(Math.min(box.left, clip.x)));
    const right = Math.min(vw, Math.ceil(Math.max(box.right, end)));
    strip = { x: left, w: right - left };
  }

  // A tappe tutto ciò che scorre per intero, la pagina o un riquadro; l'area di un elemento scelto resta in
  // una sola immagine
  const staged = !rect;
  const limit = staged ? maxTotal : Math.floor(maxHeight / dpr) - around;
  const total = Math.min(to - from, Math.max(limit, size));
  // Le tappe si sovrappongono di un pixel: copre gli arrotondamenti dello scorrimento e, sugli schermi
  // a densità non intera (110%, 125%…), l'altezza dei fotogrammi in pixel reali, che non è un numero
  // intero: senza sovrapposizione ogni tanto resterebbe una riga vuota, nera nei PDF
  const step = Math.max(1, size - 1);
  const positions = [];
  const lastStop = from + total - size;
  for (let y = from; y < lastStop; y += step) positions.push(y);
  // L'ultima tappa chiede un pixel in più: il browser si ferma al vero fondo, che sugli schermi
  // ad alta densità può non essere un numero intero
  positions.push(lastStop > from ? lastStop + 1 : from);

  const fill = [document.body, document.documentElement]
    .map((el) => el && getComputedStyle(el).backgroundColor)
    .find((color) => color && !/^transparent$|^rgba\(.*,\s*0\)$/.test(color));

  // Le colonne laterali: niente barra, si parte dall'inizio, e alla fine tornano dov'erano
  const snapTo = (value, round) => round(value * dpr) / dpr;
  const columns = sides.map(({ el, box }) => {
    if (!saved.trail.some(([known]) => known === el)) saved.trail.push([el, el.scrollLeft, el.scrollTop]);
    overrides.push(['scrollbar-width', el.style.getPropertyValue('scrollbar-width'), el.style.getPropertyPriority('scrollbar-width'), el]);
    el.style.setProperty('scrollbar-width', 'none', 'important');
    const x = snapTo(box.left, Math.ceil);
    const y = snapTo(box.top, Math.ceil);
    const sideClip = { x, y, w: snapTo(box.right, Math.floor) - x, h: snapTo(box.bottom, Math.floor) - y };
    // Il pezzo fermo sotto la colonna, fino al fondo del riquadro principale
    const end = clip.y + clip.h;
    const under = end - (sideClip.y + sideClip.h) >= 1
      ? { x: sideClip.x, y: sideClip.y + sideClip.h, w: sideClip.w, h: end - (sideClip.y + sideClip.h) } : null;
    // Ogni colonna scorre del suo passo (quello che mostra, meno un pixel), non di quello del riquadro: se è più
    // bassa di lui, fra uno scatto e l'altro resterebbe una striscia mai fotografata
    const step = Math.max(1, Math.floor(sideClip.h) - 1);
    return { clip: sideClip, max: Math.max(0, el.scrollHeight - el.clientHeight), under, step };
  });
  // La pagina è cambiata dall'ultima volta? Il numero cresce a ogni modifica: finché resta uguale, fra uno scatto e
  // l'altro si riusa ciò che si è già trovato (le barre fisse, vedi pageScrollTo; i separatori del testo, vedi pageText)
  // invece di ripassare tutti gli elementi: su una pagina enorme erano quasi due secondi a foto (Radu, 27/12/2026).
  let version = 0;
  let sheets = '';
  // Non contano i segni di Picantex: ciò che nasconde nella foto e l'avanzamento nel titolo della scheda
  const note = (records) => {
    if (records.some((record) => record.attributeName !== 'data-picantex-hidden'
      && !(record.target.parentElement?.closest('title') || record.target.localName === 'title'))) version += 1;
  };
  const watcher = new MutationObserver(note);
  watcher.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const pageVersion = () => {
    note(watcher.takeRecords());
    // Un foglio di stile arrivato, o una regola aggiunta da uno script, non passa dall'osservatore
    const now = [...document.styleSheets, ...document.adoptedStyleSheets].map((sheet) => {
      try {
        return `${sheet.disabled}${sheet.cssRules.length}`;
      } catch {
        return 'x'; // di un altro sito: le sue regole non si possono leggere
      }
    }).join() + window.innerWidth + '×' + window.innerHeight;
    if (now !== sheets) version += 1;
    sheets = now;
    return version;
  };
  window.__picantexCapture?.watcher?.disconnect();
  if (window.__picantexCapture?.onResize) window.removeEventListener('resize', window.__picantexCapture.onResize);
  // Quante volte la finestra è cambiata: anche una che torna com'era fra un controllo e l'altro (vedi pageMeasure)
  const onResize = (e) => { if (e.isTrusted) window.__picantexCapture.resized += 1; };
  window.addEventListener('resize', onResize);
  window.__picantexCapture = {
    ...saved, onResize, resized: 0, watcher, pageVersion, floating: null, separators: null, scroller, clip, port, overrides, only: Boolean(picked) && !whole,
    // Per ogni colonna, gli elementi posizionati che stanno in cima (un pulsante «chiudi l'indice»): se negli scatti
    // successivi sono ancora lì invece di scorrere via, restano fermi in modo loro e vanno tenuti solo nel primo
    // (dentro la colonna o appoggiati sopra di lei, come su Stripe)
    sides: sides.map((side, i) => {
      const box = side.el.getBoundingClientRect();
      const pinned = [...document.querySelectorAll('*')].filter((node) => {
        if (node.contains(side.el) || getComputedStyle(node).position === 'static') return false;
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 80 && r.top >= box.top - 1 && r.top - box.top < 40
          && r.left >= box.left - 1 && r.right <= box.right + 1;
      });
      return { el: side.el, step: columns[i].step, pinned };
    }),
  };
  return {
    dpr, positions, clip, layout, rect, strip, missed, staged, from, to: from + total, reach, sides: columns,
    truncated: to - from > total,
    view: { w: vw, h: vh },
    fill: fill || '#ffffff',
  };
}

// Le misure della pagina adesso (non della finestra: anche lo zoom e il pannello laterale la restringono), per accorgersi che
// è cambiata rispetto alle foto già fatte. null: non è più la pagina preparata.
function pageMeasure() {
  const capture = window.__picantexCapture;
  if (!capture) return null;
  const root = document.scrollingElement || document.documentElement;
  return {
    w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio,
    reach: capture.scroller ? 0 : Math.max(root.scrollHeight, window.innerHeight), resized: capture.resized,
  };
}

// La finestra è cambiata solo in altezza: le posizioni che restano da fotografare, da from a to (come in pagePrepare)
function pageNewHeight(from, to) {
  const size = window.innerHeight;
  window.__picantexCapture.port = { top: 0, bottom: size };
  const lastStop = to - size;
  const positions = [];
  for (let y = from; y < lastStop; y += Math.max(1, size - 1)) positions.push(y);
  positions.push(lastStop > from ? lastStop + 1 : Math.max(0, Math.min(from, lastStop + 1)));
  return positions;
}

// Un avviso sulla pagina, fra un tentativo e l'altro: mai durante le foto. Senza testo, lo toglie.
async function pageNotice(text) {
  document.getElementById('picantex-notice')?.remove();
  if (text) {
    const note = document.createElement('div');
    note.id = 'picantex-notice';
    note.setAttribute('role', 'status');
    note.style.all = 'initial';
    Object.assign(note.style, {
      display: 'block', position: 'fixed', top: '16px', left: '50%', transform: 'translateX(-50%)', zIndex: '2147483647',
      boxSizing: 'border-box', width: 'max-content', maxWidth: 'calc(100vw - 32px)', padding: '10px 16px', borderRadius: '8px',
      background: '#26282c', color: '#fff', font: '500 15px/1.4 system-ui, sans-serif', pointerEvents: 'none',
    });
    note.textContent = text;
    document.documentElement.appendChild(note);
  }
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

// Scorre fino a y e nasconde ciò che starebbe fermo, ripetendosi in ogni scatto: elementi fissi,
// intestazioni agganciate al bordo e, quando scorre un riquadro, quello che gli sta sopra.
// resumed: cattura ripresa con "Continua da qui": nemmeno il primo scatto è l'inizio della pagina
async function pageScrollTo(y, index, count, resumed = false) {
  // La pagina si è ricaricata (o è un'altra) durante la cattura: quello che pagePrepare aveva preparato non c'è più
  if (!window.__picantexCapture) return null;
  const { scroller, clip, port, only, sides = [] } = window.__picantexCapture;
  if (scroller) scroller.scrollTo({ top: y, behavior: 'instant' });
  else window.scrollTo({ left: window.scrollX, top: y, behavior: 'instant' });
  // Le colonne laterali scorrono ognuna del suo passo, uno per scatto, fin dove arrivano (vedi pagePrepare e arrange)
  for (const { el, step } of sides) el.scrollTo({ top: index * step, behavior: 'instant' });
  for (const el of document.querySelectorAll('[data-picantex-hidden]')) el.removeAttribute('data-picantex-hidden');

  // Il controllo si ripete subito prima della foto (vedi pageRehide): certe pagine fanno comparire una
  // barra fissa solo qualche istante dopo lo scorrimento (la barra compatta della pagina dei risultati di
  // Google), e senza un secondo controllo finirebbe nel fotogramma
  // Gli elementi fissi o agganciati, anche quelli che ora non si vedono: si cercano in tutta la pagina solo se è
  // cambiata; dove stanno e se vanno nascosti si guarda ogni volta (vedi pagePrepare)
  const floating = () => {
    const capture = window.__picantexCapture;
    const version = capture.pageVersion();
    const scope = scroller || document.body;
    // Una barra può diventare fissa anche senza che la pagina cambi, solo con lo stile (una regola modificata sul posto,
    // un'animazione legata allo scorrimento): si guarda chi c'è in cima, a metà e in fondo alla finestra, e se è una
    // barra che l'elenco non conosce si cerca di nuovo (Pepe, 27/12/2026)
    const unknown = () => {
      const seen = new Set(capture.floating.list);
      const { innerWidth: w, innerHeight: h } = window;
      for (const y of [4, 24, 60, 110, h * 0.3, h * 0.5, h * 0.7, h - 110, h - 60, h - 24, h - 4]) {
        for (const x of [0.04, 0.27, 0.5, 0.73, 0.96]) {
          for (let el = document.elementFromPoint(w * x, y); el && !seen.has(el); el = el.parentElement) {
            seen.add(el);
            if (/^(fixed|sticky)$/.test(getComputedStyle(el).position) && el !== scope && scope.contains(el)) return true;
          }
        }
      }
      return false;
    };
    if (capture.floating?.version !== version || unknown()) {
      const list = [...scope.querySelectorAll('*')]
        .filter((el) => /^(fixed|sticky)$/.test(getComputedStyle(el).position));
      capture.floating = { version, list };
    }
    return capture.floating.list;
  };
  const hideFloating = () => {
    if (count > 1) {
      const middle = (Math.max(port.top, 0) + Math.min(port.bottom, window.innerHeight)) / 2;
      // Catturando un solo elemento, tutto ciò che gli passerebbe sopra va nascosto sempre
      const picked = only ? window.__picantexElement : null;
      const hide = (el) => el.setAttribute('data-picantex-hidden', '');
      // Ciò che sta in alto resta solo nel primo scatto, ciò che sta in basso solo nell'ultimo
      const floats = (rect, first, last) => (rect.top < middle ? !first : !last);

      for (const el of floating()) {
        const style = getComputedStyle(el);
        if (style.position !== 'fixed' && style.position !== 'sticky') continue; // non lo è più
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        // L'elemento scelto resta visibile, insieme a ciò che lo contiene; quello che ha dentro
        // segue la regola di sempre, come in una pagina intera
        const inside = picked && picked !== el && picked.contains(el);
        if (picked && !inside && el.contains(picked)) continue;
        const first = index === 0 && !resumed && (!picked || inside);
        const last = index === count - 1 && (!picked || inside);

        if (style.position === 'fixed') {
          if (floats(rect, first, last)) hide(el);
        } else {
          // Sticky: va nascosto solo quando è "agganciato" al bordo
          const stuckTop = Math.abs(rect.top - port.top - parseFloat(style.top)) < 1;
          const stuckBottom = Math.abs(port.bottom - rect.bottom - parseFloat(style.bottom)) < 1;
          if ((stuckTop && !first) || (stuckBottom && !last)) hide(el);
        }
      }

      if (scroller) {
        // Quello che copre il riquadro senza farne parte (pulsanti sospesi, barre sovrapposte) non
        // scorre con lui e si ripeterebbe: va trattato come gli elementi fissi
        const first = index === 0 && !only;
        const last = index === count - 1 && !only;
        // Il riquadro e ciò che lo contiene, uscendo anche dagli shadow DOM
        const around = new Set();
        for (let node = scroller; node; node = node.parentElement || node.getRootNode().host) around.add(node);
        for (const el of document.body.querySelectorAll('*')) {
          if (around.has(el) || scroller.contains(el)) continue;
          const rect = el.getBoundingClientRect();
          const left = Math.max(rect.left, clip.x);
          const top = Math.max(rect.top, clip.y);
          const right = Math.min(rect.right, clip.x + clip.w);
          const bottom = Math.min(rect.bottom, clip.y + clip.h);
          if (right - left < 1 || bottom - top < 1) continue;

          const style = getComputedStyle(el);
          let covers = false;
          if (style.pointerEvents === 'none') {
            // Non risponde al mouse, quindi non si può sapere se è davanti: di solito è una sfumatura sovrapposta
            covers = style.position !== 'static';
          } else {
            // È davanti se, nel suo punto centrale, lo si incontra prima del riquadro
            for (const front of document.elementsFromPoint((left + right) / 2, (top + bottom) / 2)) {
              covers = front === el || el.contains(front);
              if (covers || around.has(front) || scroller.contains(front)) break;
            }
          }
          if (covers && floats(rect, first, last)) hide(el);
        }
      }
    }
  };
  // Le colonne laterali che scorrono (vedi pagePrepare): ciò che resta fermo sopra di loro, agganciato al bordo
  // o sovrapposto (un pulsante per chiuderle), si vede solo nel primo scatto, altrimenti si ripeterebbe
  const hideOverSides = () => {
    if (index === 0 || resumed) return;
    for (const { el: side, pinned = [] } of sides) {
      const box = side.getBoundingClientRect();
      for (const node of pinned) {
        const r = node.getBoundingClientRect();
        if (r.bottom > box.top && r.top - box.top < 40) node.setAttribute('data-picantex-hidden', '');
      }
      for (const node of side.querySelectorAll('*')) {
        const style = getComputedStyle(node);
        if (style.position !== 'sticky' && style.position !== 'fixed') continue;
        const rect = node.getBoundingClientRect();
        if (rect.width && rect.height && rect.top < box.top + 4 + (parseFloat(style.top) || 0)) node.setAttribute('data-picantex-hidden', '');
      }
      // Sopra la colonna senza farne parte: lo si trova guardando il punto in cima, al centro e a destra
      for (const fx of [0.5, 0.92]) {
        for (const front of document.elementsFromPoint(box.left + box.width * fx, box.top + 12)) {
          if (front === side || side.contains(front) || front.contains(side)) break;
          front.setAttribute('data-picantex-hidden', '');
          break;
        }
      }
    }
  };
  // «Senza pubblicità»: quelle comparse scorrendo, da ciò che si vede in giù (più su sono già nelle foto)
  const hideNewAds = () => window.__picantexAds?.again(Math.max(port.top, 0));
  hideNewAds();
  hideFloating();
  hideOverSides();
  window.__picantexCapture.rehide = () => { hideNewAds(); hideFloating(); hideOverSides(); };

  // Lascia alla pagina il tempo di ridisegnarsi (ciò che compare dopo lo prende il secondo controllo, subito
  // prima della foto: vedi pageRehide)
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 90));
  return scroller ? scroller.scrollTop : window.scrollY;
}

// Le barre fisse attaccate al fondo della finestra (un banner dei cookie, una barra di pulsanti) che nell'ultima
// foto si vedono e vanno oltre i lati del riquadro che scorre (clip): il rettangolo che le contiene tutte, o null.
// Il riquadro, da solo, ne darebbe solo la parte che gli sta sopra.
function pageBottomBar(clip) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  let bar = null;
  for (const el of document.body.querySelectorAll('*')) {
    if (getComputedStyle(el).position !== 'fixed') continue;
    if (el.closest('[data-picantex-hidden]') || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    // Ciò che se ne vede: l'elemento e quello che contiene. Il banner di Stripe è un contenitore fisso alto zero
    // sul fondo, con dentro la barra spostata in su
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const node of [el, ...el.querySelectorAll('*')]) {
      const r = node.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      left = Math.min(left, Math.max(r.left, 0));
      top = Math.min(top, Math.max(r.top, 0));
      right = Math.max(right, Math.min(r.right, width));
      bottom = Math.max(bottom, Math.min(r.bottom, height));
    }
    if (right - left < 1 || bottom - top < 1) continue;
    // In basso (anche staccata di poco dal bordo), non un pannello che copre mezza finestra
    if (top < height / 2 || bottom < height - 40) continue;
    // Dentro i lati del riquadro c'è già tutta
    if (left >= clip.x - 1 && right <= clip.x + clip.w + 1) continue;
    bar = bar
      ? { x: Math.min(bar.x, left), y: Math.min(bar.y, top), r: Math.max(bar.r, right), b: Math.max(bar.b, bottom) }
      : { x: left, y: top, r: right, b: bottom };
  }
  return bar && { x: Math.floor(bar.x), y: Math.floor(bar.y), w: Math.ceil(bar.r - Math.floor(bar.x)), h: Math.ceil(bar.b - Math.floor(bar.y)) };
}

// Ripete, subito prima della foto, il controllo di pageScrollTo: nasconde anche ciò che è comparso, fisso,
// dopo lo scorrimento. Poi lascia ridisegnare la pagina.
async function pageRehide() {
  const rehide = window.__picantexCapture?.rehide;
  if (!rehide) return false;
  rehide();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return true;
}

// Legge il testo che si vede nella finestra, parola per parola, con la posizione di ogni parola.
// È il testo vero della pagina, non una lettura dell'immagine. Di ogni parola si annota anche che
// cosa la separa dalla precedente (s): niente, uno spazio, una tabulazione o un a capo.
function pageText() {
  const MAX_WORDS = 20000;
  const SKIPPED = new Set([
    'script', 'style', 'noscript', 'template', 'title', 'desc', 'iframe', 'object', 'embed',
    'canvas', 'video', 'audio', 'datalist',
  ]);
  const SPACED = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote']); // staccati da una riga vuota
  const PICTURES = new Set(['img', 'picture', 'video', 'canvas', 'iframe', 'embed', 'object']);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const words = [];
  const range = document.createRange();
  const round = (value) => Math.round(value * 10) / 10;
  const inWindow = (r) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;

  // Forza di un separatore: riga vuota, a capo, tabulazione, spazio, niente
  const rank = (sep) => (sep.includes('\n\n') ? 4 : sep.includes('\n') ? 3 : sep.includes('\t') ? 2 : sep ? 1 : 0);
  // Separatore più forte incontrato: dopo l'ultima parola presa (pending) e dopo l'ultima parola
  // della pagina, presa o no (local). Il secondo serve alla prima parola della finestra, che viene
  // dopo tutto il testo rimasto sopra: di quello conta solo la parola subito prima.
  let pending = '';
  let local = '';
  let previous = null; // area dell'ultima parola presa
  const stronger = (sep, current) => (rank(sep) > rank(current) ? sep : current);
  // Blocchi lontani dalla finestra, lasciati indietro senza leggerli (vedi farAway), e i separatori incontrati dopo:
  // che cosa staccano si calcola solo se dopo c'è ancora una parola da prendere (vedi settle)
  const waiting = [];
  const bump = (sep) => {
    if (waiting.length) return waiting.push(['bump', sep]);
    pending = stronger(sep, pending);
    local = stronger(sep, local);
  };
  // Una o più parole lasciate indietro: da qui in poi ciò che segue è staccato almeno da uno spazio
  const skip = (sep = ' ') => {
    if (waiting.length) return waiting.push(['skip', sep]);
    pending = stronger(sep, pending);
    local = '';
  };
  // Spazi tra le parole: contano così come sono solo dove la pagina li conserva (codice, testo preformattato)
  const kept = (blank, current) => (rank(blank) >= rank(current) ? blank
    : current + blank.slice(blank.lastIndexOf('\n') + 1)); // rientro dopo un a capo già annotato
  const space = (blank, context) => {
    if (!context.keeps) return bump(' ');
    if (waiting.length) return waiting.push(['keep', blank]);
    pending = kept(blank, pending);
    local = kept(blank, local);
  };

  // Ciò che non si può saltare: i campi dei moduli e i componenti con shadow DOM, il cui testo non è fra i nodi del
  // blocco, con tutto ciò che li contiene
  const shadows = [...document.querySelectorAll('*')].filter((el) => el.shadowRoot);
  const unskippable = new Set();
  const protect = (scope) => {
    const inner = scope === document ? shadows : [...scope.querySelectorAll('*')].filter((el) => el.shadowRoot);
    for (const el of [...inner, ...scope.querySelectorAll('input, textarea, select, slot')]) {
      for (let node = el; node && !unskippable.has(node); node = node.parentElement || node.getRootNode().host) unskippable.add(node);
    }
    for (const el of inner) protect(el.shadowRoot);
  };
  protect(document);
  // Vero se nella finestra non c'è niente del testo del blocco. Il suo riquadro non basta, perché il testo può uscirne
  // (posizionato, trasformato, più grande del blocco): si chiede l'area occupata da tutto il testo che contiene
  const reaches = (r) => r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
  const farAway = (el) => {
    if (unskippable.has(el) || inWindow(el.getBoundingClientRect())) return false;
    range.selectNodeContents(el);
    const r = range.getBoundingClientRect();
    return !(r.width || r.height) || !reaches(r);
  };

  // I separatori di un blocco lontano, gli stessi che si annoterebbero visitandolo: ops, quelli che possono contare;
  // word, se contiene del testo; after, quelli dopo l'ultima parola. Durante una cattura della pagina intera valgono
  // anche per gli scatti dopo, finché la pagina non cambia (vedi pagePrepare).
  const capture = window.__picantexCapture;
  const version = capture?.pageVersion?.();
  if (version !== undefined && capture.separators?.version !== version) capture.separators = { version, known: new WeakMap() };
  const once = new WeakMap();
  // Dentro uno shadow DOM le modifiche non si osservano: lì il conto vale solo per questa lettura
  const memory = (el) => (version !== undefined && el.getRootNode() === document ? capture.separators.known : once);
  const digest = (el) => {
    const known = memory(el);
    const done = known.get(el);
    if (done) return done;
    const result = { ops: [], word: false, after: [] };
    known.set(el, result);
    let most = 0; // il più forte già in ops: uno uguale o più debole, dopo, non cambia niente
    let mostAfter = 0;
    const add = (op) => {
      const [kind, sep] = op;
      const strength = rank(sep);
      if (kind === 'keep' || strength > most) result.ops.push(op);
      most = Math.max(most, strength);
      if (kind === 'skip') {
        result.word = true;
        result.after = [];
        mostAfter = 0;
      } else {
        if (kind === 'keep' || strength > mostAfter) result.after.push(op);
        mostAfter = Math.max(mostAfter, strength);
      }
    };
    const tag = el.localName;
    if (SKIPPED.has(tag)) return result;
    const style = getComputedStyle(el);
    const { display } = style;
    if (display === 'none') return result;
    if (tag === 'br') {
      add(['bump', '\n']);
      return result;
    }
    const keeps = style.whiteSpaceCollapse !== 'collapse';
    const blankOp = (blank) => (keeps ? ['keep', blank] : ['bump', ' ']);
    const edge = edgeOf(tag, display);
    add(['bump', edge]);
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.nodeValue;
        if (!/\S/.test(text)) {
          add(blankOp(text));
          continue;
        }
        add(['skip', keeps && text.includes('\n') ? '\n' : ' ']);
        const tail = text.slice(text.search(/\s*$/));
        if (tail) add(blankOp(tail));
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const inner = digest(child);
        if (!inner.word) {
          inner.ops.forEach(add);
          continue;
        }
        // Con del testo dentro: contano tutti i suoi separatori, ma dopo l'ultima parola solo i suoi ultimi
        inner.ops.forEach(add);
        result.word = true;
        result.after = [...inner.after];
        mostAfter = Math.max(0, ...inner.after.map(([, sep]) => rank(sep)));
      }
    }
    add(['bump', edge]);
    return result;
  };
  // Mette in conto ciò che era rimasto in attesa, come se lo si fosse visitato subito
  const settle = () => {
    if (!waiting.length) return;
    const list = waiting.splice(0);
    let from = 0;
    // Prima della prima parola presa conta solo ciò che viene dopo l'ultima parola lasciata indietro
    if (!words.length) {
      for (from = list.length - 1; from > 0; from--) {
        if (Array.isArray(list[from]) ? list[from][0] === 'skip' : digest(list[from]).word) break;
      }
    }
    const apply = (current, [kind, sep]) => (kind === 'keep' ? kept(sep, current) : stronger(sep, current));
    for (const item of list.slice(from)) {
      const { ops, word, after } = Array.isArray(item)
        ? { ops: [item], word: item[0] === 'skip', after: item[0] === 'skip' ? [] : [item] } : digest(item);
      pending = ops.reduce(apply, pending);
      local = after.reduce(apply, word ? '' : local);
    }
  };

  // Vero se un elemento copre ciò che gli sta dietro: un'immagine, uno sfondo, un colore non trasparente
  const solidity = new Map();
  const isSolid = (el) => {
    if (!solidity.has(el)) {
      const style = getComputedStyle(el);
      const color = style.backgroundColor;
      const alpha = color.includes('/') ? parseFloat(color.split('/')[1])
        : color.startsWith('rgba(') ? parseFloat(color.split(',')[3]) : color === 'transparent' ? 0 : 1;
      solidity.set(el, PICTURES.has(el.localName) || style.backgroundImage !== 'none' || alpha >= 0.5);
    }
    return solidity.get(el);
  };
  // Vero se nel punto centrale dell'area si vede l'elemento el, e non qualcosa che lo copre o lo taglia
  const inFront = (r, el) => {
    const x = Math.min(Math.max((r.left + r.right) / 2, 0), vw - 1);
    const y = Math.min(Math.max((r.top + r.bottom) / 2, 0), vh - 1);
    const root = el.getRootNode();
    const scope = root.elementFromPoint ? root : document;
    if (scope.elementFromPoint(x, y) === el) return true;
    // Sopra può esserci qualcosa di trasparente (un collegamento esteso, un velo): conta solo ciò che copre
    for (const front of scope.elementsFromPoint(x, y)) {
      if (front === el) return true;
      if (isSolid(front)) return false;
    }
    return false;
  };

  const take = (text, r, context) => {
    settle();
    let sep = words.length ? pending : local;
    if (previous) {
      const overlap = Math.min(r.bottom, previous.bottom) - Math.max(r.top, previous.top);
      const sameLine = overlap > Math.min(r.height, previous.height) / 2;
      const gap = r.left - previous.right;
      // Blocchi diversi ma affiancati sulla stessa riga (celle, colonne): tra loro una tabulazione, non un a capo
      if (sep === '\n' && sameLine && gap > 0) sep = '\t';
      // Attaccate nel codice della pagina ma staccate a vista: uno spazio
      else if (sep === '' && sameLine && gap > r.height * 0.2) sep = ' ';
    }
    const shown = context.upper ? text.toUpperCase() : context.lower ? text.toLowerCase() : text;
    words.push({ t: shown, x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height), s: sep, ...(context.head && { head: 1 }) });
    previous = r;
    pending = '';
    local = '';
  };

  // Vero se si vede il testo scritto dentro l'elemento (lo si chiede una volta sola per elemento)
  const visible = (context) => {
    context.shown ??= context.box.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    return context.shown;
  };

  const readText = (node, context) => {
    const text = node.nodeValue;
    if (!/\S/.test(text)) return space(text, context);
    range.selectNodeContents(node);
    // Fuori dalla finestra non c'è da misurare parola per parola: basta sapere che lì c'era del testo
    if (!inWindow(range.getBoundingClientRect()) || !visible(context) || words.length >= MAX_WORDS) {
      skip(context.keeps && text.includes('\n') ? '\n' : ' ');
      // Dopo l'ultima parola del nodo possono esserci altri spazi
      const tail = text.slice(text.search(/\s*$/));
      return tail ? space(tail, context) : undefined;
    }
    const finder = /\S+/g;
    let last = 0;
    for (let match = finder.exec(text); match; match = finder.exec(text)) {
      if (match.index > last) space(text.slice(last, match.index), context);
      last = finder.lastIndex;
      range.setStart(node, match.index);
      range.setEnd(node, last);
      const r = range.getBoundingClientRect();
      if (inWindow(r) && (context.loose || inFront(r, context.box))) take(match[0], r, context);
      else skip();
    }
    if (last < text.length) space(text.slice(last), context);
  };

  // Campi di un modulo: il testo che mostrano non è nel contenuto della pagina, è il loro valore
  const readControl = (el, context) => {
    const hidden = ['password', 'hidden', 'checkbox', 'radio', 'file', 'range', 'color', 'image'];
    let value = '';
    if (el.localName === 'select') value = el.multiple ? '' : el.selectedOptions[0]?.label || '';
    else if (el.localName === 'textarea' || !hidden.includes(el.type)) value = el.value;
    value = value.trim();
    bump(' ');
    const r = el.getBoundingClientRect();
    if (value && inWindow(r) && visible(context) && (context.loose || inFront(r, el))) take(value, r, context);
    else if (value) skip();
    bump(' ');
  };

  // Che cosa stacca il contenuto di un elemento da ciò che lo circonda
  const edgeOf = (tag, display) => {
    const flowing = display === 'inline' || display === 'contents';
    return SPACED.has(tag) ? '\n\n' : display === 'table-cell' ? '\t'
      : flowing ? '' : display.startsWith('inline') ? ' ' : '\n';
  };

  // box: l'elemento che fa da contenitore visibile al testo. Chi non ha un'area propria
  // (display: contents, gli <slot>) passa ai figli quello del proprio contenitore.
  // head: dentro un titolo; chi impagina sui fogli non lo lascia solo in fondo (vedi lonelyHeading in pdf.js)
  const visit = (el, box, head = false) => {
    const tag = el.localName;
    if (SKIPPED.has(tag)) return;
    if (farAway(el)) return waiting.push(el);
    const style = getComputedStyle(el);
    const { display } = style;
    if (display === 'none') return;
    if (tag === 'br') return bump('\n');
    const context = {
      box: display === 'contents' ? box : el,
      keeps: style.whiteSpaceCollapse !== 'collapse',
      upper: style.textTransform === 'uppercase',
      lower: style.textTransform === 'lowercase',
      // Un elemento che non risponde al mouse non si può sapere se è coperto: lo si dà per visibile
      loose: style.pointerEvents === 'none',
      head: head || /^h[1-6]$/.test(tag) || el.getAttribute('role') === 'heading',
    };
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return readControl(el, context);

    const edge = edgeOf(tag, display);
    bump(edge);
    // Dentro un componente con shadow DOM si vede il suo contenuto interno; nei suoi <slot>, ciò che la pagina vi ha messo
    const assigned = tag === 'slot' ? el.assignedNodes({ flatten: true }) : [];
    for (const child of el.shadowRoot ? el.shadowRoot.childNodes : assigned.length ? assigned : el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) readText(child, context);
      else if (child.nodeType === Node.ELEMENT_NODE) visit(child, context.box, context.head);
    }
    bump(edge);
  };

  if (document.body) visit(document.body, document.body);

  // I link che si vedono nella finestra (Radu, 20/12/2026): pagine web e indirizzi email, con le aree che occupano (un
  // link che va a capo ne ha più d'una) e il testo che mostrano. Nel PDF tornano cliccabili e, se si vuole, elencati
  // per intero in fondo (vedi linkPages in editor.js). Un link coperto da altro (una barra fissa) non si prende.
  const links = [];
  const MAX_LINKS = 5000;
  const readLinks = (scope) => {
    for (const a of scope.querySelectorAll('a[href]')) {
      if (links.length >= MAX_LINKS) return;
      // Prima di tutto se si vede: leggere il testo di migliaia di link lontani costa molto
      if (!inWindow(a.getBoundingClientRect())) continue;
      const areas = [...a.getClientRects()].filter(inWindow);
      if (!areas.length) continue;
      let url;
      try {
        url = new URL(a.href, location.href);
      } catch {
        continue;
      }
      if (!/^(https?|mailto):$/.test(url.protocol)) continue;
      if (!a.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      const text = (a.innerText || a.getAttribute('aria-label') || a.title || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      for (const r of areas) {
        const front = document.elementFromPoint(Math.min(Math.max(r.left + r.width / 2, 0), vw - 1), Math.min(Math.max(r.top + r.height / 2, 0), vh - 1));
        if (front && !a.contains(front) && !front.contains(a)) continue;
        links.push({ href: url.href, t: text, x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) });
      }
    }
  };
  readLinks(document);
  for (const el of shadows) readLinks(el.shadowRoot);
  return { scale: window.devicePixelRatio, vw: window.innerWidth, words, links };
}

// Contatore in un angolo della pagina: non intercetta il mouse e sparisce prima della cattura
async function pageCountdown(seconds) {
  const badge = document.createElement('div');
  badge.id = 'picantex-countdown';
  badge.style.all = 'initial';
  Object.assign(badge.style, {
    display: 'block', position: 'fixed', top: '12px', right: '12px', zIndex: '2147483647',
    minWidth: '46px', padding: '6px 0', borderRadius: '23px', textAlign: 'center',
    background: 'rgba(38, 40, 44, 0.9)', color: '#fff', font: '700 22px/1.4 system-ui, sans-serif',
    pointerEvents: 'none',
  });
  document.documentElement.appendChild(badge);
  // Esc, o il pulsante del popup (vedi captureDelayed), ferma il conto e non cattura nulla
  let stopped = false;
  const onKey = (e) => {
    if (!e.isTrusted || e.key !== 'Escape') return; // come in pagePrepare
    e.preventDefault();
    e.stopPropagation();
    chrome.runtime.sendMessage({ type: 'stop-capture' });
    stop();
  };
  const stop = () => {
    stopped = true;
    badge.remove();
    window.removeEventListener('keydown', onKey, true);
    delete window.__picantexCountdown;
  };
  window.__picantexCountdown = { stop };
  window.addEventListener('keydown', onKey, true);
  for (let left = seconds; left > 0 && !stopped; left--) {
    badge.textContent = String(left);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (stopped) return;
  stop();
  // Aspetta che la pagina sia ridisegnata senza il contatore
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

// Porta in vista l'elemento scelto, se si può vedere tutto in una volta, e ne restituisce l'area.
// Con fits = false non basta uno scatto: è più grande della finestra o del riquadro che lo contiene,
// oppure, se i riquadri interni vanno fatti scorrere (panels), è lui stesso un riquadro con del
// contenuto nascosto.
async function pageRevealElement(panels) {
  const el = window.__picantexElement;
  if (!el || !el.isConnected) return null;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const parentOf = (node) => node.parentElement || node.getRootNode().host || null;
  const hides = (node) => node !== document.scrollingElement && node.scrollHeight - node.clientHeight > 8
    && /auto|scroll|overlay/.test(getComputedStyle(node).overflowY);
  const scrolls = (node) => panels && hides(node);
  if (scrolls(el)) return { fits: false };
  let rect = el.getBoundingClientRect();
  if (rect.width > vw || rect.height > vh) return { fits: false };

  // Vero se l'elemento si vede tutto: dentro la finestra e dentro i riquadri che scorrono attorno a lui
  const shown = () => {
    rect = el.getBoundingClientRect();
    let [left, top, right, bottom] = [0, 0, vw, vh];
    for (let a = parentOf(el); a; a = parentOf(a)) {
      if (!scrolls(a)) continue;
      const box = a.getBoundingClientRect();
      left = Math.max(left, box.left + a.clientLeft);
      top = Math.max(top, box.top + a.clientTop);
      right = Math.min(right, box.left + a.clientLeft + a.clientWidth);
      bottom = Math.min(bottom, box.top + a.clientTop + a.clientHeight);
    }
    return rect.left >= left - 0.5 && rect.top >= top - 0.5 && rect.right <= right + 0.5 && rect.bottom <= bottom + 0.5;
  };

  if (!shown()) {
    const trail = [];
    for (let a = parentOf(el); a; a = parentOf(a)) trail.push([a, a.scrollLeft, a.scrollTop]);
    window.__picantexCapture = { x: window.scrollX, y: window.scrollY, trail };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (!shown()) return { fits: false };
  }
  return {
    fits: true,
    dpr: window.devicePixelRatio,
    vw: window.innerWidth,
    rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
    // È un riquadro con altro contenuto, che resta fuori perché l'utente non ha chiesto di farli scorrere
    missed: hides(el),
  };
}

// Avanzamento davanti al titolo della scheda ("⏺ 37% · Titolo"); pageRestore rimette il titolo originale.
// Se nel frattempo la pagina ha cambiato titolo da sé, si tiene il suo.
function pageTitleProgress(prefix) {
  const shown = document.title;
  const ours = window.__picantexTitle;
  const original = ours && shown === ours.shown ? ours.original : shown;
  document.title = `${prefix} · ${original}`;
  window.__picantexTitle = { original, shown: document.title };
}

// Rimette la pagina com'era prima della cattura
function pageRestore() {
  const title = window.__picantexTitle;
  if (title && document.title === title.shown) document.title = title.original;
  delete window.__picantexTitle;
  document.getElementById('picantex-area')?.remove(); // l'àncora di un'area scelta (vedi selectArea)
  if (window.__picantexStop) window.removeEventListener('keydown', window.__picantexStop, true);
  delete window.__picantexStop;
  for (const el of document.querySelectorAll('[data-picantex-hidden]')) el.removeAttribute('data-picantex-hidden');
  const saved = window.__picantexCapture;
  if (saved) {
    saved.watcher?.disconnect();
    window.removeEventListener('resize', saved.onResize);
    // Dall'ultima alla prima: una proprietà cambiata due volte (la colonna fissa srotolata, vedi pagePrepare) torna
    // al valore che aveva prima della cattura, non a quello intermedio
    for (const [name, value, priority, el = saved.scroller] of [...(saved.overrides || [])].reverse()) {
      if (value) el.style.setProperty(name, value, priority);
      else el.style.removeProperty(name);
      // Un attributo style rimasto vuoto lo ha lasciato Picantex: via anche lui, la pagina torna com'era
      if (el.getAttribute('style') === '') el.removeAttribute('style');
    }
    for (const [el, left, top] of saved.trail || []) el.scrollTo({ left, top, behavior: 'instant' });
    window.scrollTo({ left: saved.x, top: saved.y, behavior: 'instant' });
  }
  delete window.__picantexCapture;
  delete window.__picantexElement;
  window.__picantexAds?.restore(); // «Senza pubblicità»: tornano al loro posto, e la pagina dov'era (vedi pageHideAds)
}

// «Senza pubblicità» (Radu, 13/12/2026): per il tempo della cattura le pubblicità spariscono (display:none, così il
// testo dell'articolo si richiude) e alla fine tornano. Non è un blocco: la pagina le ha caricate come sempre, e il
// sito non se ne accorge. Restituisce quante pubblicità ha nascosto.
// rules: AD_RULES. area: l'utente ha disegnato un'area sulla pagina, che non deve spostarsi: le pubblicità diventano
// uno spazio vuoto (visibility:hidden) invece di sparire. inView: solo quelle che si vedono nella finestra.
// Conta, e nasconde, solo ciò che si vedrebbe: uno spazio pubblicitario rimasto vuoto o un pixel di tracciamento no.
// Non tocca mai: un blocco con del testo vero (più di qualche riga), un blocco alto più di metà pagina, la pagina, il
// corpo dell'articolo e ciò che lo contiene, l'elemento scelto con «Elemento» (anche se è una pubblicità). Con un
// elemento scelto guarda solo dentro di lui: il resto non finisce nella foto, e il timbro direbbe il falso.
// Dopo, window.__picantexAds.again(top) cerca quelle comparse scorrendo, solo da top in giù (ciò che sta più su è già
// nelle foto: nasconderlo sposterebbe la pagina sotto i piedi della cattura); restore() rimette tutto com'era.
async function pageHideAds(rules, area, inView = false) {
  // Lascia alla pagina il tempo di ridisegnarsi senza: la foto segue subito
  const painted = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (window.__picantexAds) {
    window.__picantexAds.again();
    await painted();
    return window.__picantexAds.count;
  }
  let picked = window.__picantexElement?.isConnected ? window.__picantexElement : null;
  // La parte di pagina che finisce nella foto, in pixel della finestra (null: tutta la pagina)
  let region = inView ? () => ({ top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth }) : null;
  // Un'area più grande della finestra passa da «Elemento» con un'àncora invisibile (vedi selectArea): è un'area
  if (picked?.id === 'picantex-area') {
    const anchor = picked;
    region = () => anchor.getBoundingClientRect();
    picked = null;
    area = true;
  }
  const MIN_SIDE = 10; // pixel: sotto questa misura non è una pubblicità che si vede (un pixel di tracciamento)
  const property = area ? 'visibility' : 'display';
  const value = area ? 'hidden' : 'none';
  const hidden = []; // [elemento, valore di prima, priorità di prima]
  const marked = new Set();
  const labels = new Set(rules.labels);
  const hosts = new RegExp(`(^|\\.)(${rules.hosts.map((host) => host.replace(/\./g, '\\.')).join('|')})$`, 'i');
  const names = new Set(rules.names);
  const exact = new Set(rules.exact);
  const SILENT = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META']);

  // Il testo che si legge in un elemento, senza quello degli script (gli spazi pubblicitari ne sono pieni)
  const textOf = (el) => {
    let text = '';
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (SILENT.has(node.parentElement?.tagName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    while (walker.nextNode() && text.length < 400) text += ` ${walker.currentNode.nodeValue}`;
    return text.replace(/\s+/g, ' ').trim();
  };
  const isLabel = (el) => labels.has(textOf(el).toLowerCase().replace(/[\s:.·•|-]+$/, ''));
  const hasText = (el) => textOf(el).length > 200;
  const pageHeight = () => Math.max(document.documentElement.scrollHeight, window.innerHeight);
  // Ciò che non si nasconde mai, qualunque regola lo indichi
  const untouchable = (el) => el === document.body || el === document.documentElement
    || /^(MAIN|ARTICLE|HEADER|FOOTER|NAV)$/.test(el.tagName) || el.querySelector('main, article, h1')
    || (picked && el.contains(picked)) || /^picantex/.test(el.id)
    || el.getBoundingClientRect().height > pageHeight() / 2;
  const within = (el) => {
    for (let node = el.parentElement; node; node = node.parentElement) if (marked.has(node)) return true;
    return false;
  };
  // Un nome di classe o un id da spazio pubblicitario (vedi AD_RULES)
  const namedAd = (el) => [el.id, ...el.classList].some((name) => {
    const word = name.toLowerCase();
    if (exact.has(word) || names.has(word)) return true;
    const cut = word.search(/[-_]/);
    for (let at = cut; at > 0; at = word.indexOf('-', at + 1)) if (names.has(word.slice(0, at))) return true;
    return false;
  });
  // Un contenitore che, tolto lo spazio pubblicitario, resta vuoto (lo spazio riservato, l'etichetta): sparisce anche lui
  const emptyWithout = (parent, child) => {
    for (const node of parent.childNodes) {
      if (node === child) continue;
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.nodeValue.trim() && !labels.has(node.nodeValue.trim().toLowerCase())) return false;
      } else if (node.nodeType === Node.ELEMENT_NODE && !SILENT.has(node.tagName) && !marked.has(node)) {
        const box = node.getBoundingClientRect();
        if ((box.width && box.height) || textOf(node)) {
          if (!isLabel(node)) return false;
        }
      }
    }
    return true;
  };
  const hide = (el) => {
    if (marked.has(el)) return;
    marked.add(el);
    hidden.push([el, el.style.getPropertyValue(property), el.style.getPropertyPriority(property)]);
    el.style.setProperty(property, value, 'important');
  };

  let count = 0;
  // top: solo ciò che comincia da lì in giù, in pixel della finestra (null: tutta la pagina)
  const scan = (top = null) => {
    const found = []; // [elemento, riquadro di contenuti sponsorizzati, trovato dal nome]
    for (const el of document.querySelectorAll(rules.selectors.join(','))) found.push([el, false]);
    for (const el of document.querySelectorAll(rules.feeds.join(','))) found.push([el, true]);
    for (const el of document.querySelectorAll('iframe[src]')) {
      try {
        if (hosts.test(new URL(el.src, location.href).hostname)) found.push([el, false]);
      } catch { /* indirizzo non valido: non è una pubblicità riconoscibile */ }
    }
    for (const el of document.querySelectorAll('[id], [class]')) if (namedAd(el)) found.push([el, false, true]);
    for (const [el, feed, named] of found) {
      if (SILENT.has(el.tagName) || (picked && !picked.contains(el))) continue;
      if (marked.has(el) || within(el) || untouchable(el)) continue;
      // Vuoto o minuscolo: niente da togliere (e lo spazio riservato attorno resta, come lo mostrerebbe la pagina)
      const size = el.getBoundingClientRect();
      if (size.width < MIN_SIDE || size.height < MIN_SIDE) continue;
      // Un riquadro di Taboola o Outbrain è fatto di titoli; per gli altri, del testo vero vuol dire che non è pubblicità
      if (!feed && hasText(el)) continue;
      // Un nome da pubblicità da solo non basta se dentro c'è un titolo o un paragrafo lungo
      if (named && el.querySelector('h2, h3, p') && textOf(el).length > 80) continue;
      // Già nascosta dalla pagina: non c'è niente da togliere
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      let unit = el;
      for (let up = 0; up < 4; up++) {
        const parent = unit.parentElement;
        if (!parent || untouchable(parent) || hasText(parent) || !emptyWithout(parent, unit)) break;
        unit = parent;
      }
      const box = unit.getBoundingClientRect();
      if (top !== null && box.top < top - 1) continue;
      const seen = region?.();
      if (seen && !(box.bottom > seen.top && box.top < seen.bottom && box.right > seen.left && box.left < seen.right)) continue;
      // L'etichetta «Pubblicità» subito sopra o sotto se ne va con lei (non conta come una pubblicità in più)
      for (const near of [unit.previousElementSibling, unit.nextElementSibling]) {
        if (near && !marked.has(near) && !untouchable(near) && isLabel(near)) hide(near);
      }
      hide(unit);
      count += 1;
    }
  };

  // Nascondere ciò che sta sopra la finestra sposterebbe la pagina: si tiene fermo ciò che l'utente stava guardando
  const start = { x: window.scrollX, y: window.scrollY };
  let anchor = null;
  if (!area) {
    for (const fy of [0.15, 0.35, 0.6]) {
      const el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight * fy);
      if (el && el !== document.body && el !== document.documentElement && !/fixed|sticky/.test(getComputedStyle(el).position)) {
        anchor = { el, top: el.getBoundingClientRect().top };
        break;
      }
    }
  }
  scan();
  if (anchor?.el.isConnected && !within(anchor.el) && !marked.has(anchor.el)) {
    const moved = anchor.el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(moved) >= 1) window.scrollBy({ top: moved, behavior: 'instant' });
  }

  window.__picantexAds = {
    get count() { return count; },
    again: (top = null) => scan(top),
    restore() {
      for (const [el, before, priority] of hidden.reverse()) {
        if (before) el.style.setProperty(property, before, priority);
        else el.style.removeProperty(property);
        if (el.getAttribute('style') === '') el.removeAttribute('style'); // l'attributo vuoto lo aveva lasciato Picantex
      }
      if (!area) window.scrollTo({ left: start.x, top: start.y, behavior: 'instant' });
      delete window.__picantexAds;
    },
  };
  await painted();
  return count;
}
