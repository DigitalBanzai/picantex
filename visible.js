// Che cosa si legge ancora in un'immagine con i suoi segni e il suo ritaglio: parole, link e pezzi di parola. Vale per
// l'immagine aperta nell'editor e per quelle della raccolta, che tengono l'originale e i segni a parte (vedi document.js).
// scene: { objects, crop } e, dove servono, { text, links }, con le posizioni nell'immagine originale.
import { boundsOf, hitTest, inRect } from './shapes.js';

export const centerOf = (word) => ({ x: word.x + word.w / 2, y: word.y + word.h / 2 });

// Dice se una parola non si legge più nell'immagine: coperta, sfocata, messa a mosaico, sotto un fumetto
// o un bollino, o cancellata con la gomma, anche solo in parte. Non va nei PDF e non si copia.
export function hiddenWords({ objects }) {
  const covers = boxesNear(objects.filter((o) => ['blur', 'pixel', 'cover', 'bubble', 'step'].includes(o.type)).map(boundsOf));
  const erasers = objects.filter((o) => o.eraser);
  return (word) => covers(word).length > 0
    || erasers.some((o) => hitTest(o, centerOf(word), Math.max(word.w, word.h) / 2));
}

// Un colore pieno: con uno trasparente ciò che c'è sotto si legge
const solid = (o) => !/^#[0-9a-f]{8}$/i.test(o.color || '') || /ff$/i.test(o.color);

// Dice se un fumetto o un bollino copre una parola: almeno il suo centro. Uno messo accanto, che la sfiora, non nasconde niente.
export function wordUnderNote({ text, objects }) {
  const notes = objects.filter((o) => ['bubble', 'step'].includes(o.type) && solid(o));
  return notes.length > 0 && text.some((word) => notes.some((o) => hitTest(o, centerOf(word), 0)));
}

// I riquadri che toccano un altro: divisi per fasce d'altezza, perché con «Applica a tutte» possono essere migliaia
export function boxesNear(boxes) {
  const ROW = 200;
  const rows = new Map();
  for (const box of boxes) {
    for (let n = Math.floor(box.y / ROW); n <= Math.floor((box.y + box.h) / ROW); n++) {
      if (!rows.has(n)) rows.set(n, []);
      rows.get(n).push(box);
    }
  }
  return (word) => {
    const near = new Set();
    for (let n = Math.floor(word.y / ROW); n <= Math.floor((word.y + word.h) / ROW); n++) {
      for (const box of rows.get(n) || []) {
        if (box.x < word.x + word.w && word.x < box.x + box.w && box.y < word.y + word.h && word.y < box.y + box.h) near.add(box);
      }
    }
    return [...near];
  };
}

// Per la ricerca vale il contrario: chi nasconde un nome deve trovare ogni parola di cui si legge ancora un pezzo
// (Pepe e Favilla, 29/12/2026). Dà, per una parola: 'seen' se un pezzo si legge, 'hidden' se è nascosta tutta, 'out' se è
// fuori dal ritaglio. Si guardano molti punti della parola: così vale anche per più coperture vicine e per la gomma.
export function lookOf({ objects, crop }) {
  const covers = boxesNear(objects.filter((o) => ['blur', 'pixel'].includes(o.type) || (['cover', 'bubble', 'step'].includes(o.type) && solid(o))).map((o) => {
    const box = boundsOf(o);
    const round = o.type === 'step' ? box.h * 0.15 : 0; // un bollino è tondo: contano i punti ben dentro
    return { x: box.x + round, y: box.y + round, w: box.w - round * 2, h: box.h - round * 2 };
  }));
  const erasers = objects.filter((o) => o.eraser);
  return (word) => {
    // Il riquadro di una parola è un po' più alto delle sue lettere
    const left = word.x + Math.min(1.5, word.w * 0.03);
    const top = word.y + word.h * 0.15;
    const wide = word.x + word.w - Math.min(1.5, word.w * 0.03) - left;
    const high = word.h * 0.7;
    const across = Math.max(1, Math.ceil((wide / Math.max(1, word.h)) * 8));
    const near = covers(word);
    const wiped = erasers.filter((o) => hitTest(o, centerOf(word), Math.max(word.w, word.h) / 2));
    let inside = false;
    for (let i = 0; i <= across; i++) {
      for (let j = 0; j <= 8; j++) {
        const p = { x: left + (wide * i) / across, y: top + (high * j) / 8 };
        if (!inRect(p, crop)) continue;
        inside = true;
        if (!near.some((box) => inRect(p, box)) && !wiped.some((o) => hitTest(o, p, 0))) return 'seen';
      }
    }
    return inside ? 'hidden' : 'out';
  };
}

// I link che si vedono ancora nell'immagine ritagliata, con la posizione nell'immagine. Un link toccato da una
// sfocatura, una copertura, un fumetto, un bollino o la gomma resta fuori, dal PDF e dall'elenco: il suo indirizzo
// direbbe ciò che si è voluto nascondere.
export function visibleLinks({ links, objects, crop }) {
  const hidden = hiddenWords({ objects });
  return links
    .filter((link) => inRect(centerOf(link), crop) && !hidden(link))
    .map((link) => ({ ...link, x: link.x - crop.x, y: link.y - crop.y }));
}

// Parole della pagina che si leggono ancora nell'immagine ritagliata, con la posizione nell'immagine:
// vanno nei PDF come testo invisibile, da cercare e copiare (vedi hiddenWords per ciò che resta fuori)
export function visibleWords({ text, objects, crop }) {
  const hidden = hiddenWords({ objects });
  return text
    .filter((word) => inRect(centerOf(word), crop) && !hidden(word))
    .map((word) => ({ ...word, x: word.x - crop.x, y: word.y - crop.y }));
}
