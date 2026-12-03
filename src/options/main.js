// The settings page. Everything here is also (or only) reachable while reading, from the "more"
// panel of the toolbar; this page is for changing things without having to start reading first,
// and for what does not belong in a toolbar: the remembered reading positions.
import { MAX_RATE, MIN_RATE } from '../shared/constants.js';
import { t, translatePage } from '../shared/i18n.js';
import { clearAllPositions, countPositions } from '../shared/positions.js';
import { HIGHLIGHT_COLORS, HIGHLIGHT_MODES, loadSettings, saveSettings } from '../shared/settings.js';

const $ = (id) => document.getElementById(id);
const CHECKS = ['autoScroll', 'autoLang', 'cleanText', 'readCode', 'rememberPosition'];
const COLOR_KEYS = { yellow: 'colorYellow', green: 'colorGreen', blue: 'colorBlue', pink: 'colorPink' };
const MODE_KEYS = { both: 'modeBoth', sentence: 'modeSentence', word: 'modeWord', off: 'off' };

translatePage();

/** A row of radio buttons for the setting `key`. */
function choices(key, values, label) {
  $(key).replaceChildren(...values.map((value) => {
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: key, value });
    input.addEventListener('change', () => saveSettings({ [key]: value }));
    const item = document.createElement('label');
    item.append(input, ...label(value));
    return item;
  }));
}
choices('hlColor', HIGHLIGHT_COLORS, (color) => [Object.assign(document.createElement('span'), { className: `dot ${color}` }), t(COLOR_KEYS[color])]);
choices('hlMode', HIGHLIGHT_MODES, (mode) => [t(MODE_KEYS[mode])]);

for (const key of CHECKS) $(key).addEventListener('change', (ev) => saveSettings({ [key]: ev.target.checked }));

const rate = $('rate'), volume = $('volume');
rate.min = String(MIN_RATE);
rate.max = String(MAX_RATE);
const showSliders = () => {
  $('rateValue').textContent = `${Number(rate.value).toFixed(1)}×`;
  $('volumeValue').textContent = `${volume.value}%`;
};
rate.addEventListener('input', showSliders);
volume.addEventListener('input', showSliders);
rate.addEventListener('change', () => saveSettings({ rate: Number(rate.value) }));
volume.addEventListener('change', () => saveSettings({ volume: Number(volume.value) / 100 }));

async function showSettings() {
  const s = await loadSettings();
  for (const key of CHECKS) $(key).checked = !!s[key];
  for (const key of ['hlColor', 'hlMode']) for (const input of $(key).querySelectorAll('input')) input.checked = input.value === s[key];
  if (!rate.matches(':active')) rate.value = String(s.rate);
  if (!volume.matches(':active')) volume.value = String(Math.round(s.volume * 100));
  showSliders();
}

async function showPositions() {
  const count = await countPositions();
  $('positionsCount').textContent = count ? t('positionsCount', count) : t('positionsNone');
  $('clearPositions').disabled = !count;
}
$('clearPositions').addEventListener('click', async () => {
  await clearAllPositions();
  showPositions();
});

// The shortcuts as Chrome really has them (they can be changed, and differ on a Mac).
async function showShortcuts() {
  const commands = await chrome.commands.getAll();
  $('shortcuts').replaceChildren(...commands.filter((c) => c.name !== '_execute_action').map((c) => {
    const row = document.createElement('tr');
    const name = document.createElement('td'), key = document.createElement('td');
    name.textContent = c.description;
    if (c.shortcut) key.append(Object.assign(document.createElement('kbd'), { textContent: c.shortcut }));
    else key.append(Object.assign(document.createElement('span'), { className: 'muted', textContent: t('unset') }));
    row.append(name, key);
    return row;
  }));
}
// (a page can't link to chrome:// addresses; the extension may open them)
$('changeShortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) showSettings();
  if (changes.positions) showPositions();
});
// Coming back from the shortcuts page: show what was changed there.
document.addEventListener('visibilitychange', () => { if (!document.hidden) showShortcuts(); });

showSettings();
showPositions();
showShortcuts();
