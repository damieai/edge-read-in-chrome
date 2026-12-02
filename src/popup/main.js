// The little popup under the toolbar button that says why the current page can't be read.
import { UNAVAILABLE } from '../shared/unavailable.js';

const why = new URLSearchParams(location.search).get('why');
document.getElementById('why').textContent = UNAVAILABLE[why] ?? UNAVAILABLE.other;
