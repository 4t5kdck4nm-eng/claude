import { readPdf, readImages, render, parsePages } from './extract.js';
import { stopOcr } from './ocr.js';

const $ = id => document.getElementById(id);
const CHECKS = ['join', 'dropRunning', 'pageMarks', 'byPosition'];
const docs = [];          // {name, files, images, pages, error, text, edited, …}
let cur = null, flashTimer;

/* ---------- volby ---------- */
const format = () => document.querySelector('[name=format]:checked').value;
try {
  const o = JSON.parse(localStorage.getItem('pdf-na-text') || '{}');
  CHECKS.forEach(k => { if (k in o) $(k).checked = o[k]; });
  if ([...$('lang').options].some(x => x.value === o.lang)) $('lang').value = o.lang;
  if (o.format === 'txt') document.querySelector('[value=txt]').checked = true;
} catch { /* bez uložených voleb */ }
let lastOpts = snapshot();
function snapshot() { return { format: format(), lang: $('lang').value, ...Object.fromEntries(CHECKS.map(k => [k, $(k).checked])) }; }
function saveOpts() {
  lastOpts = snapshot();
  try { localStorage.setItem('pdf-na-text', JSON.stringify(lastOpts)); } catch { /* nevadí */ }
}
function restore(o) {
  CHECKS.forEach(k => $(k).checked = o[k]);
  $('lang').value = o.lang;
  document.querySelector(`[value=${o.format}]`).checked = true;
}

function convert(d) {
  if (!d.pages) return;
  const pages = parsePages(d.range || '', d.pages.length);
  d.rangeError = pages === undefined;
  if (d.rangeError) return;
  Object.assign(d, render(d.pages, { ...snapshot(), pages }), { edited: false });
}

$('opts').addEventListener('change', e => {
  if (e.target.id === 'range') {
    if (!cur) return;
    if (cur.edited && !confirm('Změna stran přepíše vaše úpravy textu. Pokračovat?')) { $('range').value = cur.range || ''; return; }
    cur.range = $('range').value;
    convert(cur);
  } else if (e.target.id === 'lang') {
    // Nový jazyk znamená číst obraz znovu, ale jen u otevřeného dokumentu.
    const again = cur && !cur.error && (!cur.pages || cur.pages.some(p => p.ocr || !p.lines.length));
    if (again && cur.edited && !confirm('Nové rozpoznání přepíše vaše úpravy textu. Pokračovat?')) { restore(lastOpts); return; }
    saveOpts();
    if (again) enqueue(cur);
  } else {
    if (docs.some(d => d.edited) && !confirm('Změna voleb přepíše vaše úpravy textu. Pokračovat?')) { restore(lastOpts); return; }
    saveOpts();
    docs.forEach(convert);
  }
  show();
});

/* ---------- soubory ---------- */
$('pick').onclick = () => $('file').click();
$('file').onchange = e => { add([...e.target.files]); e.target.value = ''; };
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('drag'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drag'); });
addEventListener('drop', e => {
  e.preventDefault(); document.body.classList.remove('drag');
  add([...e.dataTransfer.files]);
});

const isImage = f => f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp|gif|bmp|tiff?)$/i.test(f.name);
const base = f => f.name.replace(/\.[^.]+$/, '');

function add(files) {
  const images = files.filter(isImage), groups = files.filter(f => !isImage(f)).map(f => [f]);
  if (images.length) groups.push(images);          // více fotek najednou = stránky jednoho dokumentu
  for (const g of groups) {
    cur = { name: base(g[0]), files: g, images: g === images };
    docs.push(cur); enqueue(cur);
  }
  show();
}

let queue = Promise.resolve(), waiting = 0, lock = null;
function enqueue(d) {
  const job = d.job = {};                          // novější úloha zneplatní rozdělanou
  Object.assign(d, { pages: null, error: '', progress: 0, status: '', skip: false, reading: false, edited: false });
  waiting++;
  queue = queue.then(() => load(d, job)).finally(async () => {
    if (--waiting) return;
    lock?.release().catch(() => {}); lock = null;
    await stopOcr().catch(() => {});               // uvolnit paměť
  });
}

async function load(d, job) {
  const live = () => d.job === job && docs.includes(d);
  const check = () => { if (!live()) throw Object.assign(new Error('Zrušeno'), { stale: true }); };
  if (!live()) return;
  const lang = $('lang').value;
  const ocr = {
    lang,
    active: () => { check(); return !d.skip; },
    onProgress: (n, total, p) => {
      if (!live()) return;
      if (!d.reading) {
        d.reading = true;
        // Uspaný iPad by rozpoznávání zastavil.
        if (!lock) navigator.wakeLock?.request('screen').then(l => { if (waiting) lock = l; else l.release(); }).catch(() => {});
      }
      d.progress = (n - 1 + p) / total;
      d.status = `Rozpoznávám text z obrazu, strana ${n} z ${total}`;
      if (d === cur) status();
    },
  };
  try {
    const pages = d.images ? await readImages(d.files, ocr) : await readPdf(new Uint8Array(await d.files[0].arrayBuffer()), {
      ocr,
      onProgress: (n, total) => { check(); d.progress = n / total; d.status = `Čtu stranu ${n} z ${total}`; if (d === cur) status(); },
      onPassword: wrong => askPassword(d.name, wrong),
    });
    check();
    d.pages = pages;
    convert(d);
  } catch (e) {
    if (e.stale || !live()) return;
    console.error(e);
    await stopOcr().catch(() => {});
    d.error = e.cancelled ? e.message
      : e.name === 'InvalidPDFException' ? 'Soubor není platné PDF nebo je poškozený.'
      : 'Soubor se nepodařilo přečíst: ' + e.message;
  }
  show();
}
$('stop').onclick = () => { cur.skip = true; status(); };
function askPassword(name, wrong) {
  const dlg = $('pw');
  $('pwmsg').textContent = (wrong ? 'Heslo nesouhlasí. ' : '') + `Zadejte heslo k souboru „${name}“.`;
  $('pwin').value = ''; dlg.returnValue = '';
  dlg.showModal(); $('pwin').focus();
  return new Promise(r => dlg.addEventListener('close', () => r(dlg.returnValue === 'ok' ? $('pwin').value : null), { once: true }));
}
$('pwno').onclick = () => $('pw').close('');

/* ---------- zobrazení ---------- */
function show() {
  $('list').replaceChildren(...docs.map(d => {
    const li = document.createElement('li'), b = document.createElement('button'), x = document.createElement('button');
    const n = document.createElement('b'), s = document.createElement('small');
    li.className = d === cur ? 'on' : '';
    n.textContent = d.name;
    s.textContent = d.error ? 'Nelze přečíst' : d.pages ? `Počet stran: ${d.pages.length}` : 'Zpracovává se';
    b.append(n, s); b.onclick = () => { cur = d; show(); };
    if (d === cur) b.setAttribute('aria-current', 'true');
    x.className = 'x'; x.textContent = '×'; x.setAttribute('aria-label', 'Zavřít ' + d.name);
    x.onclick = () => {
      if (d.edited && !confirm('Zavřít soubor a zahodit úpravy textu?')) return;
      const i = docs.indexOf(d); docs.splice(i, 1);
      if (cur === d) cur = docs[i] || docs[i - 1] || null;
      show();
    };
    li.append(b, x); return li;
  }));
  const ready = !!cur?.pages;
  $('empty').hidden = !!cur;
  $('bar').hidden = $('text').hidden = !ready;
  $('range').disabled = !ready;
  $('range').value = cur?.range || '';
  if (ready) {
    if ($('name').value !== cur.name) $('name').value = cur.name;
    if ($('text').value !== cur.text) { $('text').value = cur.text; $('text').scrollTop = 0; }
  }
  status();
}

function status() {
  clearTimeout(flashTimer);
  const loading = cur && !cur.pages && !cur.error;
  $('prog').hidden = !loading;
  $('stop').hidden = !(loading && cur.reading && !cur.skip);
  if (loading) $('prog').value = cur.progress;
  let msg = '', bad = false;
  if (loading) msg = cur.skip ? 'Dokončuji rozdělanou stranu…' : cur.status || 'Čeká na zpracování…';
  else if (cur?.error) { msg = cur.error; bad = true; }
  else if (cur?.rangeError) { msg = `Rozsah stran nesedí. Dokument má strany 1–${cur.pages.length}; zadejte třeba 1-5, 8.`; bad = true; }
  else if (cur) {
    const words = cur.text.split(/\s+/).filter(Boolean).length;
    if (cur.empty.length && !words) {
      msg = 'Nenašel se žádný text. Pomoct může ostřejší, rovně otočený obraz nebo jiný jazyk skenů.'; bad = true;
    } else {
      msg = `Počet slov: ${words.toLocaleString('cs')}`;
      if (cur.ocr) msg += `. Strany rozpoznané z obrazu: ${cur.ocr}, zkontrolujte překlepy`;
      if (cur.dropped) msg += `. Vynechané řádky záhlaví a zápatí: ${cur.dropped}`;
      if (cur.empty.length) msg += `. Strany bez textu: ${cur.empty.slice(0, 12).join(', ')}${cur.empty.length > 12 ? '…' : ''}`;
    }
  }
  note(msg, bad);
}
function note(msg, bad = false) { $('note').textContent = msg; $('note').hidden = !msg; $('note').className = bad ? 'bad' : ''; }
function flash(msg, bad) { note(msg, bad); clearTimeout(flashTimer); flashTimer = setTimeout(status, 4000); }

$('text').oninput = () => { cur.text = $('text').value; cur.edited = true; };
$('name').oninput = () => {
  cur.name = $('name').value;
  const b = document.querySelector('#list li.on b'); if (b) b.textContent = cur.name;
};
addEventListener('beforeunload', e => { if (docs.some(d => d.edited)) e.preventDefault(); });

/* ---------- export ---------- */
function output() {
  const f = format();
  const name = (cur.name.replace(/[\\/:*?"<>|]/g, '-').trim() || 'dokument') + '.' + f;
  return new File([cur.text], name, { type: f === 'md' ? 'text/markdown' : 'text/plain' });
}
$('save').onclick = () => {
  const file = output(), url = URL.createObjectURL(file), a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};
$('share').hidden = !navigator.canShare?.({ files: [new File(['a'], 'a.md', { type: 'text/markdown' })] });
$('share').onclick = async () => {
  try { await navigator.share({ files: [output()] }); }
  catch (e) { if (e.name !== 'AbortError') flash('Sdílení se nepodařilo. Zkuste Uložit nebo Kopírovat.', true); }
};
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(cur.text); flash('Zkopírováno do schránky.'); }
  catch { $('text').focus(); $('text').select(); flash('Text je označený, zkopírujte ho z nabídky.', true); }
};

/* ---------- offline ---------- */
if ('serviceWorker' in navigator && isSecureContext) {
  $('off').textContent = 'Ukládám aplikaci pro použití bez internetu…';
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready)
    .then(() => { $('off').textContent = 'Připraveno k použití bez internetu.'; })
    .catch(e => { console.error(e); $('off').textContent = 'Uložení pro offline použití selhalo. Načtěte stránku znovu s internetem.'; });
} else $('off').textContent = 'Offline režim vyžaduje adresu https://.';
show();
