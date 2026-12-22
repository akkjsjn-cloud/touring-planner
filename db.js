'use strict';

// ===== IndexedDB（大きなデータの保存先） =====
// 走行記録（GPSの点）と写真は量が多いので、localStorageではなくIndexedDBに保存する

const DB_NAME = 'touring-planner';
const DB_VERSION = 1;
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('track')) {
          db.createObjectStore('track', { keyPath: 'id', autoIncrement: true });
        }
        if (!db.objectStoreNames.contains('photos')) {
          db.createObjectStore('photos', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

// 1回の読み書きをまとめて行う小さな道具
async function dbRequest(storeName, mode, makeRequest) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const req = makeRequest(tx.objectStore(storeName));
    let result;
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
  });
}

const dbPut = (store, value) => dbRequest(store, 'readwrite', (os) => os.put(value));
const dbGet = (store, key) => dbRequest(store, 'readonly', (os) => os.get(key));
const dbGetAll = (store) => dbRequest(store, 'readonly', (os) => os.getAll());
const dbDelete = (store, key) => dbRequest(store, 'readwrite', (os) => os.delete(key));
const dbClear = (store) => dbRequest(store, 'readwrite', (os) => os.clear());

// たくさんのデータを一度に追加する（GPXの取り込みなど）
async function dbAddMany(storeName, items) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const os = tx.objectStore(storeName);
    items.forEach((item) => os.add(item));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// 中身を全部入れ替える。1回の処理で行うので、途中で失敗しても元のデータは消えない
async function dbReplaceAll(storeName, items) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const os = tx.objectStore(storeName);
    os.clear();
    items.forEach((item) => os.put(item));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
