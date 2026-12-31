// Ricerca nel testo della cattura (Radu, 28/12/2026; 1.14): una barra sopra l'immagine (pulsante a sinistra, o Ctrl+F) che
// cerca nell'immagine aperta o in tutta la raccolta. Le parole trovate si vedono evidenziate solo a schermo; accanto a
// quella attuale, «⋯» offre quattro segni (evidenzia, copri, rettangolo, cerchio), per lei sola o per tutte quelle
// dell'immagine. Si cerca nel testo vero della pagina: le scritte dentro le foto no, e la barra lo dice.
import { draggable, floatingMenu, placeBox } from './drag.js';
import { t } from './i18n.js';
import { findKey } from './vanish.js';

// --- Cercare ---

const PLAIN = /^[\x21-\x7e]*$/;
const SAME = { '’': '\'', '‘': '\'', 'ʼ': '\'', '“': '"', '”': '"', '–': '-', '—': '-', '‑': '-' };

// Un carattere come lo si confronta: minuscolo, senza accenti, con apostrofi e trattini di un tipo solo. Quelli
// invisibili (il trattino facoltativo, gli spazi larghi zero) non contano
function foldChar(char) {
  if (/[\u00ad\u200b-\u200d\u2060\ufeff]/.test(char)) return '';
  return SAME[char] || char.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}
const fold = (text) => (PLAIN.test(text) ? text.toLowerCase() : [...text].map(foldChar).join(''));

// Il testo di un elenco di parole, pronto per cercarvi: starts[i] è dove comincia la parola i. Fra due parole c'è uno
// spazio, qualunque cosa le separi nella pagina: «Mario Rossi» si trova anche se va a capo o sta in due celle.
export function indexWords(words) {
  const starts = [];
  let text = '';
  for (const word of words) {
    if (text && word.s !== '' && !text.endsWith(' ')) text += ' ';
    starts.push(text.length);
    text += fold(word.t).replace(/\s+/g, ' ');
  }
  return { text, starts };
}

// Le ricorrenze: [prima parola, ultima parola]. Vale la parola intera, anche se se ne cerca un pezzo
export function matchWords({ text, starts }, query) {
  const wanted = query.split(/\s+/).map(fold).filter(Boolean).join(' ');
  if (!wanted) return [];
  const wordAt = (position) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (starts[middle] <= position) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const found = [];
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + wanted.length)) {
    const range = [wordAt(at), wordAt(at + wanted.length - 1)];
    const last = found.at(-1);
    if (!last || last[0] !== range[0] || last[1] !== range[1]) found.push(range);
  }
  return found;
}

// I riquadri di una ricorrenza: uno per riga di testo, e uno a sé per le parole lontane sulla stessa riga
export function boxesOf(words) {
  const boxes = [];
  for (const word of words) {
    const last = boxes.at(-1);
    const overlap = last ? Math.min(last.y + last.h, word.y + word.h) - Math.max(last.y, word.y) : 0;
    const gap = last ? word.x - (last.x + last.w) : 0;
    if (last && overlap > Math.min(last.h, word.h) / 2 && gap > -word.h && gap < word.h * 1.5) {
      const right = Math.max(last.x + last.w, word.x + word.w);
      const bottom = Math.max(last.y + last.h, word.y + word.h);
      last.x = Math.min(last.x, word.x);
      last.y = Math.min(last.y, word.y);
      last.w = right - last.x;
      last.h = bottom - last.y;
    } else {
      boxes.push({ x: word.x, y: word.y, w: word.w, h: word.h });
    }
  }
  return boxes;
}

// --- La barra ---

const $ = (selector) => document.querySelector(selector);
const bar = $('#find-bar');
const input = $('#find-input');
const more = $('#find-more');
const menu = $('#find-menu');
const every = $('#find-every');
const placeMenu = floatingMenu(menu, more);
const SPOT = 'findSpot'; // localStorage: dove l'utente ha messo la barra
// Aprendo un'altra immagine l'editor si ricarica, e la ricerca continua: { open: { query, scope, target, typing } o null, dones }. I nomi
// che si cercano per coprirli stanno solo nella memoria di Chrome (chrome.storage.session), scheda per scheda: sessionStorage finisce
// sul disco, e da lì non si riesce più a toglierli (provato il 30/12/2026)
const KEPT = findKey((await chrome.tabs.getCurrent().catch(() => null))?.id);
const memory = { open: null, dones: [], ...(await chrome.storage.session.get(KEPT).catch(() => ({})))[KEPT] };
const remember = (change) => chrome.storage.session.set({ [KEPT]: Object.assign(memory, change) }).catch(() => {});

let editor; // vedi setupFind
let scope = 'here';
let here = []; // le ricorrenze dell'immagine aperta: { boxes, done }
let elsewhere = new Map(); // le altre immagini della raccolta: id -> quante ricorrenze
let current = 0; // quella attuale, fra quelle dell'immagine aperta
let run = 0; // la ricerca in corso: una nuova ferma quella di prima
let searching = ''; // l'avanzamento, con i PDF lunghi
let target = null; // l'immagine che si sta aprendo, e la ricorrenza a cui andare
let index = { words: null };
let silent = []; // le immagini senza testo in cui cercare, o con del testo ruotato, che la ricerca non conosce
const lightTexts = new Map(); // il testo delle pagine leggere dei PDF, letto una volta sola
const turned = new Set(); // quelle con del testo ruotato

// options: words() le parole dell'immagine aperta; look() dà la funzione che dice se una parola si legge ancora
// ('seen', 'hidden', 'out'); marks() quella che dice se un riquadro ha già un segno di quel tipo;
// collection() le immagini della raccolta { id, words, read }; openPage(id); docPage(); ready(); ratio(), crop();
// reveal(box) la porta in vista; mark(kind, boxes, all, batch) mette i segni, unmark(batch) li toglie; settle() li salva nella raccolta;
// inCollection() se l'immagine aperta ne fa parte; openId() il suo nome, anche se non ne fa parte; turned(), named() come in collection(), per lei; onAll, coverPage, uncoverPage, coveredPages: vedi document.js; menuOpened() quando si apre «⋯»; free() se niente è scelto o in corso; deselect(); render()
export function setupFind(options) {
  editor = options;
  let typing;
  input.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(() => search(), 120);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    clearTimeout(typing);
    if (asked !== question()) search();
    else step(e.shiftKey ? -1 : 1);
  });
  bar.addEventListener('click', (e) => {
    const button = e.target.closest('[data-find]');
    if (!button) return;
    const actions = { prev: () => step(-1), next: () => step(1), close: closeFind, here: () => setScope('here'), all: () => setScope('all'),
      'cover-all': coverAll, 'undo-all': uncoverAll, 'done-close': () => { dones = []; keepDones(); draw(); } };
    actions[button.dataset.find]();
  });
  more.addEventListener('click', () => {
    if (!menu.hidden) menu.hidden = true;
    else {
      drawMenu();
      menu.hidden = false;
      placeMenu(true);
      editor.menuOpened();
    }
  });
  menu.addEventListener('click', (e) => {
    const kind = e.target.closest('[data-find-mark]')?.dataset.findMark;
    if (kind) apply(kind);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== more) menu.hidden = true;
  }, true);
  window.addEventListener('pagehide', keepFind);
  draggable(bar, {
    moved: (to) => {
      dodged = null;
      localStorage.setItem(SPOT, JSON.stringify(to));
    },
    home: () => {
      dodged = null;
      localStorage.removeItem(SPOT);
      placeBar();
    },
  });
  window.addEventListener('resize', placeBar);
}

export const findIsOpen = () => !bar.hidden;

// L'editor sta per ricaricarsi con un'altra immagine
export function keepFind() {
  if (bar.hidden) return undefined;
  const typing = Boolean(target) || document.activeElement === input;
  return remember({ open: { query: input.value, scope, target, typing } });
}

let dodged = null; // l'altezza provvisoria, scostata da una parola (vedi dodgeFind)
// La barra dove l'ha messa l'utente, o al suo posto (vedi editor.css)
function placeBar() {
  if (bar.hidden) return;
  const spot = JSON.parse(localStorage.getItem(SPOT));
  if (spot) placeBox(bar, { x: spot.x, y: dodged ?? spot.y });
  else {
    // Il lato destro resta fermo: se il conteggio si allunga, la barra cresce verso sinistra
    bar.style.left = bar.style.right = '';
    bar.style.top = dodged === null ? '' : `${dodged}px`;
  }
}

// Il posto che la barra occupa sullo schermo, o null
export const findArea = () => (bar.hidden ? null : bar.getBoundingClientRect());

// La parola trovata è finita sotto la barra e l'immagine non può scorrere oltre: per questa volta si scosta la barra
export function dodgeFind({ top, bottom }) {
  const height = bar.offsetHeight;
  const below = bottom + 14;
  dodged = below + height + 8 < window.innerHeight ? below : Math.max(8, top - height - 44);
  placeBar();
}

function showBar() {
  bar.hidden = false;
  input.placeholder = t('findPlaceholder');
  $('[data-action="find"]').classList.add('active');
  placeBar();
}

export function openFind() {
  if (!editor.ready() && !editor.collection().length) return;
  if (bar.hidden) every.checked = false; // agire su tutte è una scelta, ogni volta
  showBar();
  input.focus();
  input.select();
  search();
}

export function closeFind() {
  bar.hidden = true;
  menu.hidden = true;
  more.hidden = true;
  $('[data-action="find"]').classList.remove('active');
  run++;
  here = [];
  elsewhere = new Map();
  asked = '';
  target = null;
  dodged = null;
  input.blur();
  editor.render();
}

// Esc: prima il riquadro, poi la barra. Dice se c'era qualcosa da chiudere
export function escapeFind() {
  if (!menu.hidden) menu.hidden = true;
  else if (!bar.hidden) closeFind();
  else return false;
  return true;
}

// L'editor si è ricaricato per aprire un'altra immagine: la ricerca riprende da lì
export function resumeFind() {
  const kept = memory.open;
  if (!kept) return;
  remember({ open: null });
  const { query, scope: before, target: wanted, typing } = kept;
  every.checked = false;
  showBar();
  input.value = query;
  scope = before;
  search(wanted && wanted.page === editor.docPage() ? wanted.n : 0);
  if (typing) input.focus(); // così Invio continua, da un'immagine all'altra
}

const others = () => editor.collection().filter((page) => page.id !== editor.docPage());

function setScope(next) {
  scope = next;
  search();
  input.focus();
}

let asked = ''; // l'ultima cosa cercata, e dove
const question = () => `${scope}\n${input.value}`;

// at: la ricorrenza da cui cominciare, nell'immagine aperta (-1: l'ultima)
async function search(at = 0) {
  const mine = ++run;
  clearTimeout(later);
  later = 0;
  target = null;
  if (!others().length) scope = 'here';
  else if (!editor.ready()) scope = 'all';
  asked = question();
  here = findHere();
  current = at < 0 ? Math.max(0, here.length - 1) : Math.min(at, Math.max(0, here.length - 1));
  elsewhere = new Map();
  silent = editor.ready() && (!editor.words().length || editor.turned()) ? [editor.openId()] : [];
  const everywhere = scope === 'all' && Boolean(input.value.trim());
  searching = everywhere && editor.collection().some((page) => page.read && !lightTexts.has(page.id)) ? t('findSearching', '1', String(others().length)) : '';
  menu.hidden = true;
  show(true);
  if (!everywhere) return;
  const list = others();
  // Una pagina di PDF ha i suoi segni e le sue parole nell'editor, ma se ha del testo ruotato lo dice solo il PDF
  const open = editor.collection().find((page) => page.id === editor.docPage() && page.read);
  let shown = Date.now();
  for (const [n, page] of (open ? [...list, open] : list).entries()) {
    let { words } = page;
    if (page.read) {
      words = lightTexts.get(page.id);
      if (!words) {
        searching = t('findSearching', String(Math.min(n + 1, list.length)), String(list.length));
        if (Date.now() - shown > 200) {
          shown = Date.now();
          show();
        }
        const got = await page.read().catch(() => null);
        if (mine !== run) return; // intanto si cerca altro, o la barra è chiusa
        words = got?.words;
        if (words) lightTexts.set(page.id, words);
        if (got?.turned) turned.add(page.id);
      }
    }
    if ((!words?.length || page.turned || turned.has(page.id)) && !silent.includes(page.id)) silent.push(page.id);
    if (page === open) continue; // le sue ricorrenze sono in here
    const count = legible(words || [], page.look(), input.value).length;
    if (count) elsewhere.set(page.id, count);
  }
  searching = '';
  show();
}

// Le ricorrenze di un'altra immagine, come elenchi di parole. Come in quella aperta: conta ciò di cui si legge ancora un pezzo sotto i segni
const legible = (words, look, query) => matchWords(indexWords(words), query).map(([at, last]) => words.slice(at, last + 1))
  .filter((list) => !look || list.some((word) => look(word) === 'seen'));

// kept: le ricorrenze di prima; quelle coperte nel frattempo restano nell'elenco, così il conto non cambia sotto gli occhi
function findHere(kept = []) {
  if (!editor.ready() || !input.value.trim()) return [];
  const words = editor.words();
  if (index.words !== words) index = { words, ...indexWords(words) };
  const look = editor.look();
  const has = editor.marks();
  const known = new Map(kept.map((one) => [one.at, one]));
  return matchWords(index, input.value).flatMap(([at, last]) => {
    const list = words.slice(at, last + 1);
    const looks = list.map(look);
    const seen = looks.includes('seen');
    if (!seen && !(known.has(at) && looks.includes('hidden'))) return [];
    const boxes = boxesOf(list);
    // marked: i segni messi da qui che ci sono ancora; con uno di questi, o coperta, la parola non è più evidenziata
    const marked = (known.get(at)?.marked || []).filter((kind) => boxes.every((box) => has(kind, box)));
    return [{ at, boxes, seen, marked, done: !seen || marked.some((kind) => kind !== 'cover') }];
  });
}

// Un segno messo, spostato, cancellato o annullato, o un altro ritaglio: le parole che si leggono possono essere altre
export function refreshFind() {
  if (bar.hidden || !editor) return;
  const at = here[current]?.at;
  here = findHere(here);
  const same = here.findIndex((one) => one.at === at);
  current = same >= 0 ? same : Math.min(current, Math.max(0, here.length - 1));
  draw();
  editor.render();
}

// La raccolta è cambiata. Si cerca di nuovo quando si ferma un momento: mentre un'altra scheda copre centinaia di immagini (vedi
// coverAll) arriva un avviso per ognuna, e cercare ogni volta in tutte rallenterebbe anche quella
let later = 0;
export function collectionChangedFind() {
  if (!editor || bar.hidden) return undefined;
  if (!editor.ready() && !editor.collection().length) return closeFind();
  if (scope !== 'all') return draw();
  clearTimeout(later);
  later = setTimeout(() => {
    later = 0;
    if (!bar.hidden) search(current);
  }, 150);
  return undefined;
}

// Le ricorrenze prima e dopo l'immagine aperta, nell'ordine della raccolta (un'immagine che non ne fa parte viene prima)
function around() {
  const ids = editor.collection().map((page) => page.id);
  const open = ids.indexOf(editor.docPage());
  const before = ids.slice(0, Math.max(0, open)).filter((id) => elsewhere.has(id));
  const after = ids.slice(open + 1).filter((id) => elsewhere.has(id));
  const sum = (list) => list.reduce((total, id) => total + elsewhere.get(id), 0);
  return { before, after, skipped: sum(before), total: sum(before) + here.length + sum(after) };
}

function step(direction) {
  if (!input.value.trim()) return;
  editor.deselect();
  menu.hidden = true;
  const next = current + direction;
  if (here.length && next >= 0 && next < here.length) current = next;
  else {
    const { before, after } = around();
    const ring = direction > 0 ? [...after, ...before] : [...before.reverse(), ...after.reverse()];
    if (ring.length) {
      target = { page: ring[0], n: direction > 0 ? 0 : -1 };
      return editor.openPage(ring[0]);
    }
    if (!here.length) return undefined;
    current = direction > 0 ? 0 : here.length - 1;
  }
  return show(true);
}

function show(reveal = false) {
  if (reveal) dodged = null;
  draw();
  if (reveal && here[current]) editor.reveal(here[current].boxes[0]);
  editor.render();
}

function draw() {
  const query = input.value.trim();
  const { skipped, total } = around();
  const open = editor.collection().findIndex((page) => page.id === editor.docPage()) + 1;
  const count = !query || !total ? '' : !here.length ? t('findTotal', String(total))
    : scope === 'all' && open ? t('findCountImage', String(skipped + current + 1), String(total), String(open))
      : t('findCount', String(skipped + current + 1), String(total));
  $('#find-count').textContent = count;
  for (const name of ['prev', 'next']) $(`#find-bar [data-find="${name}"]`).disabled = !total;
  const more = others().length > 0;
  $('#find-scope').hidden = !more || !editor.ready();
  $('#find-scope [data-find="here"]').classList.toggle('active', scope === 'here');
  $('#find-scope [data-find="all"]').classList.toggle('active', scope === 'all');
  // Non trovare niente non vuol dire che non ci sia: le scritte dentro le foto non sono testo
  const noText = scope === 'here' && editor.ready() && !editor.words().length;
  const none = query && !total && !searching;
  $('#find-note').textContent = searching || (noText ? `${t('findNoText')} ${t('findPhotos')}`
    : none && shownDone()?.query !== query ? `${t('findNone')} ${t('findPhotos')}` : query && !here.length && total ? t('findElsewhere') : '');
  $('#find-note').hidden = !$('#find-note').textContent;
  $('#find-try').hidden = !(scope === 'here' && more && (none || noText) && query);
  drawCoverAll(query);
  placeBar(); // il contenuto può averla allargata
}

// --- Sull'immagine ---

// Le parole trovate, solo a schermo: la chiama il disegno dell'editor, con le coordinate dell'immagine
export function drawFound(ctx, ratio) {
  if (bar.hidden || !here.length) return;
  ctx.save();
  for (const [n, { boxes, done }] of here.entries()) {
    for (const { x, y, w, h } of boxes) {
      if (!done) {
        ctx.fillStyle = n === current ? 'rgba(255, 98, 0, 0.6)' : 'rgba(255, 150, 0, 0.5)';
        ctx.fillRect(x, y, w, h);
      }
      if (n !== current || (done && !editor.free())) continue;
      ctx.lineWidth = 2 * ratio;
      ctx.strokeStyle = '#ff6d00';
      ctx.strokeRect(x - 2 * ratio, y - 2 * ratio, w + 4 * ratio, h + 4 * ratio);
    }
  }
  ctx.restore();
}

// «⋯» accanto alla parola attuale; con un segno scelto c'è già il suo
export function placeFound() {
  const found = here[current];
  more.hidden = bar.hidden || !found || !editor.free();
  if (more.hidden) {
    menu.hidden = true;
    return;
  }
  const { crop, ratio } = editor.view();
  const [box] = found.boxes;
  const width = more.offsetWidth || 26;
  const height = more.offsetHeight || 22;
  more.style.left = `${Math.max(0, Math.min((box.x + box.w - crop.x) / ratio + 4, crop.w / ratio - width))}px`;
  more.style.top = `${Math.max(0, Math.min((box.y - crop.y) / ratio - height - 4, crop.h / ratio - height))}px`;
  if (!menu.hidden) placeMenu();
}

// «Applica a tutte» vale per tutte le parole che si leggono ancora, qualunque altro segno abbiano: chi copre un nome non deve
// lasciarne indietro uno. Solo quelle che hanno già lo stesso segno non lo prendono due volte
const readable = () => (here.some((one) => one.seen) ? here.filter((one) => one.seen) : here);
function without(kind) {
  const list = readable();
  const has = editor.marks();
  const free = kind === 'cover' ? list : list.filter((one) => !one.boxes.every((box) => has(kind, box)));
  return free.length ? free : list;
}

function drawMenu() {
  // Con «In tutta la raccolta» si direbbe che valga per tutte le immagini: per quello c'è il pulsante nella barra (vedi coverAll)
  $('#find-every-label').textContent = t(scope === 'all' ? 'findApplyAllHere' : 'findApplyAll', String(readable().length));
}

function apply(kind) {
  const all = every.checked;
  const list = all ? without(kind) : [here[current]];
  menu.hidden = true;
  for (const one of list) one.marked.push(kind);
  const count = editor.mark(kind, list.flatMap((one) => one.boxes), all); // e da lì refreshFind
  if (all) {
    editor.toast(`${t('findAdded', String(count))}${kind === 'cover' ? ` ${t('findPhotos')}` : ''}`, kind === 'cover' ? 12000 : 6000);
    return show();
  }
  // Una per volta: si passa alla prossima, senza uscire dall'immagine (avrebbe un segno da salvare)
  if (current < here.length - 1) current++;
  return show(true);
}

// --- «Copri» in tutta la raccolta (Radu, 29/12/2026) ---
// Un pulsante nella barra, con «In tutta la raccolta»: dice quante ricorrenze copre e in quante immagini prima di cominciare. Alla fine
// un riquadro, che resta anche cambiando immagine, dice che cosa controllare e ha «Annulla «Mario Rossi»». Le coperture sono segni come gli
// altri: nella raccolta si possono sempre spostare e togliere.

// Una voce per ogni volta: { batch, query, count, images, silent, named, busy, left }, gli ultimi quattro elenchi di immagini. Chi
// nasconde dei dati di solito ha più nomi (Brace): annullato l'ultimo, ricompare quello prima. Restano
// anche ricaricando l'editor (vedi remember)
let { dones } = memory;
const keepDones = () => remember({ dones });
// Quella del nome che si sta cercando, se c'è; se no l'ultima che ha coperto qualcosa
const shownDone = () => dones.findLast((one) => one.query === input.value.trim()) || dones.findLast((one) => one.count);

// L'immagine aperta è entrata nella raccolta: nei riepiloghi ha il nome nuovo, e da lì il suo numero
export function renamedFind(from, to) {
  for (const one of dones) for (const key of ['silent', 'named']) one[key] = one[key].map((id) => (id === from ? to : id));
  keepDones();
}

// «3–5, 9»: tutti, perché sono quelli da controllare; i numeri in fila si raggruppano
function ranges(numbers) {
  const rows = [];
  for (const n of numbers) {
    if (rows.at(-1)?.at(-1) === n - 1) rows.at(-1).push(n);
    else rows.push([n]);
  }
  return rows.map((row) => (row.length > 2 ? `${row[0]}–${row.at(-1)}` : row.join(', '))).join(', ');
}

const short = (text, most) => (text.length > most ? `${text.slice(0, most)}…` : text);

// Quante se ne leggono ancora, e in quante immagini
function toCover() {
  const mine = here.filter((one) => one.seen).length;
  return { count: [...elsewhere.values()].reduce((sum, n) => sum + n, mine), images: elsewhere.size + (mine ? 1 : 0) };
}

const counted = (key, count, images, ...more) => t(count === 1 ? `${key}One` : images === 1 ? `${key}In` : key, String(count), String(images), ...more);

function drawCoverAll(query) {
  const button = $('#find-cover-all');
  const { count, images } = toCover();
  button.hidden = scope !== 'all' || !query || Boolean(searching) || !count;
  if (!button.hidden) button.textContent = counted('findCoverAll', count, images);
  const done = shownDone();
  $('#find-done').hidden = !done;
  if (!done) return;
  const ids = editor.collection().map((page) => page.id);
  // I numeri di adesso: la raccolta può essere stata riordinata
  const open = editor.ready() && !editor.inCollection() ? editor.openId() : null; // non ha un numero
  const line = (key, list) => {
    const found = ranges(list.map((id) => ids.indexOf(id) + 1).filter(Boolean).sort((a, b) => a - b));
    const all = [open && list.includes(open) ? t('findOpenImage') : '', found].filter(Boolean).join(', ');
    return all && t(key, all);
  };
  const first = done.left ? line('findUndoLeft', done.left) : done.count ? counted('findCovered', done.count, done.images, short(done.query, 40)) : '';
  // Cercando altro resta solo la prima riga, con «Annulla …»
  $('#find-done p').textContent = [first, ...(done.left || done.query !== query ? [] : [
    t('findCoveredCheck'), line('findCoveredSilent', done.silent), line('findCoveredNamed', done.named), line('findCoveredBusy', done.busy),
  ])].filter(Boolean).join('\n');
  const undo = $('#find-done [data-find="undo-all"]');
  undo.hidden = !done.count;
  undo.textContent = t('findUndoAll', short(done.query, 24)); // con più nomi si deve capire quale
  if (!$('#find-done p').textContent) $('#find-done').hidden = true;
}

// Solo lettere e numeri: in un indirizzo «Mario Rossi» può essere «mario-rossi», «Mario%20Rossi» o «mariorossi». I codici si sciolgono a
// gruppi, perché in un indirizzo vecchio uno solo può non essere UTF-8 (citt%E0), e più volte: un indirizzo dentro un altro li ha
// doppi (mario%2520rossi)
function bare(text) {
  let plain = text;
  for (let turn = 0; turn < 3; turn++) {
    plain = plain.replace(/(?:%[0-9a-f]{2})+/gi, (codes) => {
      try {
        return decodeURIComponent(codes);
      } catch {
        return ' ';
      }
    });
  }
  return fold(plain).replace(/[^\p{L}\p{N}]+/gu, '');
}

function coverAll() {
  const query = input.value.trim();
  if (searching || !query) return undefined;
  // Si è appena scritto altro, o la raccolta è appena cambiata: il pulsante dice ancora il conto di prima
  if (later || asked !== question()) return search();
  const list = [...elsewhere.keys()];
  const mine = here.filter((one) => one.seen);
  const texts = new Map(editor.collection().map((page) => [page.id, page.words || lightTexts.get(page.id) || []]));
  menu.hidden = true;
  return editor.onAll(t('findCovering', '1', String(list.length + 1)), async () => {
    const now = { batch: crypto.randomUUID(), query, count: 0, images: 0, silent, named: [], busy: [] };
    // Subito, e a ogni immagine: se la scheda si chiudesse a metà o qualcosa non andasse, si può annullare ciò che è fatto
    const add = (count) => {
      now.count += count;
      now.images += 1;
      keep();
    };
    const keep = () => {
      if (!dones.includes(now)) dones = [...dones.filter((one) => one.count), now];
      keepDones();
    };
    let safe = true;
    try {
      if (mine.length) {
        editor.mark('cover', mine.flatMap((one) => one.boxes), false, now.batch);
        add(mine.length);
        safe = await editor.settle();
      }
      let shown = Date.now();
      for (const [n, id] of list.entries()) {
        if (safe && Date.now() - shown > 300) {
          shown = Date.now();
          editor.toast(t('findCovering', String(n + 1), String(list.length)), 60000);
        }
        let count = 0;
        const covered = await editor.coverPage(id, (look) => {
          const found = legible(texts.get(id), look, query);
          count = found.length;
          return found.flatMap(boxesOf);
        }, now.batch);
        if (covered === null) now.busy.push(id);
        else if (covered) add(count);
      }
      if (safe) editor.hideToast(); // se no c'è l'avviso «Non riesco a salvare…»
    } finally {
      const wanted = bare(query);
      // Un pezzo di una o due lettere è in ogni indirizzo: non direbbe niente
      if (wanted.length > 2) {
        const says = (one) => one.named().some((text) => bare(text).includes(wanted));
        now.named = editor.collection().filter(says).map((page) => page.id);
        if (editor.ready() && !editor.inCollection() && says(editor)) now.named.push(editor.openId());
      }
      keep();
      search();
    }
  });
}

function uncoverAll() {
  const one = shownDone();
  if (!one) return undefined;
  const { batch } = one;
  const list = editor.coveredPages(batch).filter((id) => id !== editor.docPage());
  return editor.onAll(t('findUndoing'), async () => {
    const left = [];
    let images = 0;
    try {
      if (editor.unmark(batch)) {
        images++;
        await editor.settle();
      }
      for (const id of list) {
        const changed = await editor.uncoverPage(id, batch);
        if (changed === null) left.push(id);
        else if (changed) images++;
      }
      if (left.length) one.left = left;
      else dones = dones.filter((other) => other !== one);
      keepDones();
      if (images) editor.toast(images === 1 ? t('findUndoneOne') : t('findUndone', String(images)), 5000);
      else editor.hideToast(); // tolte già a mano
    } finally {
      search();
    }
  });
}
