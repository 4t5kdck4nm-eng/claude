// Rozpoznávání textu z obrazu (Tesseract), celé v zařízení.
const at = f => new URL('./' + f, import.meta.url).href;
const MAX_PIXELS = 12e6;   // Safari na iPadu větší plátna nezvládá (strop je 16,7 Mpx)

let worker = null, workerLang = '', onStep = null;

async function getWorker(lang) {
  if (worker && workerLang === lang) return worker;
  await stopOcr();
  const { createWorker } = (await import('./ocr-lib.js')).default;
  let fail;
  const failed = new Promise((_, rej) => { fail = rej; });
  worker = await Promise.race([failed, createWorker(lang.split('+'), 1, {
    workerPath: at('ocr-worker.js'), corePath: at('ocr-core.js'), langPath: at('').replace(/\/$/, ''),
    workerBlobURL: false, cacheMethod: 'none',
    logger: m => { if (m.status === 'recognizing text') onStep?.(m.progress); },
    errorHandler: e => fail(new Error(String(e?.message || e))),
  })]);
  workerLang = lang;
  return worker;
}

export async function stopOcr() {
  const w = worker; worker = null; workerLang = '';
  await w?.terminate();
}

export const scaleFor = (w, h, wanted) => Math.min(wanted, Math.sqrt(MAX_PIXELS / (w * h)));

export function makeCanvas(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w); canvas.height = Math.round(h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  return { canvas, ctx };
}

export async function imageToCanvas(file) {
  const url = URL.createObjectURL(file), img = new Image();
  try {
    img.src = url;
    try { await img.decode(); } catch { throw new Error(`Obrázek „${file.name}“ nejde otevřít.`); }
    const w = img.naturalWidth, h = img.naturalHeight;   // už otočeno podle EXIF
    const s = scaleFor(w, h, Math.max(w, h) < 2000 ? 2 : 1);
    const { canvas, ctx } = makeCanvas(w * s, h * s);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally { URL.revokeObjectURL(url); }
}

// Vrací řádky ve stejném tvaru jako čtení textové vrstvy; scale = pixely na jednotku stránky.
export async function recognize(canvas, scale, lang, progress) {
  const w = await getWorker(lang);
  onStep = progress;
  let data;
  try { ({ data } = await w.recognize(canvas, { rotateAuto: true }, { blocks: true, text: false })); }
  finally { onStep = null; canvas.width = canvas.height = 0; }  // hned uvolnit paměť

  const lines = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs) for (const l of p.lines) {
    // Nejistá slova zůstávají, aby text tiše nechyběl; mizí jen krátké shluky s nulovou jistotou.
    const words = l.words.filter(x => x.text.trim() && (x.confidence > 10 || x.text.length > 2));
    // Odrážky čte Tesseract jako tečku, hvězdičku nebo plus.
    if (words.length > 1 && /^[.*+°]$/.test(words[0].text)) words[0].text = '•';
    // Smetí z obrázků, čar a okrajů.
    if (!words.length || l.confidence < 35 || (l.confidence < 70 && words.every(x => x.text.length < 3)) || !/[\p{L}\p{N}]/u.test(words.map(x => x.text).join(''))) continue;
    const size = (l.rowAttributes?.rowHeight || l.bbox.y1 - l.bbox.y0) / scale;
    const line = { size, ocr: true, flat: true, y: (l.baseline.y0 + l.baseline.y1) / 2 / scale, cells: [] };
    let last = null;
    for (const x of words) {
      const x0 = x.bbox.x0 / scale, x1 = x.bbox.x1 / scale;
      if (!last || x0 - last.x1 > size * 1.6) line.cells.push(last = { x0, x1, runs: [{ t: x.text, b: false, i: false }] });
      else { last.runs[0].t += ' ' + x.text; last.x1 = x1; }
    }
    line.x0 = line.cells[0].x0; line.x1 = last.x1;
    lines.push(line);
  }
  return lines;
}
