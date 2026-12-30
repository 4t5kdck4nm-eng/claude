// Převod mezi obsahem editoru (nebo vloženým HTML) a jednoduchými bloky:
// {t:'p'|'h2'|'h3', text}  {t:'ul'|'ol', items:[…]}  {t:'photo', id, size}
const HEAD = { H1: 'h2', H2: 'h2', H3: 'h3', H4: 'h3', H5: 'h3', H6: 'h3' };
const BLOCK = new Set('P DIV SECTION ARTICLE HEADER FOOTER MAIN BLOCKQUOTE PRE TABLE TBODY THEAD TR TD TH LI DL DT DD HR FIGCAPTION'.split(' '));
const SKIP = new Set('SCRIPT STYLE META TITLE LINK NOSCRIPT TEMPLATE BUTTON'.split(' '));

export function readBlocks(root) {
  const out = [];
  let buf = '', skippedImages = 0;
  const flush = ctx => {
    const text = buf.replace(/[ \u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
    buf = '';
    if (!text) return;
    if (ctx.list) ctx.list.items.push(text);
    else out.push({ t: ctx.t, text });
  };
  const walk = (node, ctx) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) { buf += n.data.replace(/[ \t\r\n]+/g, ' '); continue; }
      if (n.nodeType !== 1 || SKIP.has(n.tagName)) continue;
      const tag = n.tagName;
      if (tag === 'BR') buf += '\n';
      else if (n.dataset?.photo) { flush(ctx); out.push({ t: 'photo', id: n.dataset.photo, size: n.dataset.size }); }
      else if (tag === 'IMG') skippedImages++;
      else if (tag === 'UL' || tag === 'OL') {
        flush(ctx);
        let list = ctx.list;
        if (!list) out.push(list = { t: tag.toLowerCase(), items: [] });
        walk(n, { list }); flush({ list });
      } else if (HEAD[tag]) {
        flush(ctx);
        const h = ctx.list ? ctx : { t: HEAD[tag] };
        walk(n, h); flush(h);
      } else if (BLOCK.has(tag)) { flush(ctx); walk(n, ctx); flush(ctx); }
      else walk(n, ctx);
    }
  };
  walk(root, { t: 'p' }); flush({ t: 'p' });
  const blocks = out.filter(b => !b.items || b.items.length);
  return { blocks, skippedImages };
}

export const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const lines = s => esc(s).replace(/\n/g, '<br>');

export function textHtml(b) {
  if (b.items) return `<${b.t}>${b.items.map(i => `<li>${lines(i)}</li>`).join('')}</${b.t}>`;
  return `<${b.t}>${lines(b.text)}</${b.t}>`;
}

// Délka delší strany v bodech, stejně jako Malé, Střední a Velké v Bloggeru.
export const SIDE = { s: 320, m: 400, l: 640 };

export function postHtml(blocks, photos, title) {
  return blocks.map(b => {
    if (b.t === 'photo') {
      const p = photos.get(b.id), k = Math.min(1, SIDE[b.size] / Math.max(p.w, p.h)), w = Math.round(p.w * k), h = Math.round(p.h * k);
      return `<div class="separator" style="clear: both; text-align: center; margin: 1em 0;"><a href="${esc(p.url)}"><img src="${esc(p.url)}" alt="${esc(title)}" width="${w}" height="${h}" border="0" style="max-width: 100%; height: auto;" /></a></div>`;
    }
    const html = textHtml(b);
    return /^h/.test(b.t) ? html.replace(/^<h\d/, '$& style="font-weight: bold;"') : html;
  }).join('\n');
}
