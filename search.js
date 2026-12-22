'use strict';

// ===== お店・施設の検索 =====
// Googleマップのとき … Google（Places API）
// OpenStreetMapのとき … Yahoo!ローカルサーチ
//
// どちらも規約で結果の保存が制限されているので、検索結果はその場で表示するだけにして、
// localStorage や IndexedDB には入れない（スポットへの追加ボタンも付けない）。
// 残したい場所は、📌ボタンで地図をタップするか、スポットのページで名前から登録する。

const YAHOO_KEY = 'touring-planner-yahoo';
const YAHOO_URL = 'https://map.yahooapis.jp/search/local/V1/localSearch';
const WIDE_ZOOM = 9;       // これより広く見ているときは、場所を絞らず全国から探す

let searchLayer = null;
let searchResults = [];
let searchSession = 0;     // 続けて検索したとき、古い結果を捨てるための番号

function yahooAppId() {
  try {
    return localStorage.getItem(YAHOO_KEY) || '';
  } catch (e) {
    return '';
  }
}

// ----- 検索 -----

async function searchGooglePlaces(query, center) {
  const { Place } = await window.google.maps.importLibrary('places');
  const request = {
    textQuery: query,
    // 必要な項目だけを頼む（項目によって料金の区分が変わるため）
    fields: ['id', 'displayName', 'formattedAddress', 'location'],
    language: 'ja',
    region: 'jp',
    maxResultCount: 20,
  };
  if (center) request.locationBias = { center: { lat: center[0], lng: center[1] }, radius: 20000 };
  let places;
  try {
    ({ places } = await Place.searchByText(request));
  } catch (e) {
    throw new Error(`Googleの検索に失敗しました。Google Cloudで「Places API (New)」を有効にして、APIキーの制限にも追加してください（${e.message}）`);
  }
  return (places || []).filter((p) => p.location).map((p) => ({
    name: p.displayName,
    address: p.formattedAddress || '',
    lat: p.location.lat(),
    lng: p.location.lng(),
    placeId: p.id,
  }));
}

async function yahooRequest(query, center) {
  const params = {
    appid: yahooAppId(), query, output: 'json', results: '50', group: 'gid', sort: 'hybrid',
  };
  if (center) Object.assign(params, { lat: center[0].toFixed(6), lon: center[1].toFixed(6), dist: '20' });
  const data = await jsonp(
    `${YAHOO_URL}?${new URLSearchParams(params)}`,
    'Yahoo!の検索に失敗しました。設定のClient IDが正しいか確認してください',
  );
  if (data.Error) throw new Error(`Yahoo!の検索に失敗しました（${data.Error.Message || ''}）`);
  return [].concat(data.Feature || []).map((f) => {
    const [lng, lat] = String((f.Geometry || {}).Coordinates || '').split(',').map(Number);
    const property = f.Property || {};
    const genre = [].concat(property.Genre || [])[0];
    return { name: f.Name, address: property.Address || '', tel: property.Tel1 || '', genre: genre ? genre.Name : '', lat, lng };
  }).filter((p) => p.name && Number.isFinite(p.lat) && Number.isFinite(p.lng));
}

async function searchYahoo(query, center) {
  if (!yahooAppId()) throw new Error('設定の「お店・施設の検索」に、Yahoo!のClient IDを入れてください');
  const near = await yahooRequest(query, center);
  // 近くになければ、全国から探す
  return near.length || !center ? near : yahooRequest(query, null);
}

async function runPlaceSearch(query) {
  const q = query.trim();
  if (!q || !MV.ready || !searchLayer) return;
  const session = ++searchSession;
  const center = MV.getZoom() >= WIDE_ZOOM ? MV.getCenter() : null;
  document.getElementById('place-query').blur(); // キーボードを閉じる
  document.getElementById('poi-menu').hidden = true;
  if (!document.getElementById('review-panel').hidden) closeReview();
  closeSights();
  closeDraw();
  showSearchPanel(`「${q}」を検索中…`);
  try {
    const results = await (MV.usingGoogle() ? searchGooglePlaces(q, center) : searchYahoo(q, center));
    if (session !== searchSession) return;
    // 現在地がわかれば現在地から、わからなければ地図の中心からの直線距離を出す
    const base = tracking && lastFix ? [lastFix.lat, lastFix.lng] : MV.getCenter();
    searchResults = results.map((p) => ({ ...p, km: haversineKm(base, [p.lat, p.lng]) }));
    drawSearchResults();
    showSearchPanel(searchResults.length
      ? `「${q}」${searchResults.length}件（${tracking && lastFix ? '現在地' : '地図の中心'}からの直線距離）`
      : `「${q}」は見つかりませんでした。別の言葉で試してください。`);
  } catch (e) {
    if (session !== searchSession) return;
    searchResults = [];
    drawSearchResults();
    showSearchPanel(e.message, true);
  }
}

// ----- 表示 -----

function placeUrl(p) {
  const params = new URLSearchParams({ api: '1', query: p.placeId ? `${p.lat},${p.lng}` : `${p.name} ${p.address}` });
  if (p.placeId) params.set('query_place_id', p.placeId);
  return `https://www.google.com/maps/search/?${params}`;
}

function placeActions(p, k) {
  return `<span class="place-actions">
    ${MV.usingGoogle()
    ? `<a href="https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}&travelmode=driving" target="_blank" rel="noopener">🧭 ナビ</a>`
    : `<button type="button" class="link" data-place-nav="${k}">🧭 ナビ</button>`}
    <a href="${escapeHtml(placeUrl(p))}" target="_blank" rel="noopener">Googleマップで詳しく</a></span>`;
}

function drawSearchResults() {
  searchLayer.clear();
  searchResults.forEach((p, k) => {
    MV.marker(searchLayer, [p.lat, p.lng], {
      html: `<div class="search-pin">${k + 1}</div>`,
      size: [26, 26],
      zIndex: 500,
      popup: `<b>${escapeHtml(p.name)}</b><br><small>${escapeHtml(p.address)}</small><br>${placeActions(p, k)}`,
      onPopupOpen: (el) => el.querySelectorAll('[data-place-nav]').forEach((b) => {
        b.addEventListener('click', () => navToPlace(k));
      }),
    });
  });
  // 近い順に10件が見えるようにする（遠い1件のために地図が広がりすぎないように）
  const near = [...searchResults].sort((a, b) => a.km - b.km).slice(0, 10);
  if (near.length === 1) MV.setView([near[0].lat, near[0].lng], 15);
  else if (near.length) MV.provider.fit(near.map((p) => [p.lat, p.lng]), 50);
}

function showSearchPanel(message, isError = false) {
  document.body.classList.add('searching');
  document.getElementById('search-panel').hidden = false;
  const title = document.getElementById('search-title');
  title.textContent = message;
  title.classList.toggle('minus', isError);
  const list = document.getElementById('search-list');
  list.innerHTML = /検索中…$/.test(message) || isError ? '' : searchResults.map((p, k) => `
    <div class="expense-row">
      <span class="search-pin">${k + 1}</span>
      <span class="exp-main"><button type="button" class="link place-name" data-place-view="${k}">${escapeHtml(p.name)}</button>
        ${p.genre ? `<small>${escapeHtml(p.genre)}</small>` : ''}<br>
        <small>${escapeHtml(p.address)}</small><br>${placeActions(p, k)}</span>
      <b>${p.km < 10 ? p.km.toFixed(1) : Math.round(p.km)}km</b>
    </div>`).join('');
  list.scrollTop = 0;
}

function closeSearch() {
  searchSession++;
  searchResults = [];
  if (searchLayer) searchLayer.clear();
  document.getElementById('search-panel').hidden = true;
  document.body.classList.remove('searching');
}

function navToPlace(k) {
  const p = searchResults[k];
  if (!p) return;
  closeSearch();
  startNavTo([{ name: p.name, pos: [p.lat, p.lng] }], true);
}

function initSearch() {
  if (MV.ready) searchLayer = MV.layer();
  const input = document.getElementById('place-query');
  document.getElementById('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runPlaceSearch(input.value);
  });
  document.getElementById('search-chips').addEventListener('click', (e) => {
    const word = e.target.dataset.word;
    if (!word) return;
    // 駐車場は、バイクならバイク用を探す
    input.value = word === '駐車場' && state.settings.vehicleType === 'バイク' ? 'バイク駐車場' : word;
    runPlaceSearch(input.value);
  });
  document.getElementById('search-close').addEventListener('click', closeSearch);
  document.getElementById('search-list').addEventListener('click', (e) => {
    const { placeView, placeNav } = e.target.dataset;
    if (placeView !== undefined) {
      const p = searchResults[Number(placeView)];
      if (tracking) setFollow(false); // 現在地の追いかけで、すぐ戻されないように
      MV.setView([p.lat, p.lng], 16);
    }
    if (placeNav !== undefined) navToPlace(Number(placeNav));
  });
  document.getElementById('search-credit').innerHTML = MV.usingGoogle() ? 'Google Maps' : document.getElementById('yahoo-credit').innerHTML;

  const appId = document.getElementById('yahoo-app-id');
  appId.value = yahooAppId();
  appId.addEventListener('change', () => {
    try {
      localStorage.setItem(YAHOO_KEY, appId.value.trim());
    } catch (e) {
      console.warn(e);
    }
  });
}
