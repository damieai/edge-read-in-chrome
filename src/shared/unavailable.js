// Why a page can't be read aloud, in words for the user.
export const UNAVAILABLE = {
  internal: '浏览器的内部页面不允许扩展访问。',
  store: 'Chrome 应用商店不允许扩展访问。',
  file: '要朗读本地文件，请先在 chrome://extensions 里本扩展的“详情”中打开“允许访问文件网址”，然后刷新页面。',
  pdf: 'Chrome 自带的 PDF 查看器不向扩展开放文字，所以 PDF 读不了。',
  other: '扩展没能进入这个页面。刷新页面后再试一次。',
};

/** Picks the reason from the address of the tab (unknown for pages the extension may not even see). */
export function whyUnavailable(url) {
  if (!url || /^(chrome|edge|about|devtools|view-source|chrome-extension|chrome-untrusted|chrome-search):/i.test(url)) return 'internal';
  if (/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) return 'store';
  if (/^file:/i.test(url)) return /\.pdf$/i.test(url) ? 'pdf' : 'file';
  if (/\.pdf($|[?#])/i.test(url)) return 'pdf';
  return 'other';
}
