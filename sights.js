'use strict';

// ===== ルート沿いのおすすめ観光地 =====
// ルートを計算したあと、日ごとに次の順番で選ぶ：
//   1. ルートから SIGHT_RADIUS_KM 以内で、Wikidataに載っている観光地を集める（Overpass API）
//   2. Wikipediaの記事が何か国語あるかを調べて、有名さの目安にする（Wikidata API）
//   3. 有名なほど高く、ルートから遠いほど低い点数をつけて、上から SIGHTS_PER_DAY 件を出す

const SIGHT_CACHE = 'touring-planner-sights-v1'; // 日ごとの結果の保存先（同じルートなら調べ直さない）
const SIGHT_RADIUS_KM = 5;
const MY_SIGHT_KM = 10;      // 自分のスポットは、少し遠くても出す
const SIGHTS_PER_DAY = 5;
const SIGHT_CACHE_MAX = 60;  // 保存しておく日数の上限
const SIGHT_CANDIDATES = 100; // 有名さを調べる件数の上限（1日あたり）

const SIGHT_FILTERS = [
  '["tourism"~"^(attraction|viewpoint|museum|theme_park|zoo|aquarium)$"]',
  '["historic"~"^(castle|ruins|monument)$"]',
  '["natural"~"^(beach|cape|cave_entrance)$"]',
  '["waterway"="waterfall"]',
  '["leisure"="garden"]',
  '["amenity"="place_of_worship"]',
];

let sightLayer = null;
let sightDays = [];     // [{ day, items }] day は state.days の中の1日
let sightSession = 0;   // 続けて計算したとき、古い検索を止めるための番号
let sightNote = '';     // 進み具合やエラー
let sightCache = loadJson(SIGHT_CACHE, {});

// ----- 調べる -----

const lineCache = new WeakMap(); // 線を元に戻す計算を、何度もしないように

function dayLine(day) {
  const g = day.geometry;
  if (!g) return null;
  if (!lineCache.has(g)) lineCache.set(g, g.type === 'encoded' ? decodePolyline(g.data) : g.data);
  const line = lineCache.get(g);
  return line && line.length >= 2 ? line : null;
}

// 線を、だいたい everyKm ごとの点に間引く（最初と最後の点は残す）
function thinLine(line, everyKm) {
  const result = [line[0]];
  let acc = 0;
  for (let i = 1; i < line.length; i++) {
    acc += haversineKm(line[i - 1], line[i]);
    if (acc >= everyKm || i === line.length - 1) {
      result.push(line[i]);
      acc = 0;
    }
  }
  return result;
}

// 点 p から線分 ab までの距離（km）。近い距離なので、平面とみなして計算する
function distanceToSegmentKm(p, a, b) {
  const kx = 111.32 * Math.cos((p[0] * Math.PI) / 180);
  const ky = 110.57;
  const ax = (a[1] - p[1]) * kx;
  const ay = (a[0] - p[0]) * ky;
  const dx = (b[1] - a[1]) * kx;
  const dy = (b[0] - a[0]) * ky;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

function distanceToLineKm(p, line) {
  let best = Infinity;
  for (let i = 1; i < line.length; i++) best = Math.min(best, distanceToSegmentKm(p, line[i - 1], line[i]));
  return best;
}

// 同じルートかどうかを見分けるための文字列（点の並びから作る短い番号）
function sightKey(points) {
  const text = points.map(([lat, lng]) => `${lat.toFixed(2)},${lng.toFixed(2)}`).join(';');
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (h * 33 + text.charCodeAt(i)) >>> 0;
  return `${points.length}-${h}`;
}

function sightPointsOf(line) {
  let km = 0;
  for (let i = 1; i < line.length; i++) km += haversineKm(line[i - 1], line[i]);
  return thinLine(line, Math.max(3, km / 100)); // 問い合わせが長くなりすぎないよう、約100点まで
}

// Wikipediaの記事がある言語の数と、日本語の記事の名前
async function fetchFame(ids) {
  const fame = {};
  for (let i = 0; i < ids.length; i += 50) { // 1回に50件まで
    const params = new URLSearchParams({
      action: 'wbgetentities', ids: ids.slice(i, i + 50).join('|'), props: 'sitelinks', format: 'json', origin: '*',
    });
    const res = await fetch(`https://www.wikidata.org/w/api.php?${params}`);
    if (!res.ok) throw new Error(`Wikidata（${res.status}）`);
    Object.entries((await res.json()).entities || {}).forEach(([id, entity]) => {
      const links = entity.sitelinks || {};
      fame[id] = {
        langs: Object.keys(links).filter((k) => /wiki$/.test(k) && k !== 'commonswiki' && k !== 'specieswiki').length,
        article: links.jawiki ? links.jawiki.title : '',
      };
    });
  }
  return fame;
}

function sightKind(t) {
  if (t.historic === 'castle') return '城';
  if (t.waterway === 'waterfall') return '滝';
  if (t.tourism === 'museum') return '博物館・美術館';
  if (t.tourism === 'viewpoint') return '展望スポット';
  if (t.tourism === 'theme_park') return 'テーマパーク';
  if (t.tourism === 'zoo' || t.tourism === 'aquarium') return '動物園・水族館';
  if (t.amenity === 'place_of_worship') return t.religion === 'shinto' ? '神社' : t.religion === 'buddhist' ? 'お寺' : '寺社・教会';
  if (t.natural === 'beach') return '浜辺';
  if (t.natural === 'cape') return '岬';
  if (t.natural === 'cave_entrance') return '洞窟';
  if (t.leisure === 'garden') return '庭園';
  if (t.historic) return '史跡';
  return '観光名所';
}

async function fetchDaySights(line, points) {
  const around = `(around:${SIGHT_RADIUS_KM * 1000},${points.map(([lat, lng]) => `${lat.toFixed(4)},${lng.toFixed(4)}`).join(',')})`;
  const parts = SIGHT_FILTERS.map((f) => `nwr["wikidata"]["name"]${f}${around};`).join('');
  const found = await overpass(`[out:json][timeout:40];(${parts});out tags center;`);

  // 同じ場所が点と面の両方で登録されていることがあるので、1つにまとめる
  const unique = new Map();
  found.forEach((p) => {
    const id = p.tags.wikidata;
    if (/^Q\d+$/.test(id) && !unique.has(id)) unique.set(id, p);
  });
  // 多すぎるときは、Wikipediaの記事があるもの、観光地として登録されているものを先に
  const weight = (p) => (p.tags.wikipedia ? 2 : 0) + (p.tags.tourism ? 1 : 0);
  const candidates = [...unique.entries()].sort((a, b) => weight(b[1]) - weight(a[1])).slice(0, SIGHT_CANDIDATES);

  let fame = {};
  let fameOk = true;
  try {
    fame = await fetchFame(candidates.map(([id]) => id));
  } catch (e) {
    console.warn('有名さを調べられませんでした', e);
    fameOk = false; // そのときは、記事があるかどうかだけで並べる
  }
  const items = candidates.map(([id, p]) => {
    const f = fame[id] || { langs: p.tags.wikipedia ? 1 : 0, article: '' };
    const km = distanceToLineKm([p.lat, p.lng], line);
    return {
      name: p.tags['name:ja'] || p.name,
      lat: p.lat,
      lng: p.lng,
      kind: sightKind(p.tags),
      km: Math.round(km * 10) / 10,
      article: f.article,
      score: Math.log2(1 + f.langs) + (p.tags.tourism ? 0.5 : 0) - km * 0.15,
    };
  }).sort((a, b) => b.score - a.score).slice(0, 15); // 重なりを外しても足りるよう、多めに残す
  return { items, fameOk };
}

function storeSights(key, items) {
  delete sightCache[key];
  sightCache[key] = items;
  const keys = Object.keys(sightCache);
  if (keys.length > SIGHT_CACHE_MAX) keys.slice(0, keys.length - SIGHT_CACHE_MAX).forEach((k) => delete sightCache[k]);
  saveJson(SIGHT_CACHE, sightCache);
}

// 指定した日のおすすめを調べる。
// open：結果の一覧を開く / cacheOnly：保存してある分だけを使い、通信しない
async function suggestSights(days, { open = false, cacheOnly = false } = {}) {
  if (!MV.ready || !sightLayer) return;
  const session = ++sightSession;
  const targets = days.map((day) => ({ day, line: dayLine(day) })).filter((t) => t.line);
  if (!targets.length) return;

  // 調べ直す日と、なくなった日の結果を消す
  sightDays = sightDays.filter((s) => state.days.includes(s.day) && !days.includes(s.day));
  if (open) openSights(targets.length === 1 ? state.days.indexOf(targets[0].day) : null);

  const failed = [];
  let asked = false;
  for (let n = 0; n < targets.length; n++) {
    const { day, line } = targets[n];
    const points = sightPointsOf(line);
    const key = sightKey(points);
    let items = sightCache[key];
    if (!items && !cacheOnly) {
      sightNote = `おすすめの観光地を探しています… ${n + 1}/${targets.length}日`;
      renderSights();
      try {
        if (asked) await sleep(1000); // 無料のサーバーなので、続けて問い合わせない
        if (session !== sightSession) return;
        asked = true;
        const result = await fetchDaySights(line, points).catch(async () => {
          await sleep(5000); // 混んでいることが多いので、1回だけやり直す
          if (session !== sightSession) return { items: [], fameOk: false };
          return fetchDaySights(line, points);
        });
        items = result.items;
        if (session !== sightSession) return;
        if (result.fameOk) storeSights(key, items);
      } catch (e) {
        if (session !== sightSession) return;
        failed.push(state.days.indexOf(day) + 1);
        items = []; // 調べられなくても、登録したスポットは出す
      }
    }
    if (items) sightDays.push({ day, items });
    renderSights();
  }
  sightNote = failed.length ? `${failed.join('、')}日目は調べられませんでした。少し待ってから「調べ直す」を押してください。` : '';
  renderSights();
}

// ルートを計算したあとに呼ばれる（map.js）
function suggestSightsAfterRoute(days, ok) {
  if (state.settings.autoSights === false) return;
  // 計算に問題があった日があるときは、その説明が隠れないように一覧を開かない
  const busy = document.body.classList.contains('moving') || document.body.classList.contains('navigating');
  suggestSights(days, { open: ok && !busy });
}

// ----- 表示 -----

// 画面に出す分を選ぶ。経由地と同じ場所や、別の日と重なる場所は外す
function visibleSights() {
  const stops = state.days.flatMap((d) => d.points || []);
  const seen = new Set();
  return sightDays
    .map((s) => ({ ...s, index: state.days.indexOf(s.day) }))
    .filter((s) => s.index >= 0)
    .sort((a, b) => a.index - b.index)
    .map((s) => {
      const items = s.items.filter((p) => {
        const id = `${p.name}@${p.lat.toFixed(2)},${p.lng.toFixed(2)}`;
        if (seen.has(id)) return false;
        const isStop = stops.some((q) => q.name === safeName(p.name) || haversineKm(q.pos, [p.lat, p.lng]) < 0.3);
        return !isStop;
      }).slice(0, SIGHTS_PER_DAY);
      items.forEach((p) => seen.add(`${p.name}@${p.lat.toFixed(2)},${p.lng.toFixed(2)}`));
      return { ...s, items: [...mySights(s.day, stops, seen), ...items.filter((p) => !isSpotAdded(p))] };
    });
}

// ルートの近くにある、自分で登録したスポット（いちばん上に出す）
function mySights(day, stops, seen) {
  const line = dayLine(day);
  if (!line) return [];
  return [...sightSpots(), ...missionPlaces()]
    .filter((s) => !seen.has(s.id) && !stops.some((q) => q.name === safeName(s.name) || haversineKm(q.pos, [s.lat, s.lng]) < 0.3))
    .map((s) => ({ s, km: distanceToLineKm([s.lat, s.lng], line) }))
    .filter((x) => x.km <= MY_SIGHT_KM)
    .sort((a, b) => b.s.priority - a.s.priority || a.km - b.km)
    .map(({ s, km }) => {
      seen.add(s.id);
      return { name: s.name, lat: s.lat, lng: s.lng, kind: s.mission ? `🎯 ミッション「${s.mission}」` : `📌 マイスポット${s.category ? `・${s.category}` : ''}`, km: Math.round(km * 10) / 10, article: '', mine: s.mission ? '🎯' : '📌' };
    });
}

function isSpotAdded(p) {
  return state.spots.some((s) => s.name === p.name && haversineKm([s.lat, s.lng], [p.lat, p.lng]) < 0.5);
}

function sightButtons(p, i, k) {
  return `<span class="place-actions">
    <button type="button" class="link" data-sight-insert="${i},${k}">＋ この日に入れる</button>
    ${isSpotAdded(p) ? '<small>スポット登録済み</small>' : `<button type="button" class="link" data-sight-spot="${i},${k}">📌 スポット</button>`}
    ${p.article ? `<a href="https://ja.wikipedia.org/wiki/${encodeURIComponent(p.article)}" target="_blank" rel="noopener">Wikipedia</a>` : ''}</span>`;
}

function sightsOpen() {
  return !document.getElementById('sights-panel').hidden;
}

function renderSights() {
  const groups = visibleSights();
  const count = groups.reduce((sum, g) => sum + g.items.length, 0);

  // 地図の下のボタン（一覧を閉じているとき用）
  const bar = document.getElementById('sights-open');
  bar.hidden = !count && !sightNote;
  bar.textContent = `📷 おすすめの観光地（${count}件）${/探しています/.test(sightNote) ? '…' : ''}`;

  if (!sightsOpen()) return;
  const select = document.getElementById('sights-day');
  const selected = select.value;
  select.innerHTML = '<option value="all">全部の日</option>'
    + state.days.map((d, i) => (dayLine(d) ? `<option value="${i}">${i + 1}日目</option>` : '')).join('');
  select.value = selected;
  if (select.selectedIndex < 0) select.value = 'all';
  const shown = select.value === 'all' ? groups : groups.filter((g) => g.index === Number(select.value));

  document.getElementById('sights-note').textContent = sightNote;
  document.getElementById('sights-list').innerHTML = shown.map((g) => `
    <h4 style="border-left: 4px solid ${DAY_COLORS[g.index % DAY_COLORS.length]}; padding-left: 6px;">${g.index + 1}日目 <small>${escapeHtml(g.day.route)}</small></h4>
    ${g.items.length ? g.items.map((p, k) => `
      <div class="expense-row">
        <span class="exp-main"><button type="button" class="link place-name" data-sight-view="${g.index},${k}">${escapeHtml(p.name)}</button>
          <small>${escapeHtml(p.kind)}</small><br>${sightButtons(p, g.index, k)}</span>
        <small>ルートから<br>${p.km}km</small>
      </div>`).join('') : '<p class="note">近くに有名な観光地は見つかりませんでした。</p>'}`).join('');

  sightLayer.clear();
  shown.forEach((g) => g.items.forEach((p, k) => {
    MV.emoji(sightLayer, [p.lat, p.lng], p.mine || '📷',
      `<b>${escapeHtml(p.name)}</b><br><small>${g.index + 1}日目・${escapeHtml(p.kind)}・ルートから${p.km}km</small>${streetViewLink([p.lat, p.lng], p.name)}<br>${sightButtons(p, g.index, k)}`,
      (el) => el.querySelectorAll('button').forEach((b) => b.addEventListener('click', handleSightClick)));
  }));
}

// dayIndex を渡すと、その日だけを表示する
function openSights(dayIndex = null) {
  if (!document.getElementById('review-panel').hidden) closeReview();
  closeSearch();
  closeDraw();
  document.getElementById('sights-panel').hidden = false;
  document.body.classList.add('sighting');
  renderSights();
  document.getElementById('sights-day').value = dayIndex === null ? 'all' : String(dayIndex);
  renderSights();
  document.getElementById('sights-panel').scrollTop = 0;
}

function closeSights() {
  document.getElementById('sights-panel').hidden = true;
  document.body.classList.remove('sighting');
  if (sightLayer) sightLayer.clear();
}

// ----- 日程・スポットに入れる -----

// 寄り道がいちばん短くなる位置に入れる（出発とゴールは変えない）
function bestInsertIndex(points, pos) {
  let best = 1;
  let bestExtra = Infinity;
  for (let j = 1; j < points.length; j++) {
    const a = points[j - 1].pos;
    const b = points[j].pos;
    const extra = haversineKm(a, pos) + haversineKm(pos, b) - haversineKm(a, b);
    if (extra < bestExtra) {
      bestExtra = extra;
      best = j;
    }
  }
  return best;
}

// 経由地を入れる。その区間になぞって決めた点（via）があれば、前と後ろに分ける
function insertPoint(points, place) {
  const flat = points.flatMap((p, k) => [{ pos: p.pos, k, n: 0 }, ...(k < points.length - 1 ? p.via || [] : []).map((pos, n) => ({ pos, k, n: n + 1 }))]);
  const { k, n } = flat[bestInsertIndex(flat, place.pos) - 1];
  const via = points[k].via || [];
  const { via: _, ...rest } = points[k];
  points[k] = n ? { ...rest, via: via.slice(0, n) } : rest;
  points.splice(k + 1, 0, via.length > n ? { ...place, via: via.slice(n) } : place);
}

// 場所を1日のルートに入れて、計算し直す。入れる前の内容を返す（元に戻すとき用）
async function addPlacesToDay(day, places) {
  if (day.planned) throw new Error(`${state.days.indexOf(day) + 1}日目は「現在地から」のルートになっています。日程の「計画に戻す」を押してから入れてください。`);
  const typed = parsePoints(day.route);
  if (!day.points || day.points.length < 2 || typed.length < 2) throw new Error('先に地図で距離を計算してください');
  const before = Object.fromEntries([...ROUTE_FIELDS, 'route'].map((f) => [f, day[f] ?? null]));
  const points = [...day.points];
  places.forEach((p) => {
    insertPoint(points, { name: safeName(p.name), label: p.name, pos: [p.lat, p.lng] });
  });
  // 前の日のゴールから出発する日は、ルート欄には出発地が書かれていないので、付けないままにする
  const names = points.map((q) => q.name);
  const route = (typed[0] === day.points[0].name ? names : names.slice(1)).join('→');
  let error;
  try {
    error = await calcDayRoute(day, points, canCalcRoute());
  } catch (e) {
    Object.assign(day, before);
    throw e;
  }
  day.route = route;
  places.forEach((p) => rememberPlace(safeName(p.name), p.lat, p.lng)); // 同じ名前の別の場所に飛ばないように
  refreshSights(day);
  return { before, error };
}

function undoDays(changes) {
  changes.forEach(({ day, before }) => {
    if (!state.days.includes(day)) return;
    Object.assign(day, before);
    refreshSights(day);
  });
  afterSightChange();
}

async function insertSight(day, p) {
  toast(`「${p.name}」を入れて計算しています…`, [], 3000);
  try {
    const { before, error } = await addPlacesToDay(day, [p]);
    if (!state.days.includes(day)) return;
    afterSightChange();
    const diff = day.km - num(before.km);
    toast(`「${p.name}」を${state.days.indexOf(day) + 1}日目に入れました（${diff >= 0 ? '+' : ''}${diff}km、合計${day.km}km）${error ? `。道のりを出せず概算です：${error}` : ''}`, [{
      label: '元に戻す',
      onClick: () => undoDays([{ day, before }]),
    }], 10000);
  } catch (e) {
    toast(e.message);
  }
}

// ルートが変わった日の「ルートから何km」を出し直して、新しいルートの結果として保存する
function refreshSights(day) {
  const found = sightDays.find((s) => s.day === day);
  const line = dayLine(day);
  if (!found || !line) return;
  found.items = found.items.map((p) => ({ ...p, km: Math.round(distanceToLineKm([p.lat, p.lng], line) * 10) / 10 }));
  storeSights(sightKey(sightPointsOf(line)), found.items);
}

function afterSightChange() {
  save();
  renderDays();
  updateTotals();
  drawRoutes(false);
  renderSights();
  renderMissions(); // 目的地が何日目のルートにあるかの表示
}

function handleSightClick(e) {
  const { sightView, sightInsert, sightSpot } = e.target.dataset;
  const target = sightView || sightInsert || sightSpot;
  if (!target) return;
  const [i, k] = target.split(',').map(Number);
  const group = visibleSights().find((g) => g.index === i);
  const p = group && group.items[k];
  if (!p) return;
  if (sightView) {
    if (tracking) setFollow(false);
    MV.setView([p.lat, p.lng], 14);
  } else if (sightInsert) {
    e.target.disabled = true; // 続けて押されないように
    insertSight(group.day, p).finally(renderSights);
  } else {
    addSpot({ name: p.name, lat: p.lat, lng: p.lng, category: p.kind, source: 'search' });
    toast(`「${p.name}」をスポットに追加しました`);
    renderSights();
  }
}

function initSights() {
  if (MV.ready) sightLayer = MV.layer();
  document.getElementById('sights-list').addEventListener('click', handleSightClick);
  document.getElementById('sights-close').addEventListener('click', closeSights);
  document.getElementById('sights-open').addEventListener('click', () => openSights());
  document.getElementById('sights-day').addEventListener('change', (e) => {
    renderSights();
    document.getElementById('sights-panel').scrollTop = 0;
    const layer = dayLayers[Number(e.target.value)];
    if (layer) MV.fitLayers([layer], 40);
  });
  const search = () => {
    if (!state.days.some(dayLine)) {
      toast('先に地図の「地名から距離を計算」を押してください');
      return;
    }
    location.hash = '#map';
    suggestSights(state.days, { open: true });
  };
  document.getElementById('sights-search').addEventListener('click', search);
  document.getElementById('sights-retry').addEventListener('click', search);
  suggestSights(state.days, { cacheOnly: true }); // 前に調べた分は、開き直しても見られる
}
