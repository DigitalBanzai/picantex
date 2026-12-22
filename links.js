// I link nei PDF (Radu, 20/12/2026): i link della pagina catturata restano cliccabili nel PDF, anche gli indirizzi
// email, e a richiesta in fondo al PDF c'è l'elenco di tutti, con il testo e l'indirizzo completo, da leggere e
// stampare (per le ricerche legali l'indirizzo intero conta: Berkeley Protocol, SWGDE, Bluebook). Le due scelte sono
// nella tendina del formato, sotto PDF (vedi editor.js); qui ciò che serve all'editor, alla raccolta e al riepilogo.
import { t } from './i18n.js';

// «Link cliccabili» acceso di serie, «Elenco dei link in fondo» spento: comodità dell'interfaccia, in questa pagina
export const linksOn = () => localStorage.getItem('pdfLinks') !== 'off';
export const linkListOn = () => localStorage.getItem('pdfLinkList') === 'on';

// I link di una cattura salvata, in pixel dell'immagine (come le parole: vedi wordsOf in batch.js)
export function linksOf(capture) {
  const { scale = 1, links } = capture.text || {};
  if (!Array.isArray(links)) return [];
  return links.map((link) => ({ href: link.href, t: link.t, x: link.x * scale, y: link.y * scale, w: link.w * scale, h: link.h * scale }));
}

// Lo stesso link (stesso indirizzo e stesso testo) compare una volta sola nell'elenco, anche se va a capo o si ripete
function unique(links) {
  const seen = new Set();
  return links.filter((link) => {
    const key = `${link.href}\n${link.t || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const WIDTH = 1240; // pixel: la larghezza di un foglio A4 a circa 150 punti per pollice
const PIXELS_PER_POINT = WIDTH / 595.28;
const MARGIN = 90;
const MAX_HEIGHT = 16000; // ogni immagine dell'elenco resta ben dentro i limiti di una pagina PDF
const FONT = 'Arial, Helvetica, sans-serif';
const STYLES = {
  title: { font: `bold 38px ${FONT}`, size: 38, color: '#111111', after: 16 },
  intro: { font: `22px ${FONT}`, size: 22, color: '#555555', after: 30 },
  group: { font: `bold 27px ${FONT}`, size: 27, color: '#111111', after: 10, before: 18 },
  text: { font: `24px ${FONT}`, size: 24, color: '#111111', after: 2 },
  url: { font: `22px ${FONT}`, size: 22, color: '#1a4fd6', after: 18 },
};

// Va a capo fra le parole; una parola più lunga della riga si spezza dove serve
function wrapWords(ctx, text, width) {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const tried = line ? `${line} ${word}` : word;
    if (ctx.measureText(tried).width <= width) {
      line = tried;
      continue;
    }
    if (line) lines.push(line);
    if (ctx.measureText(word).width <= width) {
      line = word;
      continue;
    }
    const pieces = wrapChars(ctx, word, width);
    lines.push(...pieces.slice(0, -1));
    line = pieces.at(-1);
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

// Un indirizzo va a capo dove serve, senza perdere nemmeno un carattere
function wrapChars(ctx, text, width) {
  const lines = [];
  let line = '';
  for (const char of text) {
    if (line && ctx.measureText(line + char).width > width) {
      lines.push(line);
      line = '';
    }
    line += char;
  }
  if (line) lines.push(line);
  return lines;
}

// Le pagine dell'elenco: groups [{ label, links }] (label vuota se c'è un'immagine sola). Restituisce le immagini da
// mettere in fondo al PDF, con il loro testo cercabile e, se clickable, gli indirizzi cliccabili.
export function linkListImages(groups, clickable) {
  const kept = groups.map((group) => ({ ...group, links: unique(group.links || []) })).filter((group) => group.links.length);
  if (!kept.length) return [];
  const measure = document.createElement('canvas').getContext('2d');
  const room = WIDTH - MARGIN * 2;
  // Le righe, in ordine: { style, text, href (per le righe di un indirizzo), indent }
  const lines = [];
  const add = (style, texts, extra = {}) => {
    texts.forEach((text, index) => lines.push({ style, text, ...extra, last: index === texts.length - 1, first: index === 0 }));
  };
  measure.font = STYLES.title.font;
  add('title', wrapWords(measure, t('linkListTitle'), room));
  measure.font = STYLES.intro.font;
  add('intro', wrapWords(measure, t('linkListIntro'), room));
  let number = 0;
  for (const group of kept) {
    if (group.label) {
      measure.font = STYLES.group.font;
      add('group', wrapWords(measure, group.label, room));
    }
    for (const link of group.links) {
      number += 1;
      const indent = 46;
      measure.font = STYLES.text.font;
      add('text', wrapWords(measure, `${number}. ${link.t || t('linkListNoText')}`, room));
      measure.font = STYLES.url.font;
      add('url', wrapChars(measure, link.href, room - indent), { href: link.href, indent });
    }
  }

  // Le righe nelle immagini, ognuna non più alta di MAX_HEIGHT
  const heightOf = (line) => {
    const style = STYLES[line.style];
    return Math.round(style.size * 1.35) + (line.last ? style.after : 0) + (line.first && style.before ? style.before : 0);
  };
  const sheets = [[]];
  let used = MARGIN;
  for (const line of lines) {
    const height = heightOf(line);
    if (used + height > MAX_HEIGHT - MARGIN && sheets.at(-1).length) {
      sheets.push([]);
      used = MARGIN;
    }
    sheets.at(-1).push(line);
    used += height;
  }

  return sheets.map((sheetLines) => {
    const height = MARGIN * 2 + sheetLines.reduce((sum, line) => sum + heightOf(line), 0);
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = height;
    // Il PDF ne rilegge i pixel a strisce (vedi compressRows in pdf.js): Chrome vuole saperlo quando la tela nasce
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, WIDTH, height);
    ctx.textBaseline = 'top';
    const words = [];
    const links = [];
    let y = MARGIN;
    for (const line of sheetLines) {
      const style = STYLES[line.style];
      if (line.first && style.before) y += style.before;
      const x = MARGIN + (line.indent || 0);
      ctx.font = style.font;
      ctx.fillStyle = style.color;
      ctx.fillText(line.text, x, y);
      const width = ctx.measureText(line.text).width;
      const lineHeight = Math.round(style.size * 1.35);
      if (line.text) words.push({ t: line.text, s: '\n', x, y, w: width, h: style.size * 1.15 });
      if (line.href && clickable) links.push({ href: line.href, x, y, w: width, h: lineHeight });
      y += lineHeight + (line.last ? style.after : 0);
    }
    return { canvas, pixelsPerPoint: PIXELS_PER_POINT, words, links };
  });
}
