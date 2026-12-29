import { readPdf, render, parsePages } from './extract.js';

const $ = id => document.getElementById(id);
const CHECKS = ['join', 'dropRunning', 'pageMarks', 'byPosition'];
const docs = [];          // {name, pages, error, progress, text, edited, dropped, empty}
let cur = null, flashTimer;

/* ---------- volby ---------- */
const format = () => document.querySelector('[name=format]:checked').value;
try {
  const o = JSON.parse(localStorage.getItem('pdf-na-text') || '{}');
  CHECKS.forEach(k => { if (k in o) $(k).checked = o[k]; });
  if (o.format === 'txt') document.querySelector('[value=txt]').checked = true;
} catch { /* bez uložených voleb */ }
let lastOpts = snapshot();
function snapshot() { return { format: format(), ...Object.fromEntries(CHECKS.map(k => [k, $(k).checked])) }; }
function restore(o) {
  CHECKS.forEach(k => $(k).checked = o[k]);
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
  } else {
    if (docs.some(d => d.edited) && !confirm('Změna voleb přepíše vaše úpravy textu. Pokračovat?')) { restore(lastOpts); return; }
    lastOpts = snapshot();
    try { localStorage.setItem('pdf-na-text', JSON.stringify(lastOpts)); } catch { /* nevadí */ }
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

let queue = Promise.resolve();
function add(files) {
  for (const file of files) {
    const d = { name: file.name.replace(/\.pdf$/i, ''), progress: 0 };
    docs.push(d); cur = d;
    queue = queue.then(() => load(d, file));   // po jednom kvůli paměti iPadu
  }
  show();
}
async function load(d, file) {
  if (!docs.includes(d)) return;
  try {
    d.pages = await readPdf(new Uint8Array(await file.arrayBuffer()), {
      onProgress: (n, total) => { d.progress = n / total; d.status = `Čtu stranu ${n} z ${total}`; if (d === cur) status(); },
      onPassword: wrong => askPassword(d.name, wrong),
    });
    convert(d);
  } catch (e) {
    console.error(e);
    d.error = e.cancelled ? e.message
      : e.name === 'InvalidPDFException' ? 'Soubor není platné PDF nebo je poškozený.'
      : 'PDF se nepodařilo přečíst: ' + e.message;
  }
  show();
}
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
  if (loading) $('prog').value = cur.progress;
  let msg = '', bad = false;
  if (loading) msg = cur.status || 'Otevírám soubor…';
  else if (cur?.error) { msg = cur.error; bad = true; }
  else if (cur?.rangeError) { msg = `Rozsah stran nesedí. Dokument má strany 1–${cur.pages.length}; zadejte třeba 1-5, 8.`; bad = true; }
  else if (cur) {
    const words = cur.text.split(/\s+/).filter(Boolean).length;
    if (cur.empty.length && !words) {
      msg = 'V PDF není žádný text, nejspíš jde o sken. Tato aplikace text z obrázků nerozpoznává.'; bad = true;
    } else {
      msg = `Počet slov: ${words.toLocaleString('cs')}`;
      if (cur.dropped) msg += `. Vynechané řádky záhlaví a zápatí: ${cur.dropped}`;
      if (cur.empty.length) msg += `. Strany bez textu (sken nebo prázdné): ${cur.empty.slice(0, 12).join(', ')}${cur.empty.length > 12 ? '…' : ''}`;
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
