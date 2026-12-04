// Markdown minimo e sicuro (escape prima di tutto, virgolette comprese: nessun attributo si può "chiudere").
// md(testo) per le chat; md(testo, { doc: true, base }) per i documenti nel pannello anteprime
// (titoli a tutti i livelli e immagini relative caricate dalla cartella del task).
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function inline(s, opts = {}) {
  if (opts.base !== undefined && opts.base !== null) {
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, src) => {
      const url = /^(https?:|data:image\/)/.test(src) ? src : /^[\w./%-]+$/.test(src) && !src.includes('..') ? opts.base + src.replace(/^\.\//, '') : null;
      return url ? `<img src="${url}" alt="${alt}">` : alt;
    });
  }
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/(^|\W)_([^_\s][^_]*)_(?=\W|$)/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

const isRow = (l) => l.includes('|') && /\S/.test(l.replace(/\|/g, ''));
const isSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l || '');
const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());

export function md(src = '', opts = {}) {
  const out = [];
  const parts = esc(src).split(/```/);
  parts.forEach((part, idx) => {
    if (idx % 2 === 1) {
      const lang = (part.match(/^([\w+#.-]*)\n/) || [, ''])[1].toLowerCase();
      out.push(`<pre${lang ? ` data-lang="${lang}"` : ''}><code>${part.replace(/^[\w+#.-]*\n/, '')}</code></pre>`);
      return;
    }
    let list = null;
    const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
    let para = [];
    const flush = () => { if (para.length) { out.push(`<p>${inline(para.join('<br>'), opts)}</p>`); para = []; } };
    let quote = [];
    const flushQuote = () => { if (quote.length) { out.push(`<blockquote>${inline(quote.join('<br>'), opts)}</blockquote>`); quote = []; } };
    const lines = part.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trimEnd();
      let m;
      if (!line.trim()) { flush(); close(); flushQuote(); continue; }
      if ((m = line.match(/^&gt;\s?(.*)/))) { flush(); close(); quote.push(m[1]); continue; }
      flushQuote();
      if (isRow(line) && isSep(lines[i + 1])) {                     // tabella: intestazione, separatore, righe
        flush(); close();
        const head = cells(line); i++;
        const rows = [];
        while (i + 1 < lines.length && isRow(lines[i + 1])) rows.push(cells(lines[++i]));
        out.push(`<div class="md-table"><table><thead><tr>${head.map(c => `<th>${inline(c, opts)}</th>`).join('')}</tr></thead><tbody>`
          + rows.map(r => `<tr>${head.map((_, k) => `<td>${inline(r[k] || '', opts)}</td>`).join('')}</tr>`).join('') + '</tbody></table></div>');
        continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); close(); out.push('<hr>'); continue; }
      if ((m = line.match(/^(#{1,6})\s+(.*)/))) {
        flush(); close();
        const h = opts.doc ? m[1].length : Math.min(m[1].length + 1, 4);
        out.push(`<h${h}>${inline(m[2], opts)}</h${h}>`); continue;
      }
      if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { flush(); if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1].replace(/^\[([ xX])\]\s+/, (_, x) => (x === ' ' ? '☐ ' : '☑ ')), opts)}</li>`); continue; }
      if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { flush(); if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1], opts)}</li>`); continue; }
      close();
      para.push(line);
    }
    flush(); close(); flushQuote();
  });
  return out.join('');
}

export const plain = (src = '') => src.replace(/[*_`#>]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
