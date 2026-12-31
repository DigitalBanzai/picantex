// Va importato per primo in ogni pagina di Picantex che contiene del lavoro. Quando Fantasma sta per cancellare tutto (vedi ghost.js),
// la pagina non salva più niente e si lascia chiudere senza chiedere conferma: la conferma è già stata data. Il pannello delle note, che
// una pagina non può chiudere, si ricarica.
let vanishing = false;
for (const type of ['beforeunload', 'pagehide']) {
  window.addEventListener(type, (e) => { if (vanishing) e.stopImmediatePropagation(); }, true);
}
new BroadcastChannel('vanish').onmessage = () => {
  vanishing = true;
  if (location.pathname === '/follow.html') location.reload();
};
