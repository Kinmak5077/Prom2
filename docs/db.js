const DB_NAME = "SmartTrailRadarDB";
const DB_VERSION = 1;
const STORE_PROFILE = "user_profile";
const STORE_WEATHER = "weather_cache";

function openTrailDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_PROFILE)) {
        db.createObjectStore(STORE_PROFILE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_WEATHER)) {
        db.createObjectStore(STORE_WEATHER, { keyPath: "id" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveToStore(storeName, record) {
  const db = await openTrailDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function getFromStore(storeName, id) {
  const db = await openTrailDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

window.TrailDB = {
  saveProfile: (profile) => saveToStore(STORE_PROFILE, { id: "current", ...profile }),
  getProfile: () => getFromStore(STORE_PROFILE, "current"),
  saveWeather: (weather) => saveToStore(STORE_WEATHER, { id: "latest", ...weather }),
  getWeather: () => getFromStore(STORE_WEATHER, "latest")
};