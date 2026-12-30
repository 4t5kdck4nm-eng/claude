// Rozepsaný článek i s fotkami v databázi prohlížeče.
let opening;
const open = () => opening ||= new Promise((ok, no) => {
  const r = indexedDB.open('psani-na-blog', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('photos', { keyPath: 'id' }); r.result.createObjectStore('kv'); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const run = async (stores, mode, fn) => {
  const tx = (await open()).transaction(stores, mode);
  const req = fn(tx);
  return new Promise((ok, no) => {
    tx.oncomplete = () => ok(req?.result);
    tx.onabort = tx.onerror = () => no(tx.error);
  });
};
export const putPhoto = p => run(['photos'], 'readwrite', t => t.objectStore('photos').put(p));
export const allPhotos = () => run(['photos'], 'readonly', t => t.objectStore('photos').getAll());
export const putDraft = d => run(['kv'], 'readwrite', t => t.objectStore('kv').put(d, 'draft'));
export const getDraft = () => run(['kv'], 'readonly', t => t.objectStore('kv').get('draft'));
export const dropPhotos = ids => run(['photos'], 'readwrite', t => { ids.forEach(i => t.objectStore('photos').delete(i)); });
export const clearAll = () => run(['photos', 'kv'], 'readwrite', t => { t.objectStore('photos').clear(); t.objectStore('kv').clear(); });
