import { postHtml } from './model.js';

const BLOGGER = 'https://blogger.googleapis.com/v3/';
const SCOPE = 'https://www.googleapis.com/auth/blogger';
let token = null; // { value, until, clientId }

// Chyba s textem, který se ukáže přímo uživateli.
export class Problem extends Error {}

// Volat přímo z kliknutí, jinak prohlížeč zablokuje přihlašovací okno.
export function signIn(clientId) {
  if (token && token.clientId === clientId && token.until > Date.now()) return Promise.resolve();
  const g = window.google?.accounts?.oauth2;
  if (!g) return Promise.reject(new Problem('Nepodařilo se načíst přihlášení Google. Zkontrolujte připojení k internetu, obnovte stránku (klávesa F5) a zkuste to znovu. O článek nepřijdete.'));
  return new Promise((ok, no) => {
    g.initTokenClient({
      client_id: clientId, scope: SCOPE, prompt: '',
      callback: r => {
        if (r.error || !g.hasGrantedAllScopes(r, SCOPE))
          return no(new Problem('Google nedal aplikaci povolení k blogu. Zkuste to znovu a v okně Google povolení potvrďte.'));
        token = { value: r.access_token, until: Date.now() + (r.expires_in - 120) * 1000, clientId };
        ok();
      },
      error_callback: e => no(new Problem(e.type === 'popup_failed_to_open'
        ? 'Prohlížeč zablokoval přihlašovací okno. Povolte pro tuto stránku vyskakovací okna a zkuste to znovu.'
        : 'Přihlášení ke Googlu nebylo dokončeno. Zkuste to znovu.')),
    }).requestAccessToken();
  });
}

async function call(url, opt, who) {
  let r;
  try { r = await fetch(url, opt); }
  catch { throw new Problem('Nepodařilo se připojit k internetu. Článek je uložený, zkuste to za chvíli znovu.'); }
  if (r.ok) return r.json();
  const detail = (await r.json().catch(() => ({})));
  const e = new Problem(`${who} odmítl požadavek (chyba ${r.status}: ${detail.error?.message || detail.message || 'bez popisu'}). Článek zůstal uložený.`);
  e.status = r.status;
  throw e;
}

const blogger = (path, method = 'GET', body) => call(BLOGGER + path, {
  method, headers: { Authorization: `Bearer ${token.value}`, 'Content-Type': 'application/json' },
  body: body && JSON.stringify(body),
}, 'Blogger').catch(e => { if (e.status === 401) token = null; throw e; });

const host = u => { try { return new URL(/^https?:/.test(u) ? u : 'https://' + u).hostname.replace(/^www\./, ''); } catch { return u; } };

async function findBlog(address) {
  const { items = [] } = await blogger('users/self/blogs');
  const blog = items.find(b => host(b.url) === host(address));
  if (!blog) throw new Problem(`Přihlášený účet Google nemá přístup k blogu ${address}.` +
    (items.length ? ` Vidí jen: ${items.map(b => host(b.url)).join(', ')}.` : '') + ' Přihlaste se účtem, kterým blog spravujete, nebo opravte adresu v nastavení.');
  return blog.id;
}

const base64 = blob => new Promise((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(r.result.split(',')[1]); r.onerror = () => no(r.error);
  r.readAsDataURL(blob);
});

export function photoUrl(repo, path) {
  const [owner, name] = repo.split('/');
  const site = `https://${owner.toLowerCase()}.github.io/`;
  return site + (name.toLowerCase() === `${owner}.github.io`.toLowerCase() ? '' : name + '/') + path;
}

// Všechny nové fotky jdou v jednom zápisu, aby se web s fotkami přestavěl jen jednou.
async function upload(photos, cfg, progress) {
  const git = (path, method = 'GET', body) => call(`https://api.github.com/repos/${cfg.repo}${path}`, {
    method, cache: 'no-store',
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  }, 'Úložiště fotek').catch(e => {
    if (e.status === 401) throw new Problem('Klíč k úložišti fotek neplatí nebo vypršel. Je potřeba vytvořit nový a vložit ho v nastavení.');
    if (e.status === 403 || e.status === 404) throw new Problem('Úložiště fotek není dostupné. V nastavení zkontrolujte jeho název a v GitHubu to, že klíč smí do úložiště zapisovat (Contents: Read and write).');
    throw e;
  });
  const branch = (await git('')).default_branch;
  const day = new Date().toISOString().slice(0, 7);
  const tree = [];
  for (const [i, p] of photos.entries()) {
    progress(`Odesílám fotku ${i + 1} z ${photos.length}…`);
    const { sha } = await git('/git/blobs', 'POST', { content: await base64(p.blob), encoding: 'base64' });
    tree.push({ path: `foto/${day}/${p.id}.jpg`, mode: '100644', type: 'blob', sha });
  }
  const parent = (await git(`/git/ref/heads/${branch}`)).object.sha;
  const base = (await git(`/git/commits/${parent}`)).tree.sha;
  const t = await git('/git/trees', 'POST', { base_tree: base, tree });
  const c = await git('/git/commits', 'POST', { message: 'Fotky do článku', tree: t.sha, parents: [parent] });
  await git(`/git/refs/heads/${branch}`, 'PATCH', { sha: c.sha });
  photos.forEach((p, i) => { p.url = photoUrl(cfg.repo, tree[i].path); p.repo = cfg.repo; });
}

// post: { title, blocks, photos: Map, sent?: {blogId, postId} }
export async function publish(post, cfg, progress, onUploaded = async () => {}) {
  progress('Připojuji se k blogu…');
  const blogId = await findBlog(cfg.blog);
  const used = [...new Set(post.blocks.filter(b => b.t === 'photo').map(b => b.id))].map(id => post.photos.get(id));
  const fresh = used.filter(p => !p.url || p.repo !== cfg.repo);
  if (fresh.length) { await upload(fresh, cfg, progress); await onUploaded(fresh); }
  progress('Ukládám koncept na blog…');
  const body = { title: post.title, content: postHtml(post.blocks, post.photos, post.title) };
  let old = null;
  if (post.sent?.blogId === blogId) {
    old = await blogger(`blogs/${blogId}/posts/${post.sent.postId}?view=ADMIN&fetchBody=false`)
      .catch(e => { if (e.status === 404) return null; throw e; });
  }
  // Přepsat smíme jen koncept. Ze zveřejněného článku vznikne nový koncept.
  const saved = old?.status === 'DRAFT'
    ? await blogger(`blogs/${blogId}/posts/${old.id}`, 'PATCH', body)
    : await blogger(`blogs/${blogId}/posts?isDraft=true`, 'POST', body);
  return { blogId, postId: saved.id, edit: `https://www.blogger.com/blog/post/edit/${blogId}/${saved.id}`, urls: used.map(p => p.url) };
}

const loads = url => new Promise(ok => {
  const i = new Image();
  i.onload = () => ok(true); i.onerror = () => ok(false);
  i.src = `${url}?t=${Date.now()}`;
});
// Nové fotky jsou na webu vidět až po přestavění úložiště, obvykle do pár minut.
export async function waitForPhotos(urls, alive, tries = 40, pause = 6000) {
  for (let n = 0; n < tries && alive(); n++) {
    if ((await Promise.all(urls.map(loads))).every(Boolean)) return true;
    await new Promise(r => setTimeout(r, pause));
  }
  return false;
}
