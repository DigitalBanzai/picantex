// Testi della pagina che tiene aperta la finestra di cattura (vedi capture-window.js)
import './vanish-page.js';
import { loadLanguage, localizePage } from './i18n.js';

await loadLanguage();
localizePage();
