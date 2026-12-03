// Finestra di cattura, con «Continua a lavorare mentre cattura» acceso nel menu dell'icona (spento di serie): durante
// una serie di schede, la scheda da catturare va in una finestra tutta sua, grande quanto quella da cui viene (così la
// pagina si dispone allo stesso modo), dietro di lei ma un po' sfasata, così se ne vede spuntare il bordo e si capisce
// che lì Picantex sta lavorando; poi la scheda torna al suo posto. Intanto la persona lavora nella sua finestra e può
// cambiare scheda: Chrome fotografa la scheda davanti *nella finestra di cattura*.
// Perché non piccola in un angolo: Chrome non accetta finestre per più di metà fuori dallo schermo, e una finestra più
// piccola cambierebbe la disposizione della pagina. Chrome non disegna le finestre ridotte a icona; su Windows e Mac
// forse nemmeno quelle del tutto coperte: da provare (su Linux le disegna).
// Per togliere la funzione: USE_CAPTURE_WINDOW = false (l'interruttore non ha più effetto).

export const USE_CAPTURE_WINDOW = true;

// Quanto la finestra di cattura è spostata rispetto a quella della persona: il bordo che spunta
const OFFSET = { x: 48, y: 36 };

// Chrome rifiuta di spostare o attivare schede mentre la persona ne trascina una sulla barra: si riprova un po' dopo
export async function retryTabs(action, tries = 20) {
  for (let i = 0; ; i++) {
    try {
      return await action();
    } catch (error) {
      if (i >= tries || !/cannot be edited right now|dragging/i.test(String(error?.message))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

// Apre la finestra di cattura dietro la finestra indicata, un po' sfasata. Restituisce { id } oppure null se non si può.
export async function openCaptureWindow(windowId) {
  if (!USE_CAPTURE_WINDOW) return null;
  const from = await chrome.windows.get(windowId).catch(() => null);
  if (!from) return null;
  const { width, height } = from;
  const left = from.left + OFFSET.x;
  const top = from.top + OFFSET.y;
  const created = await chrome.windows.create({
    url: chrome.runtime.getURL('capture-window.html'),
    type: 'normal', state: 'normal', focused: false, incognito: from.incognito,
    left, top, width, height,
  }).catch(() => null);
  if (!created) return null;
  // Alcuni gestori di finestre la mettono davanti lo stesso: la finestra della persona torna davanti
  chrome.windows.update(windowId, { focused: true }).catch(() => {});
  return { id: created.id, home: windowId };
}

// Porta la scheda nella finestra di cattura e la mette davanti. Restituisce dove stava, per rimettercela.
export async function moveIn(lane, tab) {
  const place = { windowId: tab.windowId, index: tab.index };
  await retryTabs(() => chrome.tabs.move(tab.id, { windowId: lane.id, index: -1 }));
  await retryTabs(() => chrome.tabs.update(tab.id, { active: true }));
  return place;
}

// Rimette la scheda dov'era (se la sua finestra c'è ancora; altrimenti nella prima finestra della persona)
export async function moveBack(tabId, place) {
  const home = await chrome.windows.get(place.windowId).catch(() => null);
  if (home) await retryTabs(() => chrome.tabs.move(tabId, { windowId: place.windowId, index: place.index })).catch(() => {});
}

export function closeCaptureWindow(lane) {
  return lane ? chrome.windows.remove(lane.id).catch(() => {}) : Promise.resolve();
}
