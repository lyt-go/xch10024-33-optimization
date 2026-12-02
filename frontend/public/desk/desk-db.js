// 移动工作台的本机确认日志存储：IndexedDB field-notebook-v1 / observations。
// 库名、版本、store 名与 keyPath 与升级前完全一致，旧日志可直接读取。
import { DB_NAME, DB_VERSION, OBSERVATIONS_STORE } from "./desk-model.js";

let dbPromise = null;

export function openObservationDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OBSERVATIONS_STORE)) {
        db.createObjectStore(OBSERVATIONS_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("本机日志数据库打开失败"));
  });
  // 打开失败后允许后续重试重新打开。
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function txPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("本机存储事务已中止"));
    tx.onerror = () => reject(tx.error || new Error("本机存储事务失败"));
  });
}

export async function getAllObservations() {
  const db = await openObservationDb();
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(OBSERVATIONS_STORE, "readonly")
      .objectStore(OBSERVATIONS_STORE)
      .getAll();
    request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : []);
    request.onerror = () => reject(request.error || new Error("本机日志读取失败"));
  });
}

/** 写入（put）一条已确认观察；失败时 reject，调用方保留表单与草稿。 */
export async function putObservation(row) {
  const db = await openObservationDb();
  const tx = db.transaction(OBSERVATIONS_STORE, "readwrite");
  try {
    const store = tx.objectStore(OBSERVATIONS_STORE);
    const request = store.put(row);
    request.onerror = () => {
      // 事务的 onabort 会给出更完整的错误；这里保证请求级错误也有监听。
    };
    await txPromise(tx);
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // 事务可能已经结束。
    }
    throw error;
  }
  return row;
}
