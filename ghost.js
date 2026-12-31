// Fantasma (Radu, 30/12/2026): si arriva dal pulsante nella barra dell'editor e dall'Aiuto. Due scelte: lavorare in incognito, o
// cancellare tutto da Picantex. Sotto, che cosa resta e dove. Cancellare è in vanish.js; qui si fermano prima le catture e si chiudono le
// altre schede, perché quelle hanno ancora tutto in memoria e potrebbero riscriverlo.
import { setupHints } from './hint.js';
import { loadLanguage, localizePage, t } from './i18n.js';
import { countAll } from './store.js';
import { vanish } from './vanish.js';

const $ = (selector) => document.querySelector(selector);
const INCOGNITO = chrome.extension.inIncognitoContext;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await loadLanguage();
localizePage();
const [before, after] = t('ghostWhy', '|').split('|'); // $1 è il posto del «?»
$('#why').prepend(before);
$('#why').append(after);
setupHints();
const allowed = await chrome.extension.isAllowedIncognitoAccess();
$('#work').hidden = INCOGNITO;
$('#inside').hidden = !INCOGNITO;
$('#allow').hidden = allowed;
$('#work-open').hidden = !allowed;
for (const id of ['#wipe-warning', '#ask-warning']) $(id).textContent = t(INCOGNITO ? 'ghostWarnInside' : 'ghostWarn');
$('#wipe-what').textContent = t(INCOGNITO ? 'ghostWipeInside' : 'ghostWipeWhat');
$('#wipe-keeps').hidden = INCOGNITO;
// --- Lavorare in incognito ---

// Picantex non può accendere il permesso da sé: apre la pagina giusta. Accendendolo, Chrome riavvia Picantex e chiude le sue schede
$('#allow-open').addEventListener('click', () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }));
$('#work-open').addEventListener('click', async () => {
  $('#work-refused').hidden = true;
  await chrome.windows.create({ incognito: true }).catch(() => { $('#work-refused').hidden = false; }); // vietato da chi gestisce il computer
});

// --- Che cosa resta, e dove ---

$('#open-history').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://settings/clearBrowserData' }));
$('#open-account').addEventListener('click', () => chrome.tabs.create({ url: 'https://myactivity.google.com/' }));
$('#open-folder').addEventListener('click', () => chrome.downloads.showDefaultFolder());

// --- Cancellare tutto ---

const ask = $('#ask');
$('#wipe-ask').addEventListener('click', async () => {
  const { captures, pages, trash } = await countAll();
  const held = { ...await chrome.storage.local.get(null), ...await chrome.storage.session.get(null) };
  const notes = Object.keys(held).filter((key) => key.startsWith('note:') && (!INCOGNITO || held[key].incognito)).length;
  $('#ask-now').textContent = t('ghostNow', captures, pages, trash, notes);
  ask.showModal();
});
$('#ask-no').addEventListener('click', () => ask.close());
$('#ask-yes').addEventListener('click', () => { ask.close(); wipe(); });

const outcome = $('#outcome');
function say(kind, ...lines) {
  outcome.className = kind;
  outcome.hidden = false;
  outcome.replaceChildren(...lines.map((line) => Object.assign(document.createElement('p'), { textContent: line })));
  outcome.scrollIntoView({ block: 'nearest' });
}

// Le schede di Picantex con del lavoro dentro. Questa resta, e anche l'Aiuto
const STAY = ['/ghost.html', '/help.html'];
const tabsWithWork = async () => (await chrome.runtime.getContexts({ contextTypes: ['TAB'] }))
  .filter((one) => !STAY.includes(new URL(one.documentUrl).pathname)).map((one) => one.tabId);

async function closeTabs() {
  new BroadcastChannel('vanish').postMessage(true); // da qui non salvano più e non chiedono conferma (vedi vanish-page.js)
  await sleep(300);
  for (let tries = 0; tries < 20; tries++) {
    const open = await tabsWithWork();
    if (!open.length) return true;
    if (tries % 5 === 0) await Promise.allSettled(open.map((id) => chrome.tabs.remove(id)));
    await sleep(250);
  }
  return false;
}

// Il servizio ferma le catture e non ne comincia altre finché il collegamento resta aperto (vedi background.js)
function quiet() {
  const port = chrome.runtime.connect({ name: 'vanish' });
  const still = new Promise((resolve) => {
    port.onMessage.addListener((message) => resolve(message.still));
    port.onDisconnect.addListener(() => resolve(false));
  });
  return { still, end: () => port.disconnect() };
}

const stay = (e) => e.preventDefault(); // chiudendo questa scheda a metà, Chrome chiede conferma
async function wipe() {
  $('#choose').hidden = true;
  $('#limits').hidden = true;
  window.addEventListener('beforeunload', stay);
  say('', t('ghostStepStop'));
  const service = quiet();
  let ended = false;
  try {
    if (!(await service.still)) return say('failed', t('ghostNothing'), t('ghostFailCapture'));
    say('', t('ghostStepClose'));
    if (!(await closeTabs())) return say('failed', t('ghostNothing'), t('ghostFailTab'));
    say('', t('ghostStepErase'));
    const { overwritten } = await vanish();
    ended = true;
    if (!overwritten) return say('failed', t('ghostFull'), t('ghostFullWhy'));
    if (INCOGNITO) return say('done', t('ghostDoneInside'), t('ghostDoneInsideRest'));
    return say('done', t('ghostDone'), t('ghostDoneRest'), ...(allowed ? [t('ghostDoneIncognito')] : []), t('ghostDoneQuit'));
  } catch (error) {
    console.error(error);
    return say('failed', t('ghostFail'), t('ghostFailWhy', error.message));
  } finally {
    window.removeEventListener('beforeunload', stay);
    service.end();
    $('#limits').hidden = false;
    $('#choose').hidden = ended; // se non è andata, si può riprovare
  }
}
