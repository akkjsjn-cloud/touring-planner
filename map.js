'use strict';

// ===== 地図（フェーズ2） =====
// app.js の state / save / num / escapeHtml / renderDays / updateTotals を使う

const GEOCODE_STORAGE = 'touring-planner-geocode'; // 地名→座標の保存先（キャッシュ）
const ORS_KEY_STORAGE = 'touring-planner-ors-key'; // APIキーの保存先（この端末だけ）
const DAY_COLORS = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#8b5cf6', '#0891b2', '#db2777'];
const ROAD_FACTOR = 1.3; // 直線距離から道のりを概算するときの倍率

let map = null;
let routeLayer = null;

// ----- 保存まわり -----

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    console.warn('保存に失敗しました', e);
  }
}

const geocodeCache = loadJson(GEOCODE_STORAGE, {});

function getOrsKey() {
  try {
    return localStorage.getItem(ORS_KEY_STORAGE) || '';
  } catch (e) {
    return '';
  }
}

function setOrsKey(key) {
  try {
    localStorage.setItem(ORS_KEY_STORAGE, key);
  } catch (e) {
    console.warn('APIキーを保存できませんでした', e);
  }
}

// ----- 小さな道具 -----

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setStatus(text, isError = false) {
  const el = document.getElementById('map-status');
  el.textContent = text;
  el.classList.toggle('minus', isError);
}

// 「A→B・C→D」を ["A", "B", "C", "D"] にする
function parsePoints(route) {
  return String(route).split(/→|->|・/).map((s) => s.trim()).filter(Boolean);
}

// 各日の地点リストを作る。前日の最後の地点から出発したことにする
// （地点が1つしかない日＝休養日などは null）
function buildDayPoints() {
  let prevLast = null;
  return state.days.map((day) => {
    let points = parsePoints(day.route);
    if (points.length < 2) return null;
    if (prevLast && points[0] !== prevLast) points = [prevLast, ...points];
    prevLast = points[points.length - 1];
    return points;
  });
}

// 2点間の直線距離（km）。ハバーサインの公式
function haversineKm([lat1, lng1], [lat2, lng2]) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// OpenRouteService が返す「エンコードされた線」を座標の配列に戻す
function decodePolyline(str) {
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < str.length) {
    for (const axis of ['lat', 'lng']) {
      let result = 0;
      let shift = 0;
      let byte;
      do {
        byte = str.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 'lat') lat += delta; else lng += delta;
    }
    coords.push([lat / 1e5, lng / 1e5]);
  }
  return coords;
}

// ----- 外部API -----

// 地名を座標にする（Nominatim）。利用規約により1秒に1回まで
let lastGeocodeAt = 0;
async function geocode(name) {
  if (geocodeCache[name]) return geocodeCache[name];

  const wait = 1100 - (Date.now() - lastGeocodeAt);
  if (wait > 0) await sleep(wait);
  lastGeocodeAt = Date.now();

  const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1'
    + `&countrycodes=jp&accept-language=ja&q=${encodeURIComponent(name)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`地点の検索に失敗しました（${res.status}）`);
  const data = await res.json();
  if (!data.length) return null;

  const pos = [Number(data[0].lat), Number(data[0].lon)];
  geocodeCache[name] = pos;
  saveJson(GEOCODE_STORAGE, geocodeCache);
  return pos;
}

// 道のりを計算する（OpenRouteService）
async function fetchRoute(coords, avoidHighways) {
  const body = { coordinates: coords.map(([lat, lng]) => [lng, lat]) };
  if (avoidHighways) body.options = { avoid_features: ['highways'] };

  const res = await fetch('https://api.heigit.org/openrouteservice/v2/directions/driving-car', {
    method: 'POST',
    headers: { Authorization: getOrsKey(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 401 || res.status === 403) throw new Error('APIキーが正しくないようです');
  if (!res.ok) throw new Error(`ルートの計算に失敗しました（${res.status}）`);

  const route = (await res.json()).routes[0];
  return {
    km: route.summary.distance / 1000,
    minutes: Math.round(route.summary.duration / 60),
    geometry: route.geometry,
  };
}

// ----- 計算のメイン -----

async function calcAllRoutes() {
  const button = document.getElementById('calc-routes');
  button.disabled = true;
  try {
    const dayPoints = buildDayPoints();

    // 1. 地名を座標にする
    const names = [...new Set(dayPoints.filter(Boolean).flat())];
    const failed = [];
    for (let i = 0; i < names.length; i++) {
      setStatus(`地点を検索中… ${i + 1}/${names.length}（${names[i]}）`);
      if (!(await geocode(names[i]))) failed.push(names[i]);
    }

    // 2. 日ごとに距離を出す
    const useRoute = getOrsKey() !== '';
    let done = 0;
    for (let i = 0; i < state.days.length; i++) {
      const points = dayPoints[i];
      if (!points || points.some((n) => failed.includes(n))) continue;
      const coords = points.map((n) => geocodeCache[n]);
      const day = state.days[i];

      if (useRoute) {
        setStatus(`ルートを計算中… ${i + 1}日目`);
        // 高速代を入れた日は高速も使う。それ以外は下道
        const r = await fetchRoute(coords, num(day.toll) === 0);
        day.km = Math.round(r.km);
        day.minutes = r.minutes;
        day.geometry = { type: 'encoded', data: r.geometry };
        day.kmSource = 'route';
      } else {
        let km = 0;
        for (let j = 1; j < coords.length; j++) km += haversineKm(coords[j - 1], coords[j]);
        day.km = Math.round(km * ROAD_FACTOR);
        day.minutes = null;
        day.geometry = { type: 'line', data: coords };
        day.kmSource = 'estimate';
      }
      done++;
    }

    save();
    renderDays();
    updateTotals();
    drawRoutes();

    let message = `${done}日分の距離を計算しました。`;
    if (!useRoute) message += 'APIキーがないので、直線距離から概算しています。';
    if (failed.length) message += ` 見つからなかった地点：${failed.join('、')}（地名を変えてみてください）`;
    setStatus(message, failed.length > 0);
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    button.disabled = false;
  }
}

// ----- 地図の描画 -----

function drawRoutes() {
  if (!map) return;
  routeLayer.clearLayers();

  state.days.forEach((day, i) => {
    const g = day.geometry;
    if (!g) return;
    const latlngs = g.type === 'encoded' ? decodePolyline(g.data) : g.data;
    if (latlngs.length < 2) return;

    const color = DAY_COLORS[i % DAY_COLORS.length];
    L.polyline(latlngs, {
      color,
      weight: 4,
      opacity: 0.85,
      dashArray: g.type === 'line' ? '6 6' : null, // 概算は点線
    }).bindPopup(`${i + 1}日目：${escapeHtml(day.route)}`).addTo(routeLayer);

    // その日のゴール地点
    L.circleMarker(latlngs[latlngs.length - 1], {
      radius: 6, color, weight: 3, fillColor: '#fff', fillOpacity: 1,
    }).bindTooltip(`${i + 1}日目`).addTo(routeLayer);
  });

  if (routeLayer.getLayers().length) {
    map.fitBounds(routeLayer.getBounds(), { padding: [20, 20] });
  }
}

function initMap() {
  // APIキーの欄
  const keyInput = document.getElementById('ors-key');
  keyInput.value = getOrsKey();
  keyInput.addEventListener('change', () => setOrsKey(keyInput.value.trim()));

  document.getElementById('calc-routes').addEventListener('click', calcAllRoutes);

  if (typeof L === 'undefined') {
    setStatus('地図を読み込めませんでした。通信状態を確認してください。', true);
    return;
  }

  map = L.map('map').setView([36.2, 138.25], 5);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
      + ' | ルート: &copy; openrouteservice.org by HeiGIT',
  }).addTo(map);
  routeLayer = L.featureGroup().addTo(map);
  drawRoutes();
}

initMap();
