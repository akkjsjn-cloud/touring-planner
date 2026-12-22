'use strict';

// ===== 地図（フェーズ2） =====
// app.js の state / save / num / escapeHtml / renderDays / updateTotals と、
// mapview.js の MV（OpenStreetMapとGoogleマップの切り替え口）を使う
// initMap() は main.js から呼ばれる

const GEOCODE_STORAGE = 'touring-planner-geocode-v2'; // 地名→候補の保存先（キャッシュ）
const ORS_KEY_STORAGE = 'touring-planner-ors-key';    // APIキーの保存先（この端末だけ）
const DAY_COLORS = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#8b5cf6', '#0891b2', '#db2777'];
const ROAD_FACTOR = 1.3;     // 直線距離から道のりを概算するときの倍率
const SUSPICIOUS_KM = 250;   // 隣どうしの地点がこれ以上離れていたら「地名の間違いかも」と知らせる

// 地図の上のグループ（地図の準備ができるまでは null）
let routeLayer = null;   // 日程のルート
let spotLayer = null;    // 自分で登録したスポット（poi.js）
let poiLayer = null;     // 周辺検索の結果（poi.js）
let lineLayer = null;    // マイマップから取り込んだ線（poi.js）
let trackLayer = null;   // 走った記録（tracking.js）
let missionLayer = null; // ミッションの目的地と写真（missions.js）
let posLayer = null;     // 現在地（tracking.js）
let dayLayers = [];      // 日ごとのルート（「地図で見る」で使う）
let wholeRouteSoon = false; // 次に地図を開いたとき、ルート全体を見せるか
let firstViewDone = false; // 開いたときの最初の場所を決めたか
let pendingFocus = null; // 地図が表示されたらズームしたい日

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

let geocodeCache = loadJson(GEOCODE_STORAGE, {});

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

// 「若狭(福井)」→ 検索用の「若狭 福井」にする
function toQuery(name) {
  const m = name.match(/^(.+?)[(（](.+?)[)）]$/);
  return m ? `${m[1]} ${m[2]}` : name;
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

// 検索結果を保存するときの名前。GoogleとOpenStreetMapの結果は混ぜない
// （Googleの規約で、Googleの検索結果はGoogleの地図で使うことになっているため）
function cacheKey(name, near = null) {
  const prefix = MV.usingGoogle() ? 'g:' : '';
  return prefix + (near ? `${name}@${near[0].toFixed(1)},${near[1].toFixed(1)}` : name);
}

// 位置がわかっている場所（登録したスポットと、自動プランの名所データ）。
// 検索すると同じ名前の別の場所になることがあるので、こちらを先に使う
function knownPlace(name) {
  const spot = state.spots.find((s) => safeName(s.name) === name);
  if (spot) return { lat: spot.lat, lng: spot.lng, label: spot.name };
  const place = PLACE_BY_NAME[name] || PLACES.find((p) => safeName(p.name) === name);
  return place ? { lat: place.lat, lng: place.lng, label: `${place.name}, ${place.pref}` } : null;
}

function cachedCandidates(name) {
  const known = knownPlace(name);
  if (known) return [known];
  return geocodeCache[cacheKey(name)] || [];
}

// 地名の候補を最大5件もらう（GoogleマップかNominatim）
// near を渡すと、その地点のまわり（約150km四方）で探す
let lastGeocodeAt = 0;
async function geocodeCandidates(name, near = null) {
  const known = near ? null : knownPlace(name); // near のときは、近くの別の場所を探している
  if (known) return [known];
  const key = cacheKey(name, near);
  if (geocodeCache[key]) return geocodeCache[key];

  if (MV.usingGoogle()) {
    const candidates = await googleGeocode(toQuery(name), near);
    geocodeCache[key] = candidates;
    saveJson(GEOCODE_STORAGE, geocodeCache);
    return candidates;
  }

  // Nominatimは利用規約により1秒に1回まで
  const wait = 1100 - (Date.now() - lastGeocodeAt);
  if (wait > 0) await sleep(wait);
  lastGeocodeAt = Date.now();

  let url = 'https://nominatim.openstreetmap.org/search?format=json&limit=5'
    + `&countrycodes=jp&accept-language=ja&q=${encodeURIComponent(toQuery(name))}`;
  if (near) {
    const [lat, lng] = near;
    url += `&viewbox=${lng - 1.5},${lat + 1.5},${lng + 1.5},${lat - 1.5}&bounded=1`;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`地点の検索に失敗しました（${res.status}）`);
  const data = await res.json();

  const candidates = data.map((d) => ({
    lat: Number(d.lat),
    lng: Number(d.lon),
    label: d.display_name,
  }));
  geocodeCache[key] = candidates;
  saveJson(GEOCODE_STORAGE, geocodeCache);
  return candidates;
}

// 候補の中から、ひとつ前の地点にいちばん近いものを選ぶ
// （同じ名前の場所がほかの県にあっても、ルートの流れに合うほうを選べる）
function pickNearest(candidates, prev) {
  if (!prev) return candidates[0];
  return candidates.reduce((best, c) => (
    haversineKm(prev, [c.lat, c.lng]) < haversineKm(prev, [best.lat, best.lng]) ? c : best
  ));
}

// 場所がはっきりわかっている地名を登録する（スポットや自動プランの地点）
// こうしておくと、同じ名前の別の場所に飛ばない
function rememberPlace(name, lat, lng) {
  geocodeCache[name] = [{ lat, lng, label: name }];
  geocodeCache[`g:${name}`] = [{ lat, lng, label: name }];
  saveJson(GEOCODE_STORAGE, geocodeCache);
}

// 道のりを計算する（GoogleマップかOpenRouteService）
async function fetchRoute(coords, avoidHighways) {
  // フェリーを使うかは設定で選べる（使わないと、島や湖の対岸には行けない）
  const avoidFerries = !state.settings.allowFerries;
  if (MV.usingGoogle()) return googleRoute(coords, avoidHighways, avoidFerries);
  return fetchOrsRoute(coords, avoidHighways, avoidFerries);
}

function canCalcRoute() {
  return MV.usingGoogle() || getOrsKey() !== '';
}

async function fetchOrsRoute(coords, avoidHighways, avoidFerries) {
  const body = {
    coordinates: coords.map(([lat, lng]) => [lng, lat]),
    // 地名の検索結果は、湖や山・島の真ん中など道路から離れた場所になることがある。
    // -1 は「どれだけ離れていても、いちばん近い道路から計算する」という意味
    radiuses: coords.map(() => -1),
  };
  // 高速代がない日は高速を使わない。フェリーは設定で使わないことにしていれば使わない
  const avoid = [];
  if (avoidHighways) avoid.push('highways');
  if (avoidFerries) avoid.push('ferries');
  if (avoid.length) body.options = { avoid_features: avoid };

  const res = await fetch('https://api.heigit.org/openrouteservice/v2/directions/driving-car/json', {
    method: 'POST',
    headers: { Authorization: getOrsKey(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 401 || res.status === 403) throw new Error('APIキーが正しくないか、使える回数を超えたようです');
  if (!res.ok) {
    // サーバーからのエラーの説明があれば一緒に出す
    let detail = '';
    try {
      const err = (await res.json()).error;
      detail = typeof err === 'string' ? err : (err && err.message) || '';
    } catch (e) { /* 説明なし */ }
    throw new Error(`ルートの計算に失敗しました（${res.status}${detail ? `：${detail}` : ''}）`);
  }

  const route = (await res.json()).routes[0];
  return {
    km: route.summary.distance / 1000,
    minutes: Math.round(route.summary.duration / 60),
    geometry: route.geometry,
    raw: route, // 曲がる場所などの詳しい情報（nav.js で使う）
  };
}

// ----- 計算のメイン -----

// 経由地と、地図をなぞって決めた「通る点」（via）を、通る順番に並べる
function flatCoords(points) {
  return points.flatMap((p, k) => [p.pos, ...(k < points.length - 1 ? p.via || [] : [])]);
}

// 計算し直すときに、なぞって決めた点を引き継ぐ（前後の経由地が同じ区間だけ）
function keepVias(before, points) {
  return points.map((p, k) => {
    const next = points[k + 1];
    const old = next && (before || []).find((q, j) => q.via && before[j + 1] && q.name === p.name && before[j + 1].name === next.name);
    return old ? { ...p, via: old.via } : p;
  });
}

// 1日分の道のりを計算して、日程に入れる。道のりを出せなかったときは概算にして、理由を返す
async function calcDayRoute(day, points, useRoute) {
  const coords = flatCoords(points);
  let straight = 0;
  for (let j = 1; j < coords.length; j++) straight += haversineKm(coords[j - 1], coords[j]);
  day.points = points; // どの場所に決まったか（地図の確認用）

  let error = null;
  if (useRoute) {
    try {
      // 高速代を入れた日は高速も使う。それ以外は下道
      const r = await fetchRoute(coords, num(day.toll) === 0);
      // 直線距離の3倍以上の道のりは、どこかの地点がおかしい可能性が高い
      if (r.km > Math.max(straight * 3, straight + 50)) {
        throw new Error(`道のり${Math.round(r.km)}kmは直線距離${Math.round(straight)}kmに比べて長すぎます。地図で地点を確認してください`);
      }
      day.km = Math.round(r.km);
      day.minutes = r.minutes;
      day.geometry = { type: 'encoded', data: r.geometry };
      day.kmSource = 'route';
      return null;
    } catch (err) {
      // APIキーの問題なら全部止める。それ以外は、その日だけ概算にして続ける
      if (/APIキー/.test(err.message)) throw err;
      error = err.message;
    }
  }
  day.km = Math.round(straight * ROAD_FACTOR);
  day.minutes = null;
  day.geometry = { type: 'line', data: coords };
  day.kmSource = 'estimate';
  return error;
}

// ----- 現在地からのルート -----
// ボタンを押した日だけ、出発地を現在地に変えて計算する。計画のルートは day.planned に残しておく

const ROUTE_FIELDS = ['km', 'minutes', 'geometry', 'points', 'kmSource'];

async function routeFromHere(i) {
  const day = state.days[i];
  const before = Object.fromEntries(ROUTE_FIELDS.map((f) => [f, day[f] ?? null]));
  const base = day.planned || before;
  location.hash = '#map';
  setStatus('現在地を調べています…');
  try {
    const here = await getPositionOnce();
    let targets = base.points ? base.points.slice(1) : [];
    if (!targets.length) {
      // まだ計算していない日は、地名から場所を調べる
      const names = buildDayPoints()[i];
      let prev = here;
      for (const name of names ? names.slice(1) : parsePoints(day.route)) {
        const candidates = await geocodeCandidates(name);
        if (!candidates.length) throw new Error(`「${name}」が見つかりませんでした`);
        const best = pickNearest(candidates, prev);
        prev = [best.lat, best.lng];
        targets.push({ name, label: best.label, pos: prev });
      }
    }
    if (!targets.length) throw new Error('この日のルート欄に行き先を入れてください');
    if (!state.days.includes(day)) return; // 待っている間に日が削除された

    setStatus('現在地からのルートを計算中…');
    const points = [{ name: '現在地', label: '現在地', pos: here }, ...targets];
    const error = await calcDayRoute(day, points, canCalcRoute());
    day.planned = base;
    finishDayRoute(day);
    setStatus(`${state.days.indexOf(day) + 1}日目を現在地からのルートにしました（${day.km}km）。日程の「計画に戻す」で元に戻せます。${error ? `道のりを出せず概算です：${error}` : ''}`, Boolean(error));
    suggestSightsAfterRoute([day], !error);
  } catch (e) {
    Object.assign(day, before);
    setStatus(e.message, true);
  }
}

function restorePlannedRoute(i) {
  const day = state.days[i];
  if (!day.planned) return;
  Object.assign(day, day.planned);
  day.planned = null;
  finishDayRoute(day);
  setStatus(`${i + 1}日目を計画のルートに戻しました。`);
}

function finishDayRoute(day) {
  save();
  renderDays();
  updateTotals();
  drawRoutes(false);
  const layer = dayLayers[state.days.indexOf(day)];
  if (layer) MV.fitLayers([layer], 40);
}

async function calcAllRoutes() {
  const button = document.getElementById('calc-routes');
  button.disabled = true;
  try {
    const dayPoints = buildDayPoints();

    // 1. 地名の候補を集める
    const names = [...new Set(dayPoints.filter(Boolean).flat())];
    for (let i = 0; i < names.length; i++) {
      setStatus(`地点を検索中… ${i + 1}/${names.length}（${names[i]}）`);
      await geocodeCandidates(names[i]);
    }

    // 2. ルートの流れに沿って、各地点の候補を1つに決める
    const failed = new Set();
    const warnings = [];
    let prev = null;
    let missed = 0; // 続けて決められなかった地点の数
    const resolved = [];
    for (let i = 0; i < dayPoints.length; i++) {
      const points = dayPoints[i];
      resolved[i] = null;
      if (!points) continue;
      const result = [];
      let ok = true;
      for (const name of points) {
        const candidates = cachedCandidates(name);
        if (!candidates.length) {
          failed.add(name);
          missed++;
          ok = false;
          break;
        }
        let best = pickNearest(candidates, prev);
        // 途中の地点を決められなかったときは、そのぶん離れていてもよいことにする
        // （そうしないと、1か所の間違いで、その先の日が全部計算できなくなる）
        const limitKm = SUSPICIOUS_KM * (missed + 1);
        // ひとつ前の地点から遠すぎるときは、前の地点のまわりだけでもう一度探す
        if (prev && haversineKm(prev, [best.lat, best.lng]) > limitKm) {
          setStatus(`「${name}」を近くで探し直しています…`);
          const nearby = await geocodeCandidates(name, prev);
          if (nearby.length) best = pickNearest(nearby, prev);
        }
        const pos = [best.lat, best.lng];
        // それでも遠すぎる場所は、間違いの可能性が高いので計算しない
        if (prev && haversineKm(prev, pos) > limitKm) {
          missed++;
          warnings.push(`${i + 1}日目の「${name}」（${best.label.split(',').slice(0, 2).join(',')}）`);
          ok = false;
          break;
        }
        result.push({ name, label: best.label, pos });
        prev = pos;
        missed = 0;
      }
      if (ok) resolved[i] = result;
    }

    // 3. 日ごとに距離を出す
    const useRoute = canCalcRoute();
    const routeErrors = [];
    let done = 0;
    for (let i = 0; i < state.days.length; i++) {
      const points = resolved[i];
      if (!points) continue;
      if (useRoute) setStatus(`ルートを計算中… ${i + 1}日目`);
      const error = await calcDayRoute(state.days[i], keepVias((state.days[i].planned || state.days[i]).points, points), useRoute);
      if (error) routeErrors.push(`${i + 1}日目（${error}）`);
      state.days[i].planned = null; // 「現在地から」のルートは、計画のルートに戻る
      done++;
    }

    save();
    renderDays();
    updateTotals();
    drawRoutes();

    let message = `${done}日分の距離を計算しました。`;
    if (!useRoute) message += 'APIキーがないので、直線距離から概算しています。';
    if (routeErrors.length) message += ` 道のりを出せず概算にした日：${routeErrors.join('、')}。`;
    if (failed.size) message += ` 見つからなかった地点：${[...failed].join('、')}。`;
    if (warnings.length) message += ` 場所が離れすぎていて計算しなかった地点：${warnings.join('、')}。`;
    if (failed.size || warnings.length) message += '地名を変えるか「若狭(福井)」のように県名を付けてください。';
    const problem = failed.size > 0 || warnings.length > 0 || routeErrors.length > 0;
    setStatus(message, problem);
    if (done) suggestSightsAfterRoute(state.days, !problem);
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    button.disabled = false;
  }
}

// ----- 地図の描画 -----

function drawRoutes(fit = true) {
  if (!MV.ready) return;
  routeLayer.clear();
  dayLayers = [];

  state.days.forEach((day, i) => {
    const g = day.geometry;
    if (!g) return;
    const latlngs = g.type === 'encoded' ? decodePolyline(g.data) : g.data;
    if (latlngs.length < 2) return;

    const color = DAY_COLORS[i % DAY_COLORS.length];
    const group = MV.layer(); // その日の線と点（「地図で見る」で使う）

    group.add(MV.line(routeLayer, latlngs, {
      color,
      dash: g.type === 'line', // 概算は点線
      popup: `${i + 1}日目：${escapeHtml(day.route)}${navLinks(i)}`,
    }));

    // 経由地（タップすると、どの場所に決まったかがわかる）
    (day.points || []).forEach((p, j) => {
      const isGoal = j === day.points.length - 1;
      const size = isGoal ? 16 : 10;
      group.add(MV.marker(routeLayer, p.pos, {
        html: `<div class="route-dot" style="border-color:${color}"></div>`,
        size: [size, size],
        popup: `${i + 1}日目 ${escapeHtml(p.name)}<br><small>${escapeHtml(p.label)}</small>${streetViewLink(p.pos, p.name, p.label)}`,
      }));
    });

    dayLayers[i] = group;
  });

  if (fit && !routeLayer.isEmpty()) MV.fitLayers([routeLayer]);
}

// ナビアプリで開くリンク（日程のカードと、地図のポップアップで使う）
function navLinks(i) {
  const day = state.days[i];
  const points = day.points && day.points.length >= 2
    ? day.points
    : parsePoints(day.route).map((name) => ({ name }));
  if (points.length < 2) return '';
  return `<div class="nav-links">
    <a href="${googleMapsUrl(points)}" target="_blank" rel="noopener">Googleマップで開く</a>
    <a href="${appleMapsUrl(points)}" target="_blank" rel="noopener">Appleマップで開く</a>
  </div>`;
}

// 指定した日のルートにズームする（日程ページの「地図で見る」）
function focusDay(i) {
  pendingFocus = i;
}

function applyFocus() {
  if (pendingFocus === null || !MV.ready) return;
  const layer = dayLayers[pendingFocus];
  pendingFocus = null;
  if (layer) {
    MV.fitLayers([layer], 40);
  } else {
    setStatus('この日はまだ地図に出ていません。「地名から距離を計算」を押してください。');
  }
}

// 日程を作り直したときに、ルート全体を見せる。地図が隠れていれば、次に開いたときにする
function showWholeRoute() {
  if (!MV.ready) return;
  wholeRouteSoon = !document.getElementById('map').offsetWidth;
  if (!wholeRouteSoon && !routeLayer.isEmpty()) MV.fitLayers([routeLayer]);
}

// 開いたときに、最初に見せる場所を決める。
// 前に見ていた場所 → 今日（旅の間）か1日目のルート の順。
// 全部の日を入れると、本州一周のような輪のルートでは真ん中の海が出てしまうため、1日分だけにする。
// 地図が隠れている間は大きさがわからないので、地図のページが出たときに1回だけ動かす
function showFirstView() {
  if (firstViewDone || !document.getElementById('map').offsetWidth) return;
  firstViewDone = true;
  const last = loadLastView();
  if (last) {
    MV.setView(last.pos, last.zoom);
  } else {
    const layer = dayLayers[todayIndex()] || dayLayers.find(Boolean);
    if (layer) MV.fitLayers([layer], 40);
  }
  MV.onViewChange(() => {
    if (document.getElementById('map').offsetWidth) saveLastView(MV.getCenter(), MV.getZoom());
  });
}

// 地図のページが表示されたとき（app.js から呼ばれる）
function onMapShown() {
  if (!MV.ready) return;
  MV.resize(); // 隠れていた間の大きさを計算し直す
  showFirstView();
  if (wholeRouteSoon) showWholeRoute();
  applyFocus();
}

// Googleマップの設定欄（設定ページ）
function initGoogleSettings() {
  const use = document.getElementById('google-use');
  const key = document.getElementById('google-key');
  const mapId = document.getElementById('google-map-id');
  use.checked = MV.google.use;
  key.value = MV.google.key;
  mapId.value = MV.google.mapId;
  document.getElementById('google-save').addEventListener('click', () => {
    const next = { use: use.checked, key: key.value.trim(), mapId: mapId.value.trim() };
    // 地図の種類を変えるときは、前の地図で出したルートを消す
    // （Googleの規約で、Googleの結果をほかの地図に表示できないため）
    if ((next.use && next.key !== '') !== MV.usingGoogle()) {
      state.days.forEach((day) => {
        day.geometry = null;
        day.points = null;
        day.minutes = null;
        day.planned = null;
      });
      Object.keys(geocodeCache).filter((k) => k.startsWith('g:')).forEach((k) => delete geocodeCache[k]);
      saveJson(GEOCODE_STORAGE, geocodeCache);
      save();
    }
    saveGoogleSettings(next);
    location.reload(); // 地図を作り直すため、読み込み直す
  });
  document.getElementById('map-provider').textContent = MV.usingGoogle()
    ? '今の地図：Googleマップ' : '今の地図：OpenStreetMap';
}

async function initMap() {
  // 前の版の検索結果（間違った場所が入っていることがある）を消す
  try { localStorage.removeItem('touring-planner-geocode'); } catch (e) { /* 何もしない */ }

  // 国の真ん中に決まってしまった検索結果が残っていたら消す
  Object.keys(geocodeCache).forEach((k) => {
    if (geocodeCache[k].some((c) => isWholeCountry(c.label))) delete geocodeCache[k];
  });

  // APIキーの欄（設定ページ）
  const keyInput = document.getElementById('ors-key');
  keyInput.value = getOrsKey();
  keyInput.addEventListener('change', () => setOrsKey(keyInput.value.trim()));

  // 地点の検索結果をリセット（間違った場所が保存されてしまったとき用）
  document.getElementById('clear-geocode').addEventListener('click', () => {
    geocodeCache = {};
    saveJson(GEOCODE_STORAGE, geocodeCache);
    alert('地点の検索結果をリセットしました。もう一度「地名から距離を計算」を押してください。');
  });

  document.getElementById('calc-routes').addEventListener('click', calcAllRoutes);

  try {
    await MV.init('map');
  } catch (e) {
    setStatus(e.message, true);
    initGoogleSettings();
    return;
  }
  initGoogleSettings();

  lineLayer = MV.layer();
  routeLayer = MV.layer();
  trackLayer = MV.layer();
  spotLayer = MV.layer();
  missionLayer = MV.layer();
  poiLayer = MV.layer();
  posLayer = MV.layer();
  drawRoutes(false);
  onMapShown();
}
