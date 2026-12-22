'use strict';

// ===== 周辺検索・スポット・マイマップ取り込み・天気（フェーズ4） =====

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';

// 周辺検索の種類。word は Google／Yahoo! で探す言葉、filters は Overpass の検索条件
const POI_CATEGORIES = {
  parking: {
    label: '駐車場', icon: '🅿️', word: () => (state.settings.vehicleType === 'バイク' ? 'バイク駐車場' : '駐車場'),
    // バイクなら二輪用、車なら一般の駐車場
    filters: () => (state.settings.vehicleType === 'バイク'
      ? ['nwr["amenity"="motorcycle_parking"]', 'nwr["amenity"="parking"]["motorcycle"="yes"]']
      : ['nwr["amenity"="parking"]']),
  },
  fuel: { label: 'ガソリンスタンド', icon: '⛽', word: () => 'ガソリンスタンド', filters: () => ['nwr["amenity"="fuel"]'] },
  camp: { label: 'キャンプ場', icon: '⛺', word: () => 'キャンプ場', filters: () => ['nwr["tourism"="camp_site"]'] },
  netcafe: {
    label: 'ネカフェ', icon: '💻', word: () => 'ネットカフェ',
    filters: () => ['nwr["amenity"="internet_cafe"]', 'nwr["name"~"快活CLUB|自遊空間|ネットカフェ|まんが喫茶|漫画喫茶|マンボー"]'],
  },
  michinoeki: { label: '道の駅', icon: '🚏', word: () => '道の駅', filters: () => ['nwr["name"~"^道の駅"]'] },
  sight: {
    label: '観光地', icon: '📷', word: () => '観光地',
    // Wikidataに載っている＝ある程度有名な場所だけ
    filters: () => ['nwr["tourism"~"attraction|viewpoint|museum"]["wikidata"]'],
  },
};

let lastPoiResults = [];
let addSpotMode = false;
let stayTargetDay = null; // 「この日の泊まる場所を探す」で探している日

// ----- Overpass（OpenStreetMapのデータ検索） -----

// 検索結果をそのまま返す
async function overpassRaw(query) {
  const res = await fetch(OVERPASS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `data=${encodeURIComponent(query)}`,
  });
  if (res.status === 429 || res.status === 504) throw new Error('検索サーバーが混んでいます。少し待ってからもう一度試してください。');
  if (!res.ok) throw new Error(`周辺の検索に失敗しました（${res.status}）`);
  return (await res.json()).elements || [];
}

// 検索結果を { name, lat, lng, tags } の形にして返す
async function overpass(query) {
  return (await overpassRaw(query))
    .map((el) => ({
      name: el.tags?.name || '（名前なし）',
      lat: el.lat ?? el.center?.lat,
      lng: el.lon ?? el.center?.lon,
      tags: el.tags || {},
    }))
    .filter((p) => p.lat != null && p.lng != null);
}

// 中心から radius(m) 以内の、指定した種類の場所を探す
function poiQuery(categoryKeys, lat, lng, radius, limit = 60) {
  const parts = categoryKeys
    .flatMap((key) => POI_CATEGORIES[key].filters())
    .map((f) => `${f}(around:${Math.round(radius)},${lat},${lng});`)
    .join('');
  return `[out:json][timeout:25];(${parts});out center ${limit};`;
}

async function searchPoi(categoryKeys, lat, lng, radius) {
  const places = await overpass(poiQuery(categoryKeys, lat, lng, radius));
  // どの種類かを判定して付けておく（アイコン用）
  return places.map((p) => ({ ...p, category: guessCategory(p.tags, categoryKeys) }));
}

function guessCategory(tags, keys) {
  if (keys.length === 1) return keys[0];
  if (tags.amenity === 'fuel') return 'fuel';
  if (tags.tourism === 'camp_site') return 'camp';
  if (/^道の駅/.test(tags.name || '')) return 'michinoeki';
  if (tags.amenity === 'internet_cafe' || /快活|自遊空間|ネットカフェ|喫茶|マンボー/.test(tags.name || '')) return 'netcafe';
  if (/parking/.test(tags.amenity || '')) return 'parking';
  return keys[0];
}

// ----- 地図への表示 -----

// ポップアップの中の「スポットに追加」ボタンを使えるようにする
function bindAddPoiButtons(el) {
  el.querySelectorAll('[data-add-poi]').forEach((b) => {
    b.addEventListener('click', () => addPoiAsSpot(Number(b.dataset.addPoi), b));
  });
  el.querySelectorAll('[data-choose-stay]').forEach((b) => {
    b.addEventListener('click', () => chooseStayFromPoi(Number(b.dataset.chooseStay)));
  });
}

function showPoiResults(results) {
  lastPoiResults = results;
  if (!poiLayer) return;
  poiLayer.clear();
  results.forEach((p, i) => {
    const cat = POI_CATEGORIES[p.category] || POI_CATEGORIES.sight;
    MV.emoji(poiLayer, [p.lat, p.lng], cat.icon,
      `<b>${escapeHtml(p.name)}</b><br><small>${cat.label}</small>${streetViewLink([p.lat, p.lng])}${stayPriceHtml({ tags: {}, ...p }, i)}<br>
        <button type="button" class="small" data-add-poi="${i}">スポットに追加</button>`,
      bindAddPoiButtons);
  });
}

// 地図の表示範囲に合わせた検索の半径
function searchRadius() {
  const z = MV.getZoom();
  if (z >= 14) return 3000;
  if (z >= 12) return 8000;
  return 15000;
}

// 🔍ボタンの検索を Google／Yahoo! で行うか。
// 次のときは OpenStreetMap で探す：
// ・「スポットに追加できる検索」にチェックがある（Google／Yahoo! の結果は保存できないため）
// ・Yahoo! の Client ID がまだ入っていない
// ・Yahoo! で「観光地」（言葉で探すので、有名な場所だけに絞れないため）
function usesPlaceSearch(categoryKey) {
  if (document.getElementById('poi-osm').checked) return false;
  if (MV.usingGoogle()) return true;
  return Boolean(yahooAppId()) && categoryKey !== 'sight';
}

async function runPoiSearch(categoryKey) {
  if (!MV.ready) return;
  if (poiLayer) poiLayer.clear(); // 前の検索のアイコンを残さない
  if (usesPlaceSearch(categoryKey)) {
    setStatus('');
    const word = POI_CATEGORIES[categoryKey].word();
    document.getElementById('place-query').value = word;
    await runPlaceSearch(word);
    return;
  }
  closeSearch();
  stayTargetDay = null;
  document.getElementById('poi-menu').hidden = true;
  const [lat, lng] = MV.getCenter();
  const cat = POI_CATEGORIES[categoryKey];
  setStatus(`${cat.label}を検索中…`);
  try {
    const results = await searchPoi([categoryKey], lat, lng, searchRadius());
    showPoiResults(results);
    setStatus(results.length
      ? `${cat.label}が${results.length}件見つかりました。アイコンをタップすると詳細が出ます。`
      : `この近くに${cat.label}は見つかりませんでした。地図を動かすか、縮小してもう一度探してください。`);
  } catch (e) {
    setStatus(e.message, true);
  }
}

// 日程の「この日の泊まる場所を探す」
async function findStayForDay(i) {
  if (!MV.ready) return;
  const day = state.days[i];
  if (!day.points || !day.points.length) {
    toast('先に地図で距離を計算してください');
    return;
  }
  const goal = day.points[day.points.length - 1].pos;
  closeSearch();
  stayTargetDay = i;
  location.hash = '#map';
  MV.setView(goal, 12);
  const keys = state.settings.vehicleType === '車' ? ['camp', 'netcafe', 'michinoeki'] : ['camp', 'netcafe'];
  setStatus(`${i + 1}日目のゴール付近で泊まる場所を検索中…`);
  try {
    const results = await searchPoi(keys, goal[0], goal[1], 15000);
    showPoiResults(results);
    setStatus(`${i + 1}日目のゴールから15km以内に、泊まれそうな場所が${results.length}件あります。`);
  } catch (e) {
    setStatus(e.message, true);
  }
}

// ----- スポット（自分で登録する観光地） -----

function addSpot(spot) {
  const s = {
    id: uid(),
    memo: '',
    priority: 3,   // 行きたさ（1〜5）
    must: false,   // 必ず行く
    stayHere: false, // ここで泊まる（自動プランで、この地点で1日を終える）
    category: '',
    source: 'user',
    ...spot,
  };
  state.spots.push(s);
  rememberPlace(s.name, s.lat, s.lng);
  save();
  renderSpots();
  drawSpots();
  return s;
}

function drawSpots() {
  if (!spotLayer) return;
  spotLayer.clear();
  state.spots.forEach((s) => {
    MV.emoji(spotLayer, [s.lat, s.lng], s.must ? '⭐' : '📌',
      `<b>${escapeHtml(s.name)}</b>${s.category ? `<br><small>${escapeHtml(s.category)}</small>` : ''}
        ${s.memo ? `<br>${escapeHtml(s.memo)}` : ''}<br><small>行きたさ ${'★'.repeat(s.priority)}</small>${streetViewLink([s.lat, s.lng])}`);
  });
}

function renderSpots() {
  const box = document.getElementById('spot-list');
  if (!state.spots.length) {
    box.innerHTML = '<p class="note">まだスポットがありません。名前で探すか、地図の📌ボタンで地図をタップして追加できます。</p>';
    return;
  }
  box.innerHTML = state.spots.map((s) => `
    <div class="spot-row" data-spot="${s.id}">
      <div class="spot-title">
        <b>${escapeHtml(s.name)}</b>${s.category ? ` <small>${escapeHtml(s.category)}</small>` : ''}
        <span class="spacer"></span>
        <button type="button" class="small" data-spot-map="${s.id}">地図</button>
        <button type="button" class="small" data-spot-remove="${s.id}">削除</button>
      </div>
      <div class="spot-options">
        <label>行きたさ
          <select data-spot-field="priority">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}"${n === s.priority ? ' selected' : ''}>${'★'.repeat(n)}</option>`).join('')}</select>
        </label>
        <label class="check"><input type="checkbox" data-spot-field="must"${s.must ? ' checked' : ''}> 必ず行く</label>
        <label class="check"><input type="checkbox" data-spot-field="stayHere"${s.stayHere ? ' checked' : ''}> ここで泊まる</label>
      </div>
      <input type="text" data-spot-field="memo" placeholder="メモ" value="${escapeHtml(s.memo)}">
    </div>`).join('');
}

function handleSpotChange(e) {
  const row = e.target.closest('[data-spot]');
  const field = e.target.dataset.spotField;
  if (!row || !field) return;
  const spot = state.spots.find((s) => s.id === row.dataset.spot);
  if (field === 'priority') spot.priority = Number(e.target.value);
  else if (field === 'must' || field === 'stayHere') spot[field] = e.target.checked;
  else spot[field] = e.target.value;
  save();
  drawSpots();
}

function handleSpotClick(e) {
  const { spotMap, spotRemove } = e.target.dataset;
  if (spotMap) {
    const s = state.spots.find((x) => x.id === spotMap);
    location.hash = '#map';
    setTimeout(() => MV.setView([s.lat, s.lng], 14), 50);
  }
  if (spotRemove) {
    if (!confirm('このスポットを削除しますか？')) return;
    state.spots = state.spots.filter((x) => x.id !== spotRemove);
    save();
    renderSpots();
    drawSpots();
  }
}

// 候補が複数あるときは、近い順に見せて選んでもらう
function showSpotCandidates(name, candidates) {
  const center = MV.ready ? MV.getCenter() : null;
  const list = center
    ? [...candidates].sort((a, b) => haversineKm(center, [a.lat, a.lng]) - haversineKm(center, [b.lat, b.lng]))
    : candidates;
  const box = document.getElementById('spot-candidates');
  box.innerHTML = `<p class="note">どの「${escapeHtml(name)}」ですか？</p>${list.map((c, k) => `
    <div class="expense-row"><span class="exp-main">${escapeHtml(c.label)}</span>
      <button type="button" class="small" data-candidate="${k}">選ぶ</button></div>`).join('')}`;
  box.onclick = (e) => {
    const k = e.target.dataset.candidate;
    if (k !== undefined) addSpotCandidate(name, list[Number(k)]);
  };
}

function addSpotCandidate(name, c) {
  addSpot({ name, lat: c.lat, lng: c.lng });
  document.getElementById('spot-name').value = '';
  document.getElementById('spot-candidates').innerHTML = '';
  toast(`「${name}」を追加しました（${c.label.split(',').slice(0, 3).join(',')}）`);
}

// 名前でスポットを探して追加する
async function addSpotByName() {
  const input = document.getElementById('spot-name');
  const name = input.value.trim();
  if (!name) return;
  const button = document.getElementById('spot-add');
  document.getElementById('spot-candidates').innerHTML = '';
  button.disabled = true;
  try {
    const candidates = await geocodeCandidates(name);
    if (!candidates.length) {
      toast(`「${name}」が見つかりませんでした。「若狭(福井)」のように県名を付けてみてください。`);
      return;
    }
    if (candidates.length > 1) {
      showSpotCandidates(name, candidates);
      return;
    }
    addSpotCandidate(name, candidates[0]);
  } catch (e) {
    toast(e.message);
  } finally {
    button.disabled = false;
  }
}

// 地図をタップしてスポットを追加するモード
function toggleAddSpotMode() {
  addSpotMode = !addSpotMode;
  document.getElementById('btn-add-spot').classList.toggle('on', addSpotMode);
  setStatus(addSpotMode ? '追加したい場所を地図でタップしてください。' : '');
}

function onMapClickForSpot(lat, lng) {
  if (!addSpotMode) return;
  const name = prompt('スポットの名前を入力してください');
  addSpotMode = false;
  document.getElementById('btn-add-spot').classList.remove('on');
  if (!name) {
    setStatus('');
    return;
  }
  addSpot({ name: name.trim(), lat, lng });
  setStatus(`「${name}」をスポットに追加しました。`);
}

// ----- Googleマイマップの取り込み（KML） -----

function tagText(el, tag) {
  const found = el.getElementsByTagNameNS('*', tag)[0];
  return found ? found.textContent.trim() : '';
}

function parseCoords(text) {
  return text.trim().split(/\s+/).map((c) => {
    const [lng, lat] = c.split(',').map(Number);
    return [lat, lng];
  }).filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng));
}

function parseKml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('KMLファイルを読み込めませんでした');

  const spots = [];
  const lines = [];
  [...doc.getElementsByTagNameNS('*', 'Placemark')].forEach((pm) => {
    const name = tagText(pm, 'name') || '（名前なし）';
    // 説明文はHTMLが入っていることがあるので、文字だけにする
    const memo = tagText(pm, 'description').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    // 入っているフォルダ（マイマップのレイヤー）を分類にする
    let parent = pm.parentElement;
    while (parent && parent.localName !== 'Folder') parent = parent.parentElement;
    const category = parent ? tagText(parent, 'name') : '';

    const point = pm.getElementsByTagNameNS('*', 'Point')[0];
    if (point) {
      const [pos] = parseCoords(tagText(point, 'coordinates'));
      if (pos) spots.push({ name, memo, category, lat: pos[0], lng: pos[1], source: 'kml' });
    }
    const line = pm.getElementsByTagNameNS('*', 'LineString')[0];
    if (line) {
      const coords = parseCoords(tagText(line, 'coordinates'));
      if (coords.length >= 2) lines.push({ name, category, coords });
    }
  });
  return { spots, lines };
}

async function importKml(file) {
  if (/\.kmz$/i.test(file.name)) {
    toast('KMZは読み込めません。マイマップの書き出し画面で「.KMLファイルにエクスポート」にチェックを入れて書き出してください。', [], 12000);
    return;
  }
  try {
    const { spots, lines } = parseKml(await file.text());
    spots.forEach((s) => addSpot(s));
    state.lines.push(...lines);
    save();
    drawLines();
    toast(`マイマップから、地点${spots.length}件・線${lines.length}本を取り込みました`);
  } catch (e) {
    toast(e.message);
  }
}

function drawLines() {
  if (!lineLayer) return;
  lineLayer.clear();
  state.lines.forEach((l) => {
    MV.line(lineLayer, l.coords, { color: '#6b7280', weight: 3, opacity: 0.7, dash: true, popup: escapeHtml(l.name) });
  });
}

// ----- 天気（Open-Meteo） -----

function weatherLabel(code) {
  if (code === 0) return '☀️ 快晴';
  if (code <= 2) return '🌤️ 晴れ';
  if (code === 3) return '☁️ くもり';
  if (code <= 48) return '🌫️ 霧';
  if (code <= 57) return '🌦️ 霧雨';
  if (code <= 67) return '🌧️ 雨';
  if (code <= 77) return '🌨️ 雪';
  if (code <= 82) return '🌦️ にわか雨';
  if (code <= 86) return '🌨️ にわか雪';
  return '⛈️ 雷雨';
}

function weatherText(w) {
  if (!w) return '';
  const rain = w.pop >= 60 ? ' <b class="minus">雨の予報：ネカフェや宿への切り替えも検討</b>' : '';
  return `${weatherLabel(w.code)} ${Math.round(w.tmin)}〜${Math.round(w.tmax)}℃ 降水確率${w.pop ?? '-'}%${rain}`;
}

async function updateWeather() {
  if (!state.settings.startDate) {
    toast('設定で出発日を入れると、旅の日の天気予報が出ます');
    return;
  }
  const button = document.getElementById('weather-refresh');
  button.disabled = true;
  let count = 0;
  try {
    for (let i = 0; i < state.days.length; i++) {
      const day = state.days[i];
      const date = dateOfDay(i);
      const daysAhead = Math.round((new Date(`${date}T00:00:00`) - new Date().setHours(0, 0, 0, 0)) / 86400000);
      // 予報が出るのは今日から16日先まで。地図で計算した日（ゴールの位置がわかる日）だけ
      if (daysAhead < 0 || daysAhead > 15 || !day.points) continue;
      const [lat, lng] = day.points[day.points.length - 1].pos;
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}`
        + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max'
        + `&timezone=Asia%2FTokyo&start_date=${date}&end_date=${date}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`天気の取得に失敗しました（${res.status}）`);
      const d = (await res.json()).daily;
      day.weather = {
        date,
        code: d.weather_code[0],
        tmax: d.temperature_2m_max[0],
        tmin: d.temperature_2m_min[0],
        pop: d.precipitation_probability_max[0],
      };
      count++;
    }
    save();
    renderDays();
    updateTotals();
    const rainy = state.days.map((d, i) => (d.weather && d.weather.pop >= 60 ? `${i + 1}日目` : null)).filter(Boolean);
    toast(count
      ? `${count}日分の天気を更新しました${rainy.length ? `。雨の予報：${rainy.join('、')}` : ''}`
      : '天気が出せる日がありませんでした（予報は16日先まで・地図で距離を計算した日だけ）');
  } catch (e) {
    toast(e.message);
  } finally {
    button.disabled = false;
  }
}

// ----- ルート沿いの観光地（フェーズ5でも使う） -----

// ルートの線の上に、だいたい every km ごとの点を取る
function samplePoints(latlngs, everyKm) {
  const result = [latlngs[0]];
  let acc = 0;
  for (let i = 1; i < latlngs.length; i++) {
    acc += haversineKm(latlngs[i - 1], latlngs[i]);
    if (acc >= everyKm) {
      result.push(latlngs[i]);
      acc = 0;
    }
  }
  return result;
}

async function searchSightsAlongRoute() {
  const button = document.getElementById('sights-search');
  const box = document.getElementById('sight-results');
  const lines = state.days
    .map((d) => d.geometry && (d.geometry.type === 'encoded' ? decodePolyline(d.geometry.data) : d.geometry.data))
    .filter((l) => l && l.length >= 2);
  if (!lines.length) {
    box.innerHTML = '<p class="note">先に地図で距離を計算してください。</p>';
    return;
  }
  button.disabled = true;
  box.innerHTML = '<p class="note">ルート沿いの観光地を検索中…</p>';
  try {
    let points = lines.flatMap((l) => samplePoints(l, 25));
    // 問い合わせが大きくなりすぎないよう、最大30点に間引く
    if (points.length > 30) points = points.filter((_, i) => i % Math.ceil(points.length / 30) === 0);
    const parts = points.map(([lat, lng]) => POI_CATEGORIES.sight.filters()
      .map((f) => `${f}(around:3000,${lat},${lng});`).join('')).join('');
    const results = await overpass(`[out:json][timeout:60];(${parts});out center 150;`);

    // 同じ名前は1つにまとめ、登録済みのスポットは外す
    const known = new Set(state.spots.map((s) => s.name));
    const unique = [];
    const seen = new Set();
    results.forEach((r) => {
      if (r.name === '（名前なし）' || seen.has(r.name) || known.has(r.name)) return;
      seen.add(r.name);
      unique.push({ ...r, category: 'sight' });
    });
    showPoiResults(unique);
    box.innerHTML = unique.length
      ? `<p class="note">ルートから3km以内の有名な観光地が${unique.length}件見つかりました（地図にも表示しています）。</p>
        ${unique.map((r, i) => `<div class="expense-row"><span class="exp-main">${escapeHtml(r.name)}</span>
          <button type="button" class="small" data-add-poi="${i}">追加</button></div>`).join('')}`
      : '<p class="note">見つかりませんでした。</p>';
  } catch (e) {
    box.innerHTML = `<p class="note minus">${escapeHtml(e.message)}</p>`;
  } finally {
    button.disabled = false;
  }
}

// 検索結果の「スポットに追加」
function addPoiAsSpot(index, button) {
  const p = lastPoiResults[index];
  if (!p) return;
  if (state.spots.some((s) => s.name === p.name && haversineKm([s.lat, s.lng], [p.lat, p.lng]) < 0.5)) {
    toast('このスポットはもう登録されています');
    return;
  }
  addSpot({ name: p.name, lat: p.lat, lng: p.lng, category: (POI_CATEGORIES[p.category] || {}).label || '', source: 'search' });
  if (button) {
    button.disabled = true;
    button.textContent = '追加済み';
  }
  toast(`「${p.name}」をスポットに追加しました`);
}

function initPoi() {
  // 周辺検索メニュー
  const menu = document.getElementById('poi-menu');
  menu.innerHTML = Object.entries(POI_CATEGORIES)
    .map(([key, c]) => `<button type="button" data-poi="${key}">${c.icon} ${c.label}</button>`).join('')
    + '<label class="check"><input id="poi-osm" type="checkbox"> スポットに追加できる検索（OpenStreetMap）</label>'
    + '<button type="button" class="small" data-poi-clear="1">検索結果を消す</button>';
  document.getElementById('btn-search').addEventListener('click', () => { menu.hidden = !menu.hidden; });
  menu.addEventListener('click', (e) => {
    if (e.target.dataset.poi) runPoiSearch(e.target.dataset.poi);
    if (e.target.dataset.poiClear) {
      if (poiLayer) poiLayer.clear();
      closeSearch();
      menu.hidden = true;
    }
  });

  // 地図をタップしてスポットを追加
  if (MV.ready) MV.onClick(onMapClickForSpot);

  document.getElementById('btn-add-spot').addEventListener('click', toggleAddSpotMode);
  document.getElementById('spot-add').addEventListener('click', addSpotByName);
  document.getElementById('spot-list').addEventListener('change', handleSpotChange);
  document.getElementById('spot-list').addEventListener('click', handleSpotClick);
  document.getElementById('kml-file').addEventListener('change', (e) => {
    if (e.target.files[0]) importKml(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('weather-refresh').addEventListener('click', updateWeather);
  document.getElementById('sights-search').addEventListener('click', searchSightsAlongRoute);
  document.getElementById('sight-results').addEventListener('click', (e) => {
    if (e.target.dataset.addPoi !== undefined) addPoiAsSpot(Number(e.target.dataset.addPoi), e.target);
  });

  drawSpots();
  drawLines();
}
