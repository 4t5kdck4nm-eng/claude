// Převod PDF -> řádky -> bloky -> Markdown / prostý text.
import * as pdfjs from './pdf.js';
import { recognize, makeCanvas, imageToCanvas, scaleFor } from './ocr.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.js', import.meta.url).href;

// Znakové mapy pro čínské, japonské a korejské PDF; čtou se, jen když jsou potřeba.
let cmaps;
class CMapReaderFactory {
  async fetch({ name }) {
    cmaps ??= fetch(new URL('./cmaps.json', import.meta.url)).then(r => r.json());
    const b64 = (await cmaps)[name];
    if (!b64) throw new Error('Neznámá znaková mapa ' + name);
    return { cMapData: Uint8Array.from(atob(b64), c => c.charCodeAt(0)), isCompressed: true };
  }
}

/* ---------- čtení PDF ---------- */

const chars = lines => lines.reduce((n, l) => n + l.text.length, 0);
const { OPS } = pdfjs;
const IMAGE_OPS = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
  OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat, OPS.paintInlineImageXObjectGroup]);

// ocr = { lang, active(): bool, onProgress(strana, celkem, podíl) }
export async function readPdf(data, { onProgress, onPassword, ocr }) {
  const task = pdfjs.getDocument({
    data, CMapReaderFactory, useWorkerFetch: false, isEvalSupported: false,
    disableFontFace: true, verbosity: 0,
  });
  let cancelled = false;
  task.onPassword = async (update, reason) => {
    const pw = await onPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
    if (pw === null) { cancelled = true; task.destroy(); } else update(pw);
  };
  try {
    const doc = await task.promise;
    const fonts = new Map(), pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const view = page.getViewport({ scale: 1 });
      const { items } = await page.getTextContent();
      // Názvy písem (tučné, kurzíva) jsou dostupné až po zpracování stránky.
      const unknown = new Set(items.filter(i => i.str?.trim() && !fonts.has(i.fontName)).map(i => i.fontName));
      if (unknown.size) {
        try { await page.getOperatorList(); } catch { /* text máme, chybí jen styl */ }
        for (const f of unknown) {
          const o = page.commonObjs.has(f) ? page.commonObjs.get(f) : {};
          const name = o.name || '';
          fonts.set(f, {
            b: !!(o.bold || o.black) || /bold|black|heavy|semibold|demi|[-,]bd/i.test(name),
            i: !!o.italic || /italic|oblique|[-,]it$/i.test(name),
          });
        }
      }
      const out = { n, width: view.width, height: view.height, lines: toLines(items, view, fonts) };
      pages.push(out);
      // Sken mívá i krátkou textovou vrstvu (razítko skeneru), proto nestačí testovat prázdnou stránku.
      if (chars(out.lines) < 100 && ocr.active()) {
        const { fnArray } = await page.getOperatorList();
        if (fnArray.some(f => IMAGE_OPS.has(f)) || (!out.lines.length && fnArray.length)) {
          ocr.onProgress(n, doc.numPages, 0);
          const scale = scaleFor(view.width, view.height, 300 / 72);
          const { canvas, ctx } = makeCanvas(view.width * scale, view.height * scale);
          // Režim tisku nečeká na překreslení obrazovky, takže běží i na pozadí.
          await page.render({ canvasContext: ctx, viewport: page.getViewport({ scale }), intent: 'print' }).promise;
          const found = finish(await recognize(canvas, scale, ocr.lang, p => ocr.onProgress(n, doc.numPages, p)));
          if (chars(found) > chars(out.lines) * 1.5) { out.lines = found; out.ocr = true; }
        }
      }
      page.cleanup();
      onProgress(n, doc.numPages);
    }
    return evenSizes(pages);
  } catch (e) {
    if (cancelled) e = Object.assign(new Error('Heslo nebylo zadáno.'), { cancelled });
    throw e;
  } finally { task.destroy(); }
}

export async function readImages(files, ocr) {
  const pages = [];
  for (const [i, file] of files.entries()) {
    const n = i + 1, page = { n, width: 595, height: 842, lines: [] };
    pages.push(page);
    if (!ocr.active()) continue;
    ocr.onProgress(n, files.length, 0);
    const canvas = await imageToCanvas(file), scale = canvas.width / page.width;
    page.height = canvas.height / scale;
    page.lines = finish(await recognize(canvas, scale, ocr.lang, p => ocr.onProgress(n, files.length, p)));
    page.ocr = page.lines.length > 0;
  }
  return evenSizes(pages);
}

// Výška písma změřená z obrazu kolísá; bez srovnání by vznikaly falešné nadpisy a odstavce.
function evenSizes(pages) {
  const lines = pages.flatMap(p => p.lines).filter(l => l.ocr);
  const base = median(lines.flatMap(l => Array(Math.ceil(l.text.length / 10)).fill(l.size)));
  for (const l of lines) {
    const r = l.size / base;
    l.size = base * (r > 0.78 && r < 1.25 ? 1 : Math.round(r * 4) / 4 || 0.25);
  }
  return pages;
}

const ACCENT = { 'ˇ': '\u030c', '´': '\u0301', '˚': '\u030a' };
const clean = s => s
  .replace(/\u00ad(?=.)/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u200b\ufeff]/g, '')
  .replace(/[\u00a0\u2000-\u200a\u202f]/g, ' ')
  // Starší PDF z TeXu ukládají háčky a čárky zvlášť před písmeno.
  .replace(/ˇ([cdenrstzlCDENRSTZL])|´([aeiouylrAEIOUYLR])|˚([uU])/g,
    m => (m[1] + ACCENT[m[0]]).normalize('NFC'))
  .normalize('NFC');

function toLines(items, view, fonts) {
  const lines = [];
  let line = null, prev = null, eol = false;
  for (const it of items) {
    if (it.str === undefined) continue;
    if (!it.str.trim()) {
      if (it.str && line && !it.hasEOL) line.space = true;
      eol ||= it.hasEOL;
      continue;
    }
    const m = pdfjs.Util.transform(view.transform, it.transform);
    const size = Math.hypot(m[2], m[3]) || 1;
    const flat = Math.abs(m[1]) < 0.1 * size && m[0] > 0;
    const x = m[4], y = m[5], w = it.width, rtl = it.dir === 'rtl';
    const font = fonts.get(it.fontName) || {};

    // Falešné tučné písmo: stejný text nakreslený dvakrát přes sebe.
    if (prev && prev.str === it.str && Math.abs(prev.x - x) < size * 0.2 && Math.abs(prev.y - y) < size * 0.2) {
      eol ||= it.hasEOL; continue;
    }
    const big = line ? Math.max(size, line.size) : size;
    // Jeden vizuální řádek může být rozsekaný (tabulky), proto rozhoduje poloha, ne konec řádku.
    const same = line && flat && line.flat && Math.abs(y - line.y) < big * 0.45
      && (rtl ? !eol : x > line.x1 - big);
    if (!same) {
      line = { y, size, flat, x0: x, x1: x, n: 0, cells: [{ x0: x, x1: x, runs: [] }] };
      lines.push(line);
    } else if (!rtl) {
      const gap = x - line.x1;
      if (gap > big * 1.3) line.cells.push({ x0: x, x1: x, runs: [] });
      else if (gap > big * 0.17 || line.space) addRun(line.cells.at(-1).runs, ' ', null);
    } else if (line.space) addRun(line.cells.at(-1).runs, ' ', null);
    line.space = false;
    const cell = line.cells.at(-1);
    addRun(cell.runs, it.str, font);
    const n = it.str.trim().length;
    if (n > line.n) { line.n = n; line.size = size; if (Math.abs(size - big) < 0.1) line.y = y; }
    cell.x0 = Math.min(cell.x0, x); cell.x1 = Math.max(cell.x1, x + w);
    line.x0 = Math.min(line.x0, x); line.x1 = Math.max(line.x1, x + w);
    prev = { str: it.str, x, y };
    eol = it.hasEOL;
  }
  return finish(lines);
}

function finish(lines) {
  for (const l of lines) {
    for (const c of l.cells) { c.runs.forEach(r => r.t = clean(r.t)); c.text = plain(c.runs); }
    // Odrážka nebo číslo odsazené od textu není samostatná buňka tabulky.
    if (l.cells.length > 1 && (BULLET.test(l.cells[0].text + ' ') || DASH.test(l.cells[0].text + ' ')
      || /^(\d{1,3}(\.\d{1,3})*[.)]?|[a-z]\))$/i.test(l.cells[0].text) && l.cells.length === 2)) {
      const [a, b] = l.cells;
      l.marker = l.cells;
      l.cells = [{ x0: a.x0, x1: b.x1, text: a.text + ' ' + b.text,
        runs: [...a.runs, { t: ' ' }, ...b.runs] }, ...l.cells.slice(2)];
    }
    l.text = l.cells.map(c => c.text).join(' ');
  }
  return lines.filter(l => l.text);
}

function addRun(runs, t, f) {
  const last = runs.at(-1);
  if (last && (!f || (last.b === !!f.b && last.i === !!f.i))) last.t += t;
  else runs.push({ t, b: !!f?.b, i: !!f?.i });
}
const plain = runs => runs.map(r => r.t).join('').replace(/\s+/g, ' ').trim();

/* ---------- řádky -> bloky ---------- */

const BULLET = /^([•●▪■◦○‣∙·➢➤✓\uf0b7\uf0a7\uf0d8\uf0fc]\s+)+/;
const DASH = /^[-–—*]\s+/;
const NUM = /^(\d{1,3})[.)]\s+/;
const ENDS = /[.!?…:;]["“”»)\]]*$/;

const median = a => a.length ? [...a].sort((p, q) => p - q)[a.length >> 1] : 0;

function bodySize(pages) {
  const h = new Map();
  for (const p of pages) for (const l of p.lines) {
    const k = Math.round(l.size * 2) / 2;
    h.set(k, (h.get(k) || 0) + l.text.length);
  }
  return [...h].sort((a, b) => b[1] - a[1])[0]?.[0] || 10;
}

// Opakovaná záhlaví, zápatí a čísla stránek poblíž okrajů.
function findRunning(pages) {
  const drop = new Set(), seen = new Map();
  if (pages.length < 3) return drop;
  for (const p of pages) for (const l of p.lines) {
    const zone = l.y < p.height * 0.1 ? 'h' : l.y > p.height * 0.91 ? 'z' : '';
    if (!zone) continue;
    const text = l.text.replace(/\d+/g, '#').toLowerCase();
    const key = zone + (text.replace(/[^\p{L}#]/gu, '') || text);   // mezery a tečky OCR kolísají
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push([p.n, l]);
  }
  for (const hits of seen.values()) {
    // Polovina stránek: záhlaví se často liší na sudých a lichých.
    if (new Set(hits.map(h => h[0])).size >= Math.max(3, pages.length * 0.4)) hits.forEach(h => drop.add(h[1]));
  }
  return drop;
}

function tableAt(lines, i) {
  const first = lines[i], k = first.cells.length;
  if (k < 2) return 0;
  const tol = first.size * 1.2;
  const fits = (a, b) => a.cells.every((c, j) => {
    const d = b.cells[j];
    return Math.abs(c.x0 - d.x0) < tol || Math.abs(c.x1 - d.x1) < tol
      || Math.abs(c.x0 + c.x1 - d.x0 - d.x1) / 2 < tol;
  });
  let j = i + 1;
  while (j < lines.length && lines[j].cells.length === k && fits(lines[j - 1], lines[j])
    && lines[j].y > lines[j - 1].y && lines[j].y - lines[j - 1].y < first.size * 4) j++;
  return j - i >= 2 ? j - i : 0;
}

function toBlocks(page, lines, body) {
  const gaps = [];
  for (let i = 1; i < lines.length; i++) {
    const d = lines[i].y - lines[i - 1].y;
    if (d > 0 && d < lines[i].size * 2.2 && Math.abs(lines[i].size - lines[i - 1].size) < 0.6) gaps.push(d / lines[i].size);
  }
  const lead = median(gaps) || 1.2;
  const right = l => Math.max(...lines.filter(o => Math.abs(o.x0 - l.x0) < l.size * 3
    && Math.abs(o.size - l.size) < 0.6).map(o => o.x1));

  const blocks = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const rows = tableAt(lines, i);
    if (rows) {
      blocks.push({ type: 'table', page: page.n, size: lines[i].size,
        rows: lines.slice(i, i + rows).map(l => l.cells.map(c => c.runs)) });
      i += rows - 1; cur = null; continue;
    }
    const l = lines[i], p = cur?.lines.at(-1);
    let brk = !p;
    if (p) {
      const dy = l.y - p.y, em = l.size;
      const newCol = dy <= 0 || dy > page.height * 0.3;
      if (Math.abs(l.size - p.size) > body * 0.08 || l.flat !== p.flat) brk = true;
      else if (newCol) brk = ENDS.test(p.text) || !/^\p{Ll}/u.test(l.text);
      else if (dy > em * lead * 1.28) brk = true;
      else {
        const word = (l.x1 - l.x0) * (l.text.split(' ')[0].length / l.text.length);
        const room = right(p) - p.x1;
        if (room > em * 2 && room > word + em) brk = true;             // další slovo by se vešlo
        else if (cur.list) brk = l.x0 < p.x0 - em * 0.5 || (cur.lines.length > 1 && l.x0 < p.x0 - em * 0.3);
        else if (l.x0 > p.x0 + em * 0.7 && l.x0 < p.x0 + em * 5 && ENDS.test(p.text)) brk = true; // odsazený odstavec
        else if (cur.lines.length > 0 && allBold(p) !== allBold(l) && cur.lines.every(allBold) && p.text.length < 90 && room > em) brk = true;
      }
    }
    // Seznamy. „25. prosince" uprostřed odstavce seznam není, proto se číslo kontroluje.
    const prevBlock = brk ? blocks.at(-1) : cur;
    let list = null;
    const num = l.text.match(NUM);
    if (BULLET.test(l.text)) list = { kind: 'b' };
    else if (DASH.test(l.text) && (brk || cur?.list?.kind === 'b')) list = { kind: 'b' };
    else if (num) {
      const v = +num[1], last = lastNum(blocks);
      if ((v === 1 && (brk || ENDS.test(p.text))) || v === last + 1 && (brk || prevBlock?.list)) list = { kind: 'n', v };
    }
    if (brk || list) { cur = { type: 'p', page: page.n, size: l.size, x0: l.x0, list, lines: [l] }; blocks.push(cur); }
    else cur.lines.push(l);
  }
  return blocks;
}
const lastNum = blocks => { for (let i = blocks.length; i--;) if (blocks[i].list?.kind === 'n') return blocks[i].list.v; return -1; };
const allBold = l => l.cells.every(c => c.runs.every(r => r.b || !r.t.trim()));

/* ---------- bloky -> výstup ---------- */

const esc = s => s.replace(/[\\*`]/g, '\\$&').replace(/<(?=[a-z/!])/gi, '\\<')
  .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_');

function mdRuns(runs, style = true) {
  const merged = [];
  for (const r of runs) {
    const last = merged.at(-1);
    if (last && ((!!last.b === !!r.b && !!last.i === !!r.i) || !r.t.trim())) last.t += r.t;
    else merged.push({ ...r });
  }
  return merged.map(r => {
    const mark = style ? (r.b ? '**' : '') + (r.i ? '*' : '') : '';
    const [, a, t, z] = r.t.match(/^(\s*)([\s\S]*?)(\s*)$/);
    // Zvýraznění samotné interpunkce by Markdown jen rozbilo.
    return mark && /[\p{L}\p{N}]/u.test(t) ? a + mark + esc(t) + [...mark].reverse().join('') + z : esc(r.t);
  }).join('').replace(/[ \t]+/g, ' ').trim();
}

const lineRuns = l => l.cells.flatMap((c, i) => i ? [{ t: '\t' }, ...c.runs] : c.runs);

function joinLines(lines, joined) {
  const out = [];
  lines.forEach((l, i) => {
    let runs = lineRuns(l).map(r => ({ ...r }));
    if (!i) return out.push(...runs);
    const last = out.at(-1), next = l.text;
    if (joined) {
      last.t = last.t.trimEnd();
      if (/\p{L}[-\u00ad‐]$/u.test(last.t) && /^[-‐]?\p{Ll}/u.test(next)) {
        // České pravidlo: spojovník na konci i začátku řádku patří ke slovu.
        if (/^[-‐]/.test(next)) runs[0].t = runs[0].t.replace(/^\s*[-‐]/, '');
        else last.t = last.t.slice(0, -1);
      } else if (!(/[\u3040-\u9fff]$/.test(last.t) && /^[\u3040-\u9fff]/.test(next))) last.t += ' ';
    } else last.t += '\n';
    out.push(...runs);
  });
  return out;
}

export function render(allPages, o) {
  const pages = allPages.filter(p => !o.pages || o.pages.has(p.n));
  const drop = o.dropRunning ? findRunning(allPages) : new Set();
  const body = bodySize(allPages);
  const md = o.format === 'md';
  let blocks = [], dropped = 0;

  for (const p of pages) {
    let lines = p.lines.filter(l => !drop.has(l) || (dropped++, false));
    if (o.byPosition) lines = [...lines].sort((a, b) => Math.abs(a.y - b.y) < 3 ? a.x0 - b.x0 : a.y - b.y);
    const bl = toBlocks(p, lines, body);
    const a = blocks.at(-1), b = bl[0];
    // Odstavec, který přetéká na další stránku.
    if (o.join && !o.pageMarks && a?.type === 'p' && b?.type === 'p' && !b.list && Math.abs(a.size - b.size) < body * 0.08
      && !ENDS.test(a.lines.at(-1).text) && /^[-‐]?\p{Ll}/u.test(b.lines[0].text)) {
      a.lines.push(...b.lines); bl.shift();
    }
    blocks.push(...bl);
  }

  const textOf = b => b.lines.map(l => l.text).join(' ');
  const sizes = [...new Set(blocks.filter(b => b.type === 'p' && b.size > body * 1.12 && textOf(b).length < 200)
    .map(b => Math.round(b.size)))].sort((a, b) => b - a);
  for (const b of blocks) {
    if (b.type !== 'p' || (b.list?.kind === 'b')) continue;
    const t = textOf(b);
    if (!/\p{L}/u.test(t) || t.length >= 200) continue;
    if (b.size > body * 1.12) b.level = Math.min(4, sizes.indexOf(Math.round(b.size)) + 1);
    else if (b.lines.length <= 2 && t.length < 90 && !/[.,;:]$/.test(t) && b.lines.every(allBold))
      b.level = Math.min(5, sizes.length + 1);
  }

  let out = '', prev = null, page = null, stack = [];
  for (const b of blocks) {
    let s, item = !!b.list && !b.level;
    if (b.type === 'table') {
      s = md
        ? b.rows.map((r, i) => '| ' + r.map(c => mdRuns(c, i > 0).replace(/\|/g, '\\|')).join(' | ') + ' |'
          + (i ? '' : '\n|' + ' --- |'.repeat(r.length))).join('\n')
        : b.rows.map(r => r.map(plain).join('\t')).join('\n');
    } else {
      const runs = joinLines(b.lines, o.join || !!b.level);
      const conv = r => md ? mdRuns(r, !b.level) : r.map(x => x.t).join('').replace(/ +/g, ' ').trim();
      if (item) {
        if (!prev?.item) stack = [];
        const em = b.size;
        while (stack.length && b.x0 < stack.at(-1) - em * 0.6) stack.pop();
        if (!stack.length || b.x0 > stack.at(-1) + em * 0.6) stack.push(b.x0);
        // Značka se odstraní z běhů textu, aby nezůstala uvnitř zvýraznění.
        stripMarker(runs);
        const pad = (md ? '    ' : '  ').repeat(stack.length - 1);
        s = pad + (b.list.kind === 'n' ? b.list.v + '. ' : '- ') + conv(runs).replace(/\n/g, '\n' + pad + '  ');
      } else {
        s = conv(runs);
        if (md && b.level) s = '#'.repeat(b.level) + ' ' + s;
        else if (md) s = s.replace(/^([#>+-])(?=\s|#)/gm, '\\$1').replace(/^(\d+)([.)])(?=\s)/gm, '$1\\$2').replace(/\n/g, '  \n');
      }
    }
    if (o.pageMarks && b.page !== page) {
      out += (out ? '\n\n' : '') + (md ? `<!-- strana ${b.page} -->` : `--- strana ${b.page} ---`) + '\n\n' + s;
      stack = item ? stack : [];
    } else out += (out ? (item && prev?.item ? '\n' : '\n\n') : '') + s;
    page = b.page; prev = { item };
  }
  return { text: out ? out + '\n' : '', dropped, empty: pages.filter(p => !p.lines.length).map(p => p.n),
    ocr: pages.filter(p => p.ocr).length };
}

function stripMarker(runs) {
  let left = plain(runs).match(BULLET)?.[0] || plain(runs).match(DASH)?.[0] || plain(runs).match(NUM)?.[0] || '';
  left = left.trim();
  while (left && runs.length) {
    runs[0].t = runs[0].t.trimStart();
    if (runs[0].t.length <= left.length) left = left.slice(runs.shift().t.trimEnd().length).trim();
    else { runs[0].t = runs[0].t.slice(left.length); left = ''; }
  }
}

// "1-3, 7" -> Set; prázdné pole = vše (null); chyba -> undefined
export function parsePages(s, max) {
  if (!s.trim()) return null;
  const set = new Set();
  for (const part of s.split(/[,;]/).map(x => x.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)?\s*([-–])?\s*(\d+)?$/);
    if (!m || (!m[1] && !m[3])) return undefined;
    const a = +(m[1] ?? 1), b = Math.min(max, m[2] ? +(m[3] ?? max) : a);
    if (a < 1 || a > b) return undefined;
    for (let i = a; i <= b; i++) set.add(i);
  }
  return set.size ? set : undefined;
}
