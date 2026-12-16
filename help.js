// Aiuto: carica il testo nella lingua scelta in Picantex (help/<lingua>.html), ne costruisce l'indice e
// mette nella sezione Privacy il pulsante che svuota subito l'archivio delle catture e il riquadro dei permessi.
import { LANGUAGES, loadLanguage, localizePage, t } from './i18n.js';
import { clearCaptures } from './store.js';

const $ = (selector) => document.querySelector(selector);

await loadLanguage();
localizePage();
$('#version').textContent = `Picantex ${chrome.runtime.getManifest().version}`;

// La lingua scelta dall'utente, altrimenti quella del browser; l'inglese se non è tra le nostre
const language = document.documentElement.lang.slice(0, 2);
const file = LANGUAGES.includes(language) ? language : 'en';
$('#help').innerHTML = await (await fetch(chrome.runtime.getURL(`help/${file}.html`))).text();

// Indice: una voce per sezione
const links = [...document.querySelectorAll('#help section')].map((section) => {
  const link = document.createElement('a');
  link.href = `#${section.id}`;
  link.textContent = section.querySelector('h2').textContent;
  const item = document.createElement('li');
  item.append(link);
  $('#toc').append(item);
  return link;
});

// Mentre si legge, l'indice segna la sezione in vista
const observer = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (entry.isIntersecting) for (const link of links) link.classList.toggle('current', link.hash === `#${entry.target.id}`);
  }
}, { rootMargin: '-80px 0px -70% 0px' });
for (const section of document.querySelectorAll('#help section')) observer.observe(section);

// Arrivando da un «Scopri di più», si va alla sezione indicata (il testo è arrivato dopo il caricamento).
// Per id e non come selettore: un indirizzo scritto a mano come #1x non deve fermare la pagina.
const target = location.hash ? document.getElementById(location.hash.slice(1)) : null;
target?.scrollIntoView({ behavior: 'instant' });

// --- Ricerca nell'aiuto (1.12, idea di Radu, 11/12) ---
// Un campo in cima all'indice. Mentre si scrive: le parole trovate si evidenziano nel testo, nell'indice si spengono le
// sezioni senza risultati e le altre dicono quanti ne hanno, sopra il campo il numero dei risultati. Invio / Maiusc+Invio
// (o ↓ / ↑) vanno al successivo o al precedente, Esc cancella. Più comoda di Ctrl+F su due cose: ignora maiuscole e
// accenti («perche» trova «perché») e le virgolette, e trova i tasti scritti di seguito («ctrl+s»). Niente rete: il
// testo è quello della pagina; le parole si evidenziano senza toccarlo (CSS Custom Highlight API).

const searchInput = $('#search-input');
const searchCount = $('#search-count');
searchInput.placeholder = t('helpSearch');
searchInput.title = t('helpSearchKeys');
// Una lettera nella forma in cui si confronta: minuscola, senza accenti; le virgolette non contano, gli spazi valgono uno
const QUOTES = /[«»„“”"'‘’‹›]/;
const fold = (char) => (QUOTES.test(char) ? '' : /\s/.test(char) ? ' ' : char.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase());
const foldText = (text) => [...text].map(fold).join('').replace(/ +/g, ' ').trim();

let found = [];   // [{ range, section }]
let current = -1;

// Il testo dell'aiuto in forma da confrontare, con per ogni lettera il punto della pagina da cui viene
function textMap() {
  const letters = [];
  const where = [];
  const walker = document.createTreeWalker($('#help'), NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.data;
    for (let i = 0; i < text.length; i++) {
      for (const letter of fold(text[i])) {
        // Più spazi di seguito, anche fra un pezzo di testo e il successivo, ne valgono uno
        if (letter === ' ' && (letters.length === 0 || letters.at(-1) === ' ')) continue;
        letters.push(letter);
        where.push([node, i]);
      }
    }
  }
  return { text: letters.join(''), where };
}

function search() {
  const query = foldText(searchInput.value);
  found = [];
  current = -1;
  if (query.length >= 2) {
    const { text, where } = textMap();
    for (let at = text.indexOf(query); at !== -1; at = text.indexOf(query, at + query.length)) {
      const [startNode, startOffset] = where[at];
      const [endNode, endOffset] = where[at + query.length - 1];
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset + 1);
      found.push({ range, section: startNode.parentElement.closest('section') });
    }
  }
  // Nell'indice: quanti risultati per sezione; le sezioni senza risultati si spengono
  for (const link of links) {
    const hits = found.filter((hit) => hit.section?.id === link.hash.slice(1)).length;
    link.classList.toggle('dim', query.length >= 2 && !hits);
    link.querySelector('.hits')?.remove();
    if (hits) {
      const badge = document.createElement('span');
      badge.className = 'hits';
      badge.textContent = String(hits);
      link.append(badge);
    }
  }
  CSS.highlights.set('help-found', new Highlight(...found.map((hit) => hit.range)));
  CSS.highlights.delete('help-current');
  // Il primo risultato diventa quello corrente; sopra il campo, intanto, quanti sono in tutto
  if (found.length) go(0, false);
  searchCount.textContent = query.length < 2 ? '' : found.length === 0 ? t('helpSearchNone')
    : found.length === 1 ? t('helpSearchOne') : t('helpSearchCount', String(found.length));
}

// Al risultato index (girando dalla fine all'inizio e viceversa), che si evidenzia più forte e viene in vista
function go(index, scroll = true) {
  if (!found.length) return;
  current = (index + found.length) % found.length;
  const { range } = found[current];
  CSS.highlights.set('help-current', new Highlight(range));
  searchCount.textContent = `${current + 1} / ${found.length}`;
  const box = range.getBoundingClientRect();
  if (scroll || box.top < 80 || box.bottom > window.innerHeight) {
    window.scrollTo({ top: window.scrollY + box.top - window.innerHeight / 3, behavior: 'instant' });
  }
}

searchInput.addEventListener('input', search);
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    go(current + (e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey) ? -1 : 1));
  } else if (e.key === 'Escape') {
    searchInput.value = '';
    search();
  }
});

// --- Svuotare l'archivio delle catture, con una conferma ---

const purge = $('.purge');
if (purge) {
  const button = (text, className, onClick) => {
    const el = document.createElement('button');
    el.className = `btn ${className}`;
    el.textContent = text;
    el.addEventListener('click', onClick);
    return el;
  };
  const showStart = (message = '') => {
    const done = document.createElement('span');
    done.className = 'done';
    done.textContent = message;
    purge.replaceChildren(button(t('purgeButton'), 'danger', ask), done);
  };
  const ask = () => {
    const question = document.createElement('p');
    question.className = 'ask';
    question.textContent = t('purgeAsk');
    purge.replaceChildren(question, button(t('purgeYes'), 'danger', run), button(t('purgeNo'), '', () => showStart()));
  };
  const run = async () => {
    try {
      const count = await clearCaptures();
      showStart(count ? t('purgeDone', count) : t('purgeEmpty'));
    } catch (error) {
      showStart(t('errorFailed', error.message));
    }
  };
  showStart();
}

// --- Il permesso facoltativo della cattura di più schede (1.12, deciso il 28/11) ---
// Dice se è attivo e, se lo è, lo fa togliere con un clic: Chrome lo chiederà di nuovo alla prossima cattura di più schede.

const permission = $('.permission');
if (permission) {
  const ALL_SITES = { origins: ['<all_urls>'] };
  const show = async (message = '') => {
    const granted = await chrome.permissions.contains(ALL_SITES);
    const title = document.createElement('b');
    title.textContent = t('permissionTitle');
    const state = document.createElement('p');
    state.textContent = message || t(granted ? 'permissionOn' : 'permissionOff');
    if (message) state.className = 'done';
    const items = [title, state];
    if (granted) {
      const remove = document.createElement('button');
      remove.className = 'btn';
      remove.textContent = t('permissionRemove');
      remove.addEventListener('click', async () => {
        const removed = await chrome.permissions.remove(ALL_SITES).catch(() => false);
        show(removed ? t('permissionRemoved') : '');
      });
      items.push(remove);
    }
    permission.replaceChildren(...items);
  };
  // Se il permesso cambia altrove (concesso alla prima cattura di più schede, tolto da Chrome) il riquadro segue
  chrome.permissions.onAdded.addListener(() => show());
  chrome.permissions.onRemoved.addListener(() => show());
  show();
}
