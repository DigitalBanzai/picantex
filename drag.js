// Finestrelle che si spostano trascinandole (Radu, 28/12/2026; 1.14): la barra della ricerca e i menu «⋯» dell'editor.
// Si prendono dalla maniglia in alto o da un punto vuoto; non escono mai dalla finestra.
const CONTROLS = 'button, input, select, label, a';
const EDGE = 8;

// Mette la finestrella in quel punto, o nel più vicino che la tiene tutta dentro
export function placeBox(box, { x, y }) {
  const inside = (value, room) => Math.max(EDGE, Math.min(value, room - EDGE));
  box.style.right = 'auto';
  box.style.left = `${inside(x, window.innerWidth - box.offsetWidth)}px`;
  box.style.top = `${inside(y, window.innerHeight - box.offsetHeight)}px`;
}

// moved({ x, y }): spostata, a ogni passo; done(): lasciata; home(): doppio clic su un punto vuoto
export function draggable(box, { moved, done = () => {}, home = () => {} }) {
  let grab = null;
  const free = (e) => !e.target.closest(CONTROLS);
  // Senza questo, un clic su un punto vuoto toglierebbe il cursore dal campo
  box.addEventListener('mousedown', (e) => { if (free(e)) e.preventDefault(); });
  box.addEventListener('pointerdown', (e) => {
    if (e.button || !free(e)) return;
    const r = box.getBoundingClientRect();
    grab = { x: e.clientX - r.left, y: e.clientY - r.top, fromX: e.clientX, fromY: e.clientY, moving: false };
    box.setPointerCapture(e.pointerId);
  });
  box.addEventListener('pointermove', (e) => {
    if (!grab) return;
    // Un clic un po' mosso non è uno spostamento
    if (!grab.moving && Math.hypot(e.clientX - grab.fromX, e.clientY - grab.fromY) < 4) return;
    grab.moving = true;
    box.classList.add('dragging');
    const spot = { x: e.clientX - grab.x, y: e.clientY - grab.y };
    placeBox(box, spot);
    moved({ x: parseFloat(box.style.left), y: parseFloat(box.style.top) });
  });
  const drop = () => {
    if (grab?.moving) done();
    grab = null;
    box.classList.remove('dragging');
  };
  box.addEventListener('pointerup', drop);
  box.addEventListener('pointercancel', drop);
  box.addEventListener('dblclick', (e) => { if (free(e)) home(); });
}

// Un menu accanto al suo pulsante: si può spostare finché è aperto, e alla prossima apertura torna lì.
// Dà place(): da chiamare quando si apre (fresh) e quando il pulsante si muove
export function floatingMenu(menu, button) {
  let spot = null;
  const place = (fresh = false) => {
    if (fresh) spot = null;
    const r = button.getBoundingClientRect();
    placeBox(menu, spot || { x: r.right + 6, y: r.top });
  };
  draggable(menu, {
    moved: (to) => { spot = to; },
    home: () => place(true),
  });
  window.addEventListener('resize', () => { if (!menu.hidden) place(); });
  return place;
}
