// The little popup under the toolbar button that says why the current page can't be read.
import { translatePage } from '../shared/i18n.js';
import { unavailableText } from '../shared/unavailable.js';

translatePage();
document.getElementById('why').textContent = unavailableText(new URLSearchParams(location.search).get('why'));
