// «Salva modificabile» (Radu, 20/12/2026): il PNG o il PDF salvato porta dentro, oltre all'immagine con i segni che
// tutti vedono, l'immagine originale senza segni e l'elenco dei segni. Riaperto in Picantex, i segni si possono
// spostare, cambiare, togliere. Gli altri programmi mostrano l'immagine come sempre.
//
// ATTENZIONE, ed è detto all'utente prima di ogni salvataggio: sotto sfocature e coperture l'originale c'è ancora, e
// chi ha il file lo estrae con strumenti comuni. Con una password l'originale e i segni sono cifrati (AES-GCM con una
// chiave ricavata dalla password, PBKDF2 SHA-256, tutto con WebCrypto di Chrome): senza la password non li legge
// nessuno, nemmeno Picantex. La password non si conserva da nessuna parte.
//
// Il blocco, uguale per PNG e PDF:
//   MAGIC (16 byte) · lunghezza dell'intestazione (4 byte) · intestazione JSON · dati
// L'intestazione dice quanto sono lunghi i dati e se sono cifrati, e con che cosa. I dati (in chiaro, o cifrati) sono:
//   lunghezza della descrizione (4 byte) · descrizione JSON (segni, ritaglio, testo, provenienza) · PNG originale
// Nel PNG il blocco sta in un pezzo «ptED» prima della fine: privato, e da non copiare per chi modifica l'immagine
// (la quarta lettera maiuscola), così un programma che la cambia lo lascia cadere invece di tenere un originale
// ormai diverso. Nel PDF sta in un oggetto a sé, a cui rimanda il catalogo (vedi pdf.js), che i lettori non mostrano.

const MAGIC = new TextEncoder().encode('PICANTEX-EDIT-1\n');
const PNG_CHUNK = 'ptED';
const ITERATIONS = 310000; // PBKDF2 SHA-256, come consiglia OWASP
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const uint32 = (n) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const readUint32 = (bytes, at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function keyFrom(password, salt, iterations) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

// state: { base (la tela dell'originale), unit, crop, objects, text, meta }. password: '' per nessuna.
// Restituisce il blocco da mettere nel file.
export async function packEditable({ base, unit, crop, objects, text, links = [], meta }, password = '') {
  const png = base.convertToBlob ? await base.convertToBlob({ type: 'image/png' })
    : await new Promise((resolve) => base.toBlob(resolve, 'image/png'));
  const original = new Uint8Array(await png.arrayBuffer());
  const description = encoder.encode(JSON.stringify({
    unit, crop, objects, text, links, width: base.width, height: base.height,
    meta: { url: meta.url || '', title: meta.title || '', captured: meta.captured, ads: meta.ads, turned: meta.turned },
  }));
  let data = new Uint8Array(4 + description.length + original.length);
  data.set(uint32(description.length), 0);
  data.set(description, 4);
  data.set(original, 4 + description.length);
  const header = { format: 1, encrypted: null };
  if (password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await keyFrom(password, salt, ITERATIONS);
    data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
    header.encrypted = { kdf: 'PBKDF2-SHA256', iterations: ITERATIONS, salt: base64(salt), iv: base64(iv), cipher: 'AES-GCM-256' };
  }
  header.length = data.length;
  const head = encoder.encode(JSON.stringify(header));
  const block = new Uint8Array(MAGIC.length + 4 + head.length + data.length);
  block.set(MAGIC, 0);
  block.set(uint32(head.length), MAGIC.length);
  block.set(head, MAGIC.length + 4);
  block.set(data, MAGIC.length + 4 + head.length);
  return block;
}

// Il blocco dentro un PNG già fatto, prima della sua fine (IEND)
export async function embedInPng(blob, block) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const end = bytes.length - 12; // IEND: lunghezza (0), tipo, CRC
  const type = encoder.encode(PNG_CHUNK);
  const body = new Uint8Array(type.length + block.length);
  body.set(type, 0);
  body.set(block, type.length);
  const chunk = new Uint8Array(4 + body.length + 4);
  chunk.set(uint32(block.length), 0);
  chunk.set(body, 4);
  chunk.set(uint32(crc32(body)), 4 + body.length);
  return new Blob([bytes.slice(0, end), chunk, bytes.slice(end)], { type: blob.type });
}

let crcTable;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// L'ultimo punto del file in cui compare MAGIC, o -1
function lastMagic(bytes) {
  // lastIndexOf salta da un byte uguale all'altro: su un file di 100 MB un giro byte per byte prende più di un secondo
  let at = bytes.length - MAGIC.length;
  outer: while (at >= 0 && (at = bytes.lastIndexOf(MAGIC[0], at)) >= 0) {
    for (let i = 1; i < MAGIC.length; i++) {
      if (bytes[at + i] !== MAGIC[i]) {
        at--;
        continue outer;
      }
    }
    return at;
  }
  return -1;
}

// Un PDF cambiato da un altro programma dopo che Picantex l'ha salvato (un commento, una firma). Il blocco non ne sa niente, e aprendo
// quello le aggiunte sparirebbero: vale come un PDF qualsiasi. C'è chi aggiunge in coda, dopo la fine del file di prima, e chi riscrive
// tutto da capo (trovato da Brace): allora non comincia più come lo scrive Picantex, uguale dalla 1.13 (vedi imagesToPdf in pdf.js).
// Nei PNG ci pensa la lettera maiuscola del pezzo «ptED» (vedi sopra)
const AS_SAVED = /^%PDF-1\.4\n%.{4}\n1 0 obj\n<< \/Type \/Catalog \/Pages 2 0 R \/PicantexEditable \d+ 0 R >>\nendobj\n/;
const changedSince = (bytes, end) => !AS_SAVED.test(new TextDecoder('latin1').decode(bytes.subarray(0, 200)))
  || (decoder.decode(bytes.subarray(end)).match(/%%EOF/g) || []).length > 1;

// Il blocco di un file modificabile di Picantex: { header, data }, oppure null se il file non ne ha uno
export async function findEditable(blob) {
  if (!/png|pdf/i.test(blob.type || '') && !/\.(png|pdf)$/i.test(blob.name || '')) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const at = lastMagic(bytes);
  if (at < 0) return null;
  const headLength = readUint32(bytes, at + MAGIC.length);
  const start = at + MAGIC.length + 4;
  if (headLength > 4096 || start + headLength > bytes.length) return null;
  try {
    const header = JSON.parse(decoder.decode(bytes.subarray(start, start + headLength)));
    const from = start + headLength;
    if (header.format !== 1 || !Number.isInteger(header.length) || from + header.length > bytes.length) return null;
    if (bytes[0] === 0x25 && changedSince(bytes, from + header.length)) return null; // 0x25: «%PDF»
    return { header, data: bytes.slice(from, from + header.length) };
  } catch {
    return null;
  }
}

// Apre il blocco trovato: { description, original (Blob PNG) }. password: per un blocco cifrato.
// Una password sbagliata fa fallire con l'errore 'password'.
export async function openEditable({ header, data }, password = '') {
  let plain = data;
  if (header.encrypted) {
    const { salt, iv, iterations } = header.encrypted;
    try {
      const key = await keyFrom(password, fromBase64(salt), iterations);
      plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, key, data));
    } catch {
      throw new Error('password');
    }
  }
  const length = readUint32(plain, 0);
  const description = JSON.parse(decoder.decode(plain.subarray(4, 4 + length)));
  const original = new Blob([plain.subarray(4 + length)], { type: 'image/png' });
  return { description, original };
}
