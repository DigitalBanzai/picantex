// Invito a valutare Picantex sul Chrome Web Store (idea di Radu, 28/11/2026). Onesto: lo stesso invito per tutti,
// nessun filtro fra chi è contento e chi no; chi ha un problema trova il link ai ticket.
// - Dopo qualche salvataggio riuscito, una volta sola: il riquadro grande con l'invito.
// - Poi solo una stellina in alto nell'editor. Ogni tanto si anima (due occhietti si guardano intorno), poi si
//   ferma. Passandoci sopra si legge la spiegazione; cliccandola si riapre l'invito.
// - Il costume dipende dalla data del computer: pallina a Natale, coniglietto a Pasqua, pesce palla d'estate,
//   omino di neve d'inverno, stella negli altri giorni. Nessun collegamento a niente.
// - «Valuta» o «Non chiedermelo più»: la stellina sparisce per sempre.
// Tutto resta in chrome.storage.local, alla voce «rating».
import { t } from './i18n.js';

const STORE_REVIEWS = 'https://chromewebstore.google.com/detail/hgkjklfdkjllkonccjfipcfgcjcojlcm/reviews';
const TICKETS = 'https://picantex.app/ticket/';
const INVITE_AFTER = 3;                     // salvataggi riusciti prima dell'invito
const WIGGLE_EVERY = 7 * 24 * 3600 * 1000;  // la stellina si anima al massimo una volta a settimana
const WIGGLE_DELAY = 12000;                 // ...e non appena si apre l'editor, ma qualche secondo dopo

const load = async () => (await chrome.storage.local.get('rating')).rating || { saves: 0 };
const store = (rating) => chrome.storage.local.set({ rating });

// --- Costumi ---

// Domenica di Pasqua (calendario gregoriano, algoritmo di Meeus)
function easter(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

export function costumeFor(date = new Date()) {
  const md = (date.getMonth() + 1) * 100 + date.getDate(); // 1225 = 25 dicembre
  const sunday = easter(date.getFullYear());
  const days = Math.round((date - sunday) / 86400000);
  if (md >= 1201 || md <= 106) return 'christmas';
  if (days >= -7 && days <= 7) return 'easter';
  if (md <= 320) return 'winter';
  if (md >= 621 && md <= 922) return 'summer';
  return 'star';
}

// Gli occhietti, uguali per tutti i costumi: (x, y) è il centro fra i due occhi
const eyes = (x, y, gap = 2.6) => `<g class="eyes">
  <ellipse cx="${x - gap}" cy="${y}" rx="1.7" ry="2" fill="#fff"/><ellipse cx="${x + gap}" cy="${y}" rx="1.7" ry="2" fill="#fff"/>
  <g class="pupils"><circle cx="${x - gap}" cy="${y + 0.3}" r="0.95" fill="#222"/><circle cx="${x + gap}" cy="${y + 0.3}" r="0.95" fill="#222"/></g></g>`;

const COSTUMES = {
  star: `<path d="M12 2.2l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z" fill="#fdd835" stroke="#c8a400" stroke-width=".8"/>${eyes(12, 11.4)}`,
  christmas: `<path d="M12 2v2.4" stroke="#c8a400" stroke-width="1.2"/><rect x="9.6" y="4.2" width="4.8" height="2.6" rx=".6" fill="#e0b000"/>
    <circle cx="12" cy="14" r="8" fill="#d32f2f"/><path d="M5.2 16.6c4 1.6 9.6 1.6 13.6 0" stroke="#ffd54f" stroke-width="1.1" fill="none"/>
    <circle cx="9" cy="19.4" r=".7" fill="#ffd54f"/><circle cx="15" cy="19.4" r=".7" fill="#ffd54f"/>${eyes(12, 12.4)}`,
  easter: `<ellipse cx="9" cy="6" rx="2" ry="5" fill="#fafafa" stroke="#d7ccc8" stroke-width=".7"/><ellipse cx="15" cy="6" rx="2" ry="5" fill="#fafafa" stroke="#d7ccc8" stroke-width=".7"/>
    <ellipse cx="9" cy="6.3" rx=".9" ry="3.3" fill="#f8bbd0"/><ellipse cx="15" cy="6.3" rx=".9" ry="3.3" fill="#f8bbd0"/>
    <circle cx="12" cy="15" r="7" fill="#fafafa" stroke="#d7ccc8" stroke-width=".7"/><ellipse cx="12" cy="18" rx="1" ry=".7" fill="#f48fb1"/>${eyes(12, 14.6)}`,
  summer: `<path d="M3.5 13l-2.3-2.6v5.2z" fill="#ffb74d"/><circle cx="13" cy="13" r="8" fill="#ffca28" stroke="#f9a825" stroke-width=".7"/>
    <path d="M13 3.6v-1.6M18.6 5.6l1-1.2M21.2 11l1.6-.4M21 16l1.5.8M18 20.5l.8 1.4M8 20.5l-.8 1.4M7.4 5.6l-1-1.2M13 22.4v1.4" stroke="#f9a825" stroke-width="1.2" stroke-linecap="round"/>
    <ellipse cx="17.2" cy="16.6" rx="1.4" ry="1" fill="#f57c00"/>${eyes(13.6, 11.6, 2.4)}`,
  winter: `<circle cx="12" cy="17.2" r="5.6" fill="#fafafa" stroke="#b0bec5" stroke-width=".7"/><circle cx="12" cy="9" r="4.4" fill="#fafafa" stroke="#b0bec5" stroke-width=".7"/>
    <rect x="8.6" y="2.4" width="6.8" height="2.4" rx=".5" fill="#37474f"/><rect x="9.8" y=".6" width="4.4" height="2.6" fill="#37474f"/>
    <path d="M12 10.4l2.6.7-2.6.5z" fill="#ff7043"/><circle cx="12" cy="15.8" r=".6" fill="#37474f"/><circle cx="12" cy="18" r=".6" fill="#37474f"/>${eyes(12, 8.4, 1.9)}`,
};

// --- Riquadro dell'invito ---

function invite(rating, { fromStar = false } = {}) {
  document.querySelector('#rate-box')?.remove();
  const box = document.createElement('div');
  box.id = 'rate-box';
  box.setAttribute('role', 'dialog');
  box.innerHTML = `<button class="close" aria-label="×">×</button>
    <div class="who"><svg viewBox="0 0 24 24">${COSTUMES[costumeFor()]}</svg></div>
    <b></b><p></p>
    <div class="row"><button class="btn accent" data-rate="yes"></button><button class="btn" data-rate="later"></button></div>
    <div class="links"><a href="${TICKETS}" target="_blank" rel="noopener"></a><button class="link" data-rate="never" hidden></button></div>`;
  box.querySelector('.close').setAttribute('aria-label', t('ratingLater'));
  box.querySelector('b').textContent = t('ratingTitle');
  box.querySelector('p').textContent = t('ratingText');
  box.querySelector('[data-rate="yes"]').textContent = t('ratingYes');
  box.querySelector('[data-rate="later"]').textContent = t('ratingLater');
  box.querySelector('.links a').textContent = t('ratingProblem');
  const never = box.querySelector('[data-rate="never"]');
  never.textContent = t('ratingNever');
  never.hidden = !fromStar; // la prima volta no: c'è già «Non ora»
  const close = async () => {
    box.remove();
    rating.invited ??= Date.now();
    await store(rating);
    showStar(rating);
  };
  box.querySelector('.close').addEventListener('click', close);
  box.querySelector('[data-rate="later"]').addEventListener('click', close);
  box.querySelector('[data-rate="yes"]').addEventListener('click', async () => {
    window.open(STORE_REVIEWS, '_blank', 'noopener');
    await finish(rating);
    box.remove();
  });
  never.addEventListener('click', async () => {
    await finish(rating);
    box.remove();
  });
  document.body.append(box);
}

async function finish(rating) {
  rating.done = true;
  await store(rating);
  document.querySelector('#rate')?.remove();
}

// --- Stellina ---

function showStar(rating) {
  if (rating.done || !rating.invited || document.querySelector('#rate')) return;
  const button = document.createElement('button');
  button.id = 'rate';
  button.className = `costume-${costumeFor()}`;
  button.setAttribute('aria-label', t('ratingStar'));
  button.innerHTML = `<svg viewBox="0 0 24 24">${COSTUMES[costumeFor()]}</svg><span class="rate-tip"></span>`;
  button.querySelector('.rate-tip').textContent = t('ratingStar');
  button.addEventListener('click', () => invite(rating, { fromStar: true }));
  document.querySelector('#topbar').append(button);
  // Ogni tanto si anima, poi si ferma (mai per chi ha chiesto meno movimento: lo blocca il foglio di stile)
  if (!rating.wiggled || Date.now() - rating.wiggled > WIGGLE_EVERY) {
    setTimeout(async () => {
      button.classList.add('wiggle');
      button.addEventListener('animationend', () => button.classList.remove('wiggle'), { once: true });
      rating.wiggled = Date.now();
      await store(rating);
    }, WIGGLE_DELAY);
  }
}

// All'apertura dell'editor: la stellina, se l'invito c'è già stato
export async function setupRating() {
  showStar(await load());
}

// Dopo ogni salvataggio riuscito (immagine o PDF del documento)
export async function countSave() {
  const rating = await load();
  if (rating.done) return;
  rating.saves = (rating.saves || 0) + 1;
  await store(rating);
  if (!rating.invited && rating.saves >= INVITE_AFTER) setTimeout(() => invite(rating), 1800);
}
