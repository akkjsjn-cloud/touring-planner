'use strict';

// ===== マイプランとマイスポットの使い回し =====
// ・今の日程に名前を付けて、何個でも残せる（state.plans）
// ・日程を置き換えるときは、前の日程を自動で残す（新しいものから AUTO_KEEP 件）
// ・登録したスポットを、自動プラン（autoplan.js）とおすすめ観光地（sights.js）の候補に混ぜる
// ・プランとスポットをファイルに書き出して、別の端末やバックアップに使える

const AUTO_KEEP = 3;

// ----- 保存する形にする -----

// 地図の線は大きいので残さない（使うときに計算し直す）。
// Googleの結果（線・時間・検索した位置）は規約で保存が制限されているので、
// 自分で登録した場所とアプリの名所データの位置だけを残し、距離は直線からの概算にする
function packDays(days) {
  return days.map((source) => {
    const day = source.planned ? { ...source, ...source.planned } : source; // 「現在地から」なら計画のほうを残す
    const packed = {
      route: day.route, km: day.km, stay: day.stay, stayPrice: day.stayPrice, toll: day.toll, sight: day.sight,
    };
    const google = MV.usingGoogle();
    const points = (day.points || []).map((p) => {
      const known = knownPlace(p.name);
      const via = p.via ? { via: p.via } : {}; // 地図をなぞって決めた点
      if (known) return { name: p.name, pos: [known.lat, known.lng], ...via };
      return google ? null : { name: p.name, pos: p.pos, ...via };
    });
    if (points.length >= 2 && points.every(Boolean)) packed.points = points;
    if (day.kmSource === 'route' && google) {
      const line = day.points || [];
      let km = 0;
      for (let j = 1; j < line.length; j++) km += haversineKm(line[j - 1].pos, line[j].pos);
      packed.km = Math.round(km * ROAD_FACTOR);
      packed.kmSource = 'estimate';
    } else {
      packed.kmSource = day.kmSource || null;
      if (day.minutes) packed.minutes = day.minutes;
    }
    return packed;
  });
}

function unpackDays(days) {
  return days.map((d) => {
    const day = { ...makeDay(d.route, d.km, d.stay, d.toll, d.sight), stayPrice: d.stayPrice ?? '' };
    day.kmSource = d.kmSource || null;
    day.minutes = d.minutes || null;
    if (d.points) {
      day.points = d.points.map((p) => ({ name: p.name, label: p.name, pos: [...p.pos], ...(p.via ? { via: p.via.map((v) => [...v]) } : {}) }));
      day.geometry = { type: 'line', data: flatCoords(day.points) };
      d.points.forEach((p) => { if (!knownPlace(p.name)) rememberPlace(p.name, p.pos[0], p.pos[1]); });
    }
    return day;
  });
}

// 同じ日程かどうかを比べるための文字列
function routesOf(days) {
  return days.map((d) => {
    const vias = (d.points || []).map((p) => p.via || 0);
    return `${d.route}/${d.stay}${vias.some(Boolean) ? JSON.stringify(vias) : ''}`;
  }).join('|');
}

// ----- 保存・使う・消す -----

function planStats(plan) {
  return {
    days: plan.days.length,
    km: plan.days.reduce((sum, d) => sum + num(d.km), 0),
    cost: plan.days.reduce((sum, d) => sum + calcDay({ ...makeDay(), ...d }).total, 0),
  };
}

// 同じ名前があれば、置き換えるか聞く。保存できたら true
function storePlan(name, days) {
  const title = name.trim().slice(0, 40);
  if (!title) {
    toast('プランの名前を入れてください');
    return false;
  }
  const same = state.plans.find((p) => !p.auto && p.name === title);
  if (same && !confirm(`「${title}」はもう保存してあります。新しい内容に置き換えますか？`)) return false;
  const plan = { id: same ? same.id : uid(), name: title, savedAt: new Date().toISOString(), days: packDays(days) };
  state.plans = [plan, ...state.plans.filter((p) => p !== same)];
  save();
  renderSavedPlans();
  toast(`「${title}」を保存しました`);
  return true;
}

// 日程を置き換える前に、今の日程を残しておく
function keepCurrentDays() {
  const now = routesOf(state.days);
  if (!state.days.length || now === routesOf(sampleDays()) || state.plans.some((p) => routesOf(p.days) === now)) return;
  const autos = state.plans.filter((p) => p.auto).slice(0, AUTO_KEEP - 1);
  const first = parsePoints(state.days[0].route)[0] || '';
  const plan = {
    id: uid(), auto: true, name: `前の日程（${first ? `${first}発・` : ''}${state.days.length}日）`, savedAt: new Date().toISOString(), days: packDays(state.days),
  };
  state.plans = [...state.plans.filter((p) => !p.auto), plan, ...autos];
  save();
  renderSavedPlans();
}

function usePlan(id) {
  const plan = state.plans.find((p) => p.id === id);
  if (!plan || !confirm(`「${plan.name}」を今の日程にしますか？（今の日程は「前の日程」として残ります）`)) return;
  keepCurrentDays();
  state.days = unpackDays(plan.days);
  save();
  renderAll();
  showWholeRoute();
  if (!plan.auto) document.getElementById('plan-name').value = plan.name;
  toast(`「${plan.name}」を日程にしました。`, [
    { label: '道のりを計算', onClick: () => { location.hash = '#map'; calcAllRoutes(); } },
  ], 10000);
  location.hash = '#plan';
}

function renderSavedPlans() {
  const box = document.getElementById('plan-list');
  if (!state.plans.length) {
    box.innerHTML = '<p class="note">まだ保存したプランはありません。</p>';
    return;
  }
  const row = (p) => {
    const s = planStats(p);
    return `<div class="saved-plan" data-plan="${escapeHtml(p.id)}">
      <b>${escapeHtml(p.name)}</b>
      <small>${s.days}日・${Math.round(s.km).toLocaleString('ja-JP')}km・${yen(s.cost)}・${escapeHtml(p.savedAt.slice(0, 10).replace(/-/g, '/'))}</small>
      <div class="buttons">
        <button type="button" class="small" data-plan-act="use">使う</button>
        <button type="button" class="small" data-plan-act="rename">${p.auto ? '名前を付けて残す' : '名前を変える'}</button>
        <button type="button" class="small" data-plan-act="remove">削除</button>
      </div></div>`;
  };
  const autos = state.plans.filter((p) => p.auto);
  box.innerHTML = state.plans.filter((p) => !p.auto).map(row).join('')
    + (autos.length ? `<details><summary>自動で残した前の日程（${autos.length}件）</summary>${autos.map(row).join('')}</details>` : '');
}

function handlePlanClick(e) {
  const act = e.target.dataset.planAct;
  const row = e.target.closest('[data-plan]');
  if (!act || !row) return;
  const plan = state.plans.find((p) => p.id === row.dataset.plan);
  if (!plan) return;
  if (act === 'use') {
    usePlan(plan.id);
    return;
  }
  if (act === 'remove') {
    const before = state.plans;
    state.plans = state.plans.filter((p) => p !== plan);
    toast(`「${plan.name}」を削除しました`, [{
      label: '元に戻す',
      onClick: () => { state.plans = before; save(); renderSavedPlans(); },
    }], 8000);
  } else {
    const name = (prompt('プランの名前', plan.auto ? '' : plan.name) || '').trim().slice(0, 40);
    if (!name) return;
    if (state.plans.some((p) => p !== plan && !p.auto && p.name === name)) {
      toast('同じ名前のプランがあります。別の名前にしてください');
      return;
    }
    plan.name = name;
    delete plan.auto;
  }
  save();
  renderSavedPlans();
}

// ----- 登録したスポットを、候補に混ぜる -----

// 観光で回る場所ではないもの（自動では候補にしない）
const NOT_SIGHT = /駐車場|ガソリンスタンド|キャンプ場|ネカフェ|コンビニ|自宅|実家|知人|友達|友人|の家$/;

function sightSpots() {
  return state.spots.filter((s) => !NOT_SIGHT.test(`${s.category} ${s.name}`));
}

// まだ達成していない、ミッションの目的地（スポットに登録してある場所は除く）
function missionPlaces() {
  const seen = new Set();
  return (state.missions || []).filter((m) => !m.done).flatMap((m) => m.targets
    .filter((t) => !t.done && t.lat != null && !NOT_SIGHT.test(t.name) && !isSpotAdded(t) && !seen.has(t.name) && seen.add(t.name))
    .map((t) => ({ id: t.id, name: t.name, lat: t.lat, lng: t.lng, priority: 4, category: '', mission: m.title })));
}

// 名前・分類・メモから、特徴を推測する（places.js の s / m / h / o と同じ）
function spotTags(s) {
  const text = `${s.name} ${s.category || ''} ${s.memo || ''}`;
  return [
    [/海|岬|浜|ビーチ|港|灯台|島/, 's'],
    [/山|高原|峠|滝|湖|展望|渓谷|ライン|スカイ/, 'm'],
    [/城|寺|神社|神宮|大社|史跡|町並|街並|まちなみ/, 'h'],
    [/温泉|湯/, 'o'],
  ].filter(([re]) => re.test(text)).map(([, tag]) => tag).join('');
}

// アプリの名所データに、自分のスポットを足したリスト。同じ場所は自分のほうを使う
function placesWithMine() {
  const mine = [...sightSpots(), ...missionPlaces()].map((s) => {
    const nearest = PLACES.reduce((x, p) => (haversineKm([s.lat, s.lng], [p.lat, p.lng]) < haversineKm([s.lat, s.lng], [x.lat, x.lng]) ? p : x));
    const same = haversineKm([s.lat, s.lng], [nearest.lat, nearest.lng]) < 0.5 ? nearest : null;
    if (s.mission && same) return null; // 名所データにある目的地は、もう候補に入っている
    return {
      name: s.name, lat: s.lat, lng: s.lng, pref: nearest.pref, isle: nearest.isle, own: s.mission ? '🎯' : '📌', same,
      // 自分で登録した場所は行きたい場所なので、1つ上の扱いにする
      priority: Math.max(Math.min(5, (num(s.priority) || 3) + 1), same ? same.priority : 0),
      tags: [...new Set(spotTags(s) + (same ? same.tags : ''))].join(''),
    };
  }).filter(Boolean);
  return [...PLACES.filter((p) => !mine.some((m) => m.same === p || m.name === p.name)), ...mine];
}

// 行き先が合う、保存したプラン（自動プランの候補の上に出す）
function matchingPlans(pool, days) {
  return state.plans.filter((plan) => {
    if (plan.auto || (days && plan.days.length > days)) return false;
    const spots = [...new Set(plan.days.flatMap((d) => parsePoints(d.route)))].map((name) => {
      const saved = plan.days.flatMap((d) => d.points || []).find((p) => p.name === name);
      const known = saved ? null : knownPlace(name);
      return saved ? saved.pos : known && [known.lat, known.lng];
    }).filter(Boolean);
    const inside = spots.filter((pos) => pool.some((p) => haversineKm(pos, [p.lat, p.lng]) < 15)).length;
    return inside >= 2 && inside >= spots.length * 0.6;
  });
}

// ----- スポットやミッションの目的地を、日程のルートにつなぐ -----

const thinCache = new WeakMap(); // 間引いた線（近い日を探す計算を軽くするため）
function thinDayLine(day) {
  const line = dayLine(day);
  if (!line) return null;
  if (!thinCache.has(line)) thinCache.set(line, thinLine(line, 2));
  return thinCache.get(line);
}

// その場所が何日目のルートにあるか。{ index, km, on } を返す（on は経由地になっているか）
function whereOnRoute(place) {
  const pos = [place.lat, place.lng];
  const name = safeName(place.name);
  let best = null;
  state.days.forEach((day, index) => {
    if ((day.points || []).some((p) => p.name === name || haversineKm(p.pos, pos) < 0.3)) {
      if (!best || !best.on) best = { index, km: 0, on: true };
      return;
    }
    const line = best && best.on ? null : thinDayLine(day);
    if (!line) return;
    const km = distanceToLineKm(pos, line);
    if (!best || km < best.km) best = { index, km, on: false };
  });
  return best;
}

const FAR_KM = 50; // これより離れていたら、入れる前に確かめる

// いちばん近くを通る日に入れる
function putSpotInDays(spot) {
  const near = whereOnRoute(spot);
  if (!near) {
    toast('先に日程を作って、地図で距離を計算してください');
    return;
  }
  if (near.on) {
    toast(`「${spot.name}」は、もう${near.index + 1}日目に入っています`);
    return;
  }
  if (near.km > FAR_KM && !confirm(`いちばん近い${near.index + 1}日目のルートからでも、約${Math.round(near.km)}km離れています。入れますか？`)) return;
  insertSight(state.days[near.index], spot);
}

// まとめて入れる。遠すぎる場所は入れずに知らせる
async function putPlacesInDays(places) {
  const groups = new Map();
  const far = [];
  let already = 0;
  for (const p of places) {
    const near = whereOnRoute(p);
    if (!near) {
      toast('先に日程を作って、地図で距離を計算してください');
      return;
    }
    const day = state.days[near.index];
    if (near.on) already++;
    else if (near.km > FAR_KM) far.push(p.name);
    else groups.set(day, [...(groups.get(day) || []), p]);
  }
  const changes = [];
  const errors = [];
  let count = 0;
  let extra = 0;
  if (groups.size) toast('ルートに入れて計算しています…', [], 3000);
  for (const [day, list] of groups) {
    try {
      const { before } = await addPlacesToDay(day, list);
      changes.push({ day, before });
      count += list.length;
      extra += day.km - num(before.km);
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (changes.length) afterSightChange();
  toast([
    count ? `${count}か所をルートに入れました（${extra >= 0 ? '+' : ''}${extra}km）。` : '新しく入れた場所はありません。',
    already ? `${already}か所はもう入っています。` : '',
    far.length ? `遠いので入れていません：${far.join('、')}。「この目的地でプランを作る」なら回れます。` : '',
    [...new Set(errors)].join(' '),
  ].filter(Boolean).join(''), changes.length ? [{ label: '元に戻す', onClick: () => undoDays(changes) }] : [], 15000);
}

// ----- ファイルに書き出す・読み込む -----

async function exportLibrary() {
  const data = {
    app: 'touring-planner', version: 1, savedAt: new Date().toISOString(),
    plans: state.plans.filter((p) => !p.auto), spots: state.spots,
  };
  if (!data.plans.length && !data.spots.length) {
    toast('まだ保存したプランもスポットもありません');
    return;
  }
  const name = `touring-planner-${data.savedAt.slice(0, 10)}.json`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// ファイルの中身は信用せず、必要な項目だけを正しい形にして取り込む
function readLibrary(text) {
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('ファイルを読み込めませんでした'); }
  if (!data || data.app !== 'touring-planner') throw new Error('このアプリで書き出したファイルではありません');
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const inRange = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const readDay = (d) => {
    const points = (Array.isArray(d.points) ? d.points : [])
      .filter((p) => p && str(p.name, 100) && Array.isArray(p.pos) && inRange(p.pos[0], p.pos[1]))
      .map((p) => {
        const via = (Array.isArray(p.via) ? p.via : []).filter((v) => Array.isArray(v) && inRange(v[0], v[1])).slice(0, DAY_MAX_COORDS).map((v) => [v[0], v[1]]);
        return { name: str(p.name, 100), pos: [p.pos[0], p.pos[1]], ...(via.length ? { via } : {}) };
      });
    return {
      route: str(d.route, 1000), km: num(d.km), stay: STAY_TYPES[d.stay] ? d.stay : 'キャンプ',
      stayPrice: d.stayPrice === '' || d.stayPrice == null ? '' : num(d.stayPrice), toll: num(d.toll), sight: num(d.sight),
      kmSource: ['route', 'estimate', 'manual'].includes(d.kmSource) ? d.kmSource : null,
      ...(num(d.minutes) ? { minutes: num(d.minutes) } : {}),
      ...(points.length >= 2 ? { points } : {}),
    };
  };
  const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  return {
    plans: list(data.plans).filter((p) => str(p.name, 40) && list(p.days).length)
      .map((p) => ({ id: uid(), name: str(p.name, 40), savedAt: /^\d{4}-\d\d-\d\d/.test(p.savedAt) ? str(p.savedAt, 30) : new Date().toISOString(), days: list(p.days).slice(0, 200).map(readDay) })),
    spots: list(data.spots).filter((s) => str(s.name, 100) && inRange(s.lat, s.lng)).map((s) => ({
      name: str(s.name, 100), lat: s.lat, lng: s.lng, memo: str(s.memo, 1000), category: str(s.category, 50),
      priority: Math.min(5, Math.max(1, Math.round(num(s.priority)) || 3)), must: s.must === true, stayHere: s.stayHere === true,
    })),
  };
}

async function importLibrary(file) {
  try {
    const data = readLibrary(await file.text());
    let plans = 0;
    data.plans.forEach((p) => {
      const same = state.plans.find((q) => !q.auto && q.name === p.name);
      if (same && routesOf(same.days) === routesOf(p.days)) return; // まったく同じものは足さない
      let name = p.name;
      for (let n = 2; state.plans.some((q) => !q.auto && q.name === name); n++) name = `${p.name.slice(0, 35)} (${n})`;
      state.plans.unshift({ ...p, name });
      plans++;
    });
    const fresh = data.spots.filter((s) => !isSpotAdded(s));
    fresh.forEach((s) => {
      state.spots.push({ id: uid(), source: 'user', ...s });
      rememberPlace(s.name, s.lat, s.lng);
    });
    save();
    renderSavedPlans();
    renderSpots();
    drawSpots();
    toast(`プラン${plans}件、スポット${fresh.length}件を取り込みました`);
  } catch (e) {
    toast(e.message);
  }
}

function initPlans() {
  renderSavedPlans();
  document.getElementById('plan-save-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (storePlan(document.getElementById('plan-name').value, state.days)) document.activeElement.blur();
  });
  document.getElementById('plan-list').addEventListener('click', handlePlanClick);
  document.getElementById('library-export').addEventListener('click', exportLibrary);
  document.getElementById('library-file').addEventListener('change', (e) => {
    if (e.target.files[0]) importLibrary(e.target.files[0]);
    e.target.value = '';
  });
}
