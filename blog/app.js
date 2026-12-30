import { readBlocks, textHtml } from './model.js';
import { isImage, shrink } from './photos.js';
import * as store from './store.js';
import { signIn, publish, waitForPhotos, Problem } from './publish.js';

const $ = id => document.getElementById(id);
const editor = $('editor'), title = $('title'), line = $('line');
const photos = new Map();
let sent = null, dragged = null, saveTimer = 0, sending = false;

/* ---------- Nastavení ---------- */
const DEFAULTS = { blog: 'www.ionantha.cz', repo: '4t5kdck4nm-eng/blog-fotky', clientId: '', token: '' };
let cfg = { ...DEFAULTS };
try { Object.assign(cfg, JSON.parse(localStorage.getItem('psani-na-blog'))); } catch {}
const ready = () => cfg.blog && cfg.repo && cfg.clientId && cfg.token;
const showHint = () => { $('setupHint').hidden = !!ready(); };
function openSetup() {
  for (const k in DEFAULTS) $('setupForm').elements[k].value = cfg[k];
  $('setup').returnValue = '';
  $('setup').showModal();
}
$('setupForm').addEventListener('submit', e => {
  const how = e.submitter?.value || 'save';
  if (how === 'cancel') return;
  for (const k in DEFAULTS) cfg[k] = $('setupForm').elements[k].value.trim();
  localStorage.setItem('psani-na-blog', JSON.stringify(cfg));
  showHint();
  if (how === 'test') { $('setup').close(); e.preventDefault(); sendTest(); }
});
$('settings').onclick = $('openSetup').onclick = openSetup;

/* ---------- Hlášky ---------- */
let toastTimer;
function toast(text, label, action) {
  const [span, btn] = $('toast').children;
  span.textContent = text;
  btn.hidden = !label; btn.textContent = label || '';
  btn.onclick = () => { $('toast').hidden = true; action(); };
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, label ? 12000 : 7000);
}
function message(head, text, buttons = [], busy = false) {
  $('msgTitle').textContent = head; $('msgText').textContent = text; $('msgBar').hidden = !busy;
  $('msgActions').replaceChildren(...buttons.map(([label, fn, main]) => {
    const b = document.createElement('button');
    b.textContent = label; if (main) b.className = 'main';
    b.onclick = () => { if (fn?.() !== 'stay') $('msg').close(); };
    return b;
  }));
  if (!$('msg').open) $('msg').showModal();
}
$('msg').addEventListener('cancel', e => { if (sending) e.preventDefault(); });

/* ---------- Fotky v textu ---------- */
const SIZES = { s: 'Malá', m: 'Střední', l: 'Velká' };
function figure(id, size = 'l') {
  const p = photos.get(id), f = document.createElement('figure');
  f.contentEditable = 'false'; f.draggable = true; f.dataset.photo = id; f.dataset.size = size;
  p.src ||= URL.createObjectURL(p.blob);
  const img = new Image(); img.src = p.src; img.width = p.w; img.height = p.h; img.alt = 'Fotka v článku'; img.draggable = false;
  const bar = document.createElement('div');
  const add = (label, act, aria) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.dataset.act = act; if (aria) b.ariaLabel = b.title = aria;
    bar.append(b);
  };
  for (const s in SIZES) add(SIZES[s], s);
  add('↑', 'up', 'Posunout fotku výš'); add('↓', 'down', 'Posunout fotku níž'); add('Odstranit', 'del');
  f.append(img, bar); paintSize(f);
  return f;
}
const paintSize = f => f.querySelectorAll('button').forEach(b => { if (SIZES[b.dataset.act]) b.ariaPressed = String(b.dataset.act === f.dataset.size); });
const isFig = n => n?.nodeType === 1 && n.tagName === 'FIGURE';
const isBlank = n => n?.nodeType === 1 && n.tagName === 'P' && !n.textContent.trim() && !n.querySelector('figure');
const blank = () => { const p = document.createElement('p'); p.append(document.createElement('br')); return p; };
// Kolem fotek musí být vždy řádek, do kterého jde kliknout a psát. Prázdné řádky se na blog neposílají.
function tidy() {
  for (const f of editor.querySelectorAll('figure')) {
    if (f.parentNode !== editor) { let top = f; while (top.parentNode !== editor) top = top.parentNode; top.after(f); }
    if (!f.previousElementSibling || isFig(f.previousElementSibling)) f.before(blank());
    if (!f.nextElementSibling) f.after(blank());
  }
  if (!editor.firstElementChild) editor.append(blank());
}
function trimAround(f) {
  for (const side of ['previousElementSibling', 'nextElementSibling']) while (isBlank(f[side])) f[side].remove();
}
editor.addEventListener('click', e => {
  const b = e.target.closest('figure button'); if (!b) return;
  const f = b.closest('figure'), act = b.dataset.act;
  if (SIZES[act]) { f.dataset.size = act; paintSize(f); }
  else if (act === 'del') {
    const mark = document.createComment(''); f.replaceWith(mark);
    toast('Fotka je odstraněná.', 'Vrátit zpět', () => {
      if (mark.isConnected) mark.replaceWith(f); else editor.append(f);
      changed();
    });
  } else {
    trimAround(f);
    const other = act === 'up' ? f.previousElementSibling : f.nextElementSibling;
    if (other) other[act === 'up' ? 'before' : 'after'](f);
    tidy(); f.scrollIntoView({ block: 'nearest' }); b.focus();
  }
  changed();
});

const topBlock = n => { while (n && n.parentNode !== editor) n = n.parentNode; return n; };
function caretBlock() {
  const s = getSelection();
  return s.rangeCount && editor.contains(s.anchorNode) ? topBlock(s.anchorNode) : null;
}
// ref: blok, před který se fotky vloží (null = na konec)
async function addPhotos(files, ref) {
  const good = [...files].filter(isImage);
  if (!good.length) return toast('Tohle není fotka, kterou by šlo vložit.');
  const spot = document.createComment(''); editor.insertBefore(spot, ref);
  toast(good.length > 1 ? 'Připravuji fotky…' : 'Připravuji fotku…');
  const bad = [];
  let last = null;
  for (const file of good) {
    try {
      const p = await shrink(file);
      await store.putPhoto(p);
      photos.set(p.id, p);
      last = figure(p.id);
      if (spot.isConnected) spot.before(last); else editor.append(last);
    } catch (e) { console.error(e); bad.push(file.name || 'fotka'); }
  }
  spot.remove(); tidy(); changed();
  last?.scrollIntoView({ block: 'nearest' });
  if (bad.length) message('Některé fotky se nepodařilo vložit', `${bad.join(', ')}\n\nNejčastěji jde o fotku z iPhonu ve formátu HEIC. Uložte ji nejdřív jako JPG a zkuste to znovu.`, [['Rozumím', null, true]]);
  else $('toast').hidden = true;
}
let pickRef = null;
$('addPhoto').onclick = () => { pickRef = caretBlock(); $('file').click(); };
$('file').onchange = () => {
  const files = [...$('file').files]; $('file').value = '';
  if (files.length) addPhotos(files, pickRef?.isConnected ? pickRef.nextSibling : null);
};

/* ---------- Přetahování ---------- */
function dropRef(y) {
  const kids = [...editor.children].filter(c => c !== dragged);
  return kids.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; }) || null;
}
function showLine(ref) {
  const box = editor.getBoundingClientRect(), last = editor.lastElementChild?.getBoundingClientRect();
  const y = ref ? ref.getBoundingClientRect().top - 6 : (last ? last.bottom : box.top + 20);
  Object.assign(line.style, { left: box.left + 'px', width: box.width + 'px', top: y + 'px' });
  line.hidden = false;
}
const ours = e => dragged || e.dataTransfer.types.includes('Files');
document.addEventListener('dragstart', e => {
  dragged = e.target.closest?.('figure') || null;
  if (dragged) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); }
});
document.addEventListener('dragend', () => { dragged = null; line.hidden = true; });
document.addEventListener('dragover', e => {
  if (document.querySelector('dialog[open]')) { if (ours(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; } return; }
  if (!ours(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = dragged ? 'move' : 'copy';
  showLine(dropRef(e.clientY));
});
document.addEventListener('dragleave', e => { if (!e.relatedTarget) line.hidden = true; });
document.addEventListener('drop', e => {
  if (!ours(e)) return;
  e.preventDefault(); line.hidden = true;
  const ref = dropRef(e.clientY);
  if (dragged) { const f = dragged; dragged = null; editor.insertBefore(f, ref); tidy(); changed(); }
  else addPhotos(e.dataTransfer.files, ref);
});

/* ---------- Vkládání ze schránky ---------- */
document.addEventListener('paste', e => {
  if (e.target.closest?.('input, dialog')) return;
  e.preventDefault();
  const d = e.clipboardData, html = d.getData('text/html'), text = d.getData('text/plain');
  const files = [...d.files].filter(isImage);
  if (files.length && !text.trim()) return addPhotos(files, caretBlock()?.nextSibling || null);
  let got;
  if (html) got = readBlocks(new DOMParser().parseFromString(html, 'text/html').body);
  else got = { blocks: text.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(t => ({ t: 'p', text: t })), skippedImages: 0 };
  const { blocks, skippedImages } = got;
  if (blocks.length) {
    if (!caretBlock()) caretTo(editor.lastElementChild);
    if (blocks.length === 1 && blocks[0].t === 'p') document.execCommand('insertText', false, blocks[0].text);
    else {
      document.execCommand('insertHTML', false, blocks.filter(b => b.t !== 'photo').map(textHtml).join(''));
      editor.querySelectorAll('[style]').forEach(n => { if (!n.closest('figure')) n.removeAttribute('style'); });
    }
    tidy(); changed();
  }
  if (skippedImages) toast(`Text je vložený. Fotky z dokumentu (${skippedImages}) přetáhněte ze složky v počítači.`);
});

/* ---------- Úprava textu ---------- */
document.execCommand('defaultParagraphSeparator', false, 'p');
document.execCommand('styleWithCSS', false, false);
function caretTo(node) {
  editor.focus();
  const r = document.createRange(); r.selectNodeContents(node); r.collapse(false);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}
const at = sel => { const n = getSelection().anchorNode; return (n?.nodeType === 1 ? n : n?.parentElement)?.closest(sel); };
const current = () => {
  if (!caretBlock()) return null;
  const n = at('ul,ol,h2,h3'); return n && editor.contains(n) ? n.tagName.toLowerCase() : 'p';
};
const LIST = { ul: 'insertUnorderedList', ol: 'insertOrderedList' };
function format(want) {
  if (!caretBlock()) caretTo(editor.lastElementChild);
  const now = current();
  const s = getSelection(), n = s.anchorNode, o = s.anchorOffset, keep = s.isCollapsed && n.nodeType === 3;
  if (want === now) want = 'p';
  if (LIST[now] && !LIST[want]) document.execCommand(LIST[now]);
  if (LIST[want]) { if (/^h/.test(now)) document.execCommand('formatBlock', false, 'p'); document.execCommand(LIST[want]); }
  else document.execCommand('formatBlock', false, want);
  // Chrome umí nechat seznam uvnitř odstavce.
  const l = at('ul,ol');
  if (l?.parentNode?.tagName === 'P') {
    const li = at('li');
    l.parentNode.replaceWith(l);
    if (li) caretTo(li);
  }
  // Příkazy prohlížeče někdy přesunou kurzor na začátek řádku.
  if (keep && editor.contains(n)) s.collapse(n, Math.min(o, n.length));
  changed(); paintTools();
}
const tools = document.querySelectorAll('[data-cmd]');
const paintTools = () => { const c = current(); tools.forEach(b => { b.ariaPressed = String(b.dataset.cmd === c); }); };
document.querySelector('.tools').addEventListener('mousedown', e => e.preventDefault());
tools.forEach(b => { b.onclick = () => format(b.dataset.cmd); });
document.addEventListener('selectionchange', paintTools);
// Tučné, kurzíva a podtržení se na blog nepřenášejí, proto je klávesy ani nezapnou.
editor.addEventListener('beforeinput', e => { if (/^format(Bold|Italic|Underline)/.test(e.inputType)) e.preventDefault(); });
// Po Enteru za nadpisem se pokračuje běžným textem.
editor.addEventListener('input', e => {
  if (e.inputType === 'insertParagraph' && /^h/.test(current()) && !at('h2,h3').textContent) document.execCommand('formatBlock', false, 'p');
  if (!editor.firstElementChild || editor.firstChild.nodeType === 3) document.execCommand('formatBlock', false, 'p');
  tidy(); changed();
});
title.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); editor.focus(); } });
title.addEventListener('input', changed);

/* ---------- Ukládání ---------- */
const snapshot = () => ({ title: title.value.trim(), blocks: readBlocks(editor).blocks, sent });
function paintEmpty() {
  const only = editor.children.length === 1 && isBlank(editor.firstElementChild);
  $('empty').hidden = !only;
  if (only) $('empty').style.top = editor.firstElementChild.offsetTop + 'px';
}
function changed() {
  paintEmpty();
  $('saved').textContent = 'Ukládám…';
  clearTimeout(saveTimer); saveTimer = setTimeout(save, 600);
}
async function save() {
  clearTimeout(saveTimer); saveTimer = 0;
  try { await store.putDraft(snapshot()); if (!saveTimer) $('saved').textContent = 'Rozepsaný článek je uložený v tomto počítači.'; }
  catch (e) { console.error(e); $('saved').textContent = 'Pozor, článek se nedaří uložit. Nezavírejte stránku.'; }
}
document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) save(); });
addEventListener('beforeunload', e => { if (saveTimer || sending) { if (saveTimer) save(); e.preventDefault(); } });

function reset() {
  editor.replaceChildren(blank()); title.value = ''; sent = null;
  photos.forEach(p => p.src && URL.revokeObjectURL(p.src)); photos.clear();
}
async function startNew() {
  clearTimeout(saveTimer); saveTimer = 0;
  await store.clearAll(); reset(); $('toast').hidden = true;
  $('saved').textContent = ''; paintEmpty(); title.focus();
}
$('newPost').onclick = () => {
  const s = snapshot();
  if (!s.title && !s.blocks.length) return title.focus();
  message('Začít nový článek?', sent ? 'Článek už je odeslaný na blogu. Tady se smaže a začnete s prázdnou stránkou.' : 'Tento článek ještě nebyl odeslaný na blog. Když začnete nový, tento se natrvalo smaže.',
    [['Zpět k článku', null, true], [sent ? 'Začít nový' : 'Smazat a začít nový', startNew]]);
};

/* ---------- Odeslání ---------- */
async function deliver(post, done, onUploaded) {
  if (sending) return;
  sending = true;
  try {
    const login = signIn(cfg.clientId);
    message('Odesílám na blog', 'Přihlaste se v okně Google, pokud se otevřelo.', [], true);
    await login;
    const r = await publish(post, cfg, t => { $('msgText').textContent = t; }, onUploaded);
    sending = false;
    await done(r);
  } catch (e) {
    sending = false; console.error(e);
    message('Odeslání se nepovedlo', e instanceof Problem ? e.message : `Nastala nečekaná chyba (${e.message}). Článek zůstal uložený, zkuste to znovu.`, [['Rozumím', null, true]]);
  }
}
let round = 0;
async function success(r, head) {
  const mine = ++round;
  const text = 'Článek zatím nikdo nevidí. Otevřete ho v Bloggeru, prohlédněte a tam klikněte na Publikovat.';
  const open = [['Zavřít'], ['Otevřít v Bloggeru', () => { window.open(r.edit, '_blank', 'noopener'); return 'stay'; }, true]];
  message(head, text + (r.urls.length ? '\n\nFotky se ještě připravují. Obvykle to trvá do pár minut, se zveřejněním počkejte.' : ''), open, !!r.urls.length);
  if (!r.urls.length) return;
  const ok = await waitForPhotos(r.urls, () => mine === round && $('msg').open);
  if (mine !== round || !$('msg').open) return;
  message(head, text + (ok ? '\n\nFotky jsou připravené.' : '\n\nFotky zatím nejsou vidět. Zkontrolujte je v Bloggeru za chvíli. Pokud se neobjeví, není v úložišti fotek zapnutá služba GitHub Pages (viz návod).'), open);
}
$('send').onclick = () => {
  const s = snapshot();
  if (!s.blocks.length) return toast('Článek je zatím prázdný.');
  if (!s.title) { title.focus(); return toast('Doplňte nahoře název článku.'); }
  if (!ready()) return openSetup();
  const go = () => {
    deliver({ ...s, photos }, async r => {
      sent = { blogId: r.blogId, postId: r.postId };
      await save();
      await success(r, 'Článek je na blogu jako koncept');
    }, fresh => Promise.all(fresh.map(({ src, ...p }) => store.putPhoto(p))));
    return 'stay';
  };
  if (sent) message('Odeslat článek znovu?', 'Koncept na blogu se přepíše tím, co máte teď tady. Úpravy, které jste udělali přímo v Bloggeru, se ztratí.', [['Zpět'], ['Odeslat znovu', go, true]]);
  else go();
};
async function sendTest() {
  // Obrázky se kreslí bez čekání, aby přihlášení zůstalo součástí kliknutí.
  const map = new Map();
  for (const [id, color, w, h] of [['a', '#1f5c43', 1200, 800], ['b', '#e08a1e', 800, 1000]]) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, w, h);
    g.fillStyle = '#fff'; g.font = '90px sans-serif'; g.fillText('Zkušební fotka', 60, h / 2);
    const bin = atob(c.toDataURL('image/jpeg', .85).split(',')[1]);
    map.set(id, { id: crypto.randomUUID(), w, h, blob: new Blob([Uint8Array.from(bin, x => x.charCodeAt(0))], { type: 'image/jpeg' }) });
  }
  await deliver({ title: 'Zkušební koncept (můžete smazat)', photos: map, blocks: [
    { t: 'h2', text: 'Nadpis' }, { t: 'p', text: 'Pokud tu vidíte dva barevné obrázky, propojení funguje.' },
    { t: 'photo', id: 'a', size: 'l' }, { t: 'h3', text: 'Podnadpis' }, { t: 'ul', items: ['první odrážka', 'druhá odrážka'] },
    { t: 'photo', id: 'b', size: 's' }] }, r => success(r, 'Zkušební koncept je na blogu'));
}

/* ---------- Start ---------- */
async function start() {
  reset(); showHint();
  try {
    const [d, all] = [await store.getDraft(), await store.allPhotos()];
    all.forEach(p => photos.set(p.id, p));
    if (d) {
      title.value = d.title; sent = d.sent || null;
      const nodes = d.blocks.flatMap(b => {
        if (b.t === 'photo') return photos.has(b.id) ? [figure(b.id, b.size)] : [];
        const t = document.createElement('template'); t.innerHTML = textHtml(b); return [...t.content.childNodes];
      });
      if (nodes.length) editor.replaceChildren(...nodes);
      if (d.title || nodes.length) $('saved').textContent = 'Pokračujete v rozepsaném článku.';
    }
    const used = new Set(d?.blocks.map(b => b.id));
    const old = all.filter(p => !used.has(p.id)).map(p => p.id);
    if (old.length) { await store.dropPhotos(old); old.forEach(i => photos.delete(i)); }
    navigator.storage?.persist?.();
  } catch (e) { console.error(e); toast('Prohlížeč neumožňuje ukládat rozepsaný článek. Nepoužíváte anonymní okno?'); }
  tidy(); paintEmpty(); paintTools();
}
start();
