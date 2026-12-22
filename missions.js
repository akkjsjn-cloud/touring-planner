'use strict';

// ===== ミッション（フェーズ6） =====
// 種類
//   spots          … スポットめぐり（半径200m以内に入ると自動で達成）
//   photo          … 写真（対象のスポットの近くで撮る／対象がなければ枚数）
//   distance_day   … 1日に走る距離
//   distance_total … 累計の距離
//   budget_streak  … 予算内に収まった日が何日続いたか
//   camp_nights    … キャンプした泊数
//   manual         … チェックリスト（手でチェック）
// スピードを競うミッションは、安全のため作らない

const GEOFENCE_M = 200;     // スポットに着いたと判断する距離
const PHOTO_RADIUS_M = 300; // 写真がスポットで撮られたと判断する距離

const MISSION_TYPES = {
  spots: 'スポットめぐり',
  photo: '写真',
  distance_day: '1日の距離',
  distance_total: '累計の距離',
  budget_streak: '予算内の連続日数',
  camp_nights: 'キャンプの泊数',
  manual: 'チェックリスト',
};

const VIA_LABELS = { live: '📍到着', track: '🛰️記録', photo: '📷写真', manual: '✋手動' };

let targetsResolved = false;
let photoMissionId = null;
const photoUrls = {}; // 写真ID → 表示用URL

function makeTarget(name, lat = null, lng = null) {
  return { id: uid(), name, lat, lng, done: false, doneAt: null, via: null };
}

function makeMission(title, type, goal, targetNames = [], preset = false) {
  return {
    id: uid(),
    title,
    type,
    goal,
    targets: targetNames.map((n) => makeTarget(n)),
    photos: [],
    done: false,
    doneAt: null,
    preset,
  };
}

// 最初から用意しておくミッション
function presetMissions() {
  return [
    makeMission('ゆるキャン△の聖地めぐり', 'spots', 5, ['本栖湖', '四尾連湖', '身延駅', '笛吹川フルーツ公園', '下部温泉駅'], true),
    makeMission('富士山が見える湖を3つ制覇', 'spots', 3, ['本栖湖', '精進湖', '西湖(山梨)', '河口湖', '山中湖'], true),
    makeMission('本州最北端に到達', 'spots', 1, ['大間崎'], true),
    makeMission('1日300km走る', 'distance_day', 300, [], true),
    makeMission('累計1,000km走る', 'distance_total', 1000, [], true),
    makeMission('3日連続で予算内', 'budget_streak', 3, [], true),
    makeMission('キャンプ5泊', 'camp_nights', 5, [], true),
    makeMission('ご当地グルメを写真で5つ記録', 'photo', 5, [], true),
  ];
}

// ほかの機能から、場所のリストでミッションを作る（自動プランニングなど）
function createMissionFromPlaces(title, places) {
  const m = makeMission(title, 'spots', places.length);
  m.targets = places.map((p) => makeTarget(p.name, p.lat, p.lng));
  state.missions.push(m);
  save();
  renderMissions();
  drawMissions();
  return m;
}

// ----- 進み具合 -----

function maxBudgetStreak() {
  let best = 0;
  let run = 0;
  state.days.forEach((day, i) => {
    const has = state.expenses.some((e) => e.dayIndex === i);
    if (has && actualOfDay(i) <= calcDay(day).total) {
      run++;
      best = Math.max(best, run);
    } else {
      run = 0;
    }
  });
  return best;
}

function campNights() {
  const today = todayIndex();
  if (today === null) return 0;
  return state.days.filter((d, i) => i < today && d.stay === 'キャンプ').length;
}

// { value, goal, unit }
function progress(m) {
  const doneTargets = m.targets.filter((t) => t.done).length;
  switch (m.type) {
    case 'spots':
    case 'manual':
      return { value: doneTargets, goal: m.goal || m.targets.length, unit: 'か所' };
    case 'photo':
      return m.targets.length
        ? { value: doneTargets, goal: m.goal || m.targets.length, unit: 'か所' }
        : { value: m.photos.length, goal: m.goal, unit: '枚' };
    case 'distance_day': {
      const byDate = typeof trackKmByDate === 'function' ? trackKmByDate() : {};
      return { value: Math.round(Math.max(0, ...Object.values(byDate))), goal: m.goal, unit: 'km' };
    }
    case 'distance_total':
      return { value: Math.round(typeof trackTotalKm === 'function' ? trackTotalKm() : 0), goal: m.goal, unit: 'km' };
    case 'budget_streak':
      return { value: maxBudgetStreak(), goal: m.goal, unit: '日' };
    case 'camp_nights':
      return { value: campNights(), goal: m.goal, unit: '泊' };
    default:
      return { value: 0, goal: m.goal, unit: '' };
  }
}

// 達成したミッションに印をつける
function updateMissionProgress() {
  let changed = false;
  state.missions.forEach((m) => {
    const p = progress(m);
    if (!m.done && p.goal > 0 && p.value >= p.goal) {
      m.done = true;
      m.doneAt = Date.now();
      changed = true;
      toast(`🏅 ミッション達成：${m.title}`, [], 10000);
    }
  });
  if (changed) {
    save();
    renderMissions();
    drawMissions();
  }
}

function onExpensesChanged() {
  updateMissionProgress();
  renderMissions();
}

// ----- 到着の判定 -----

function markTarget(m, t, via) {
  t.done = true;
  t.doneAt = Date.now();
  t.via = via;
}

// 今いる場所の近くに、まだ達成していないスポットがあれば達成にする
function checkMissionsAt(lat, lng, via) {
  let hit = false;
  state.missions.forEach((m) => {
    if (m.type !== 'spots') return;
    m.targets.forEach((t) => {
      if (t.done || t.lat == null) return;
      if (haversineKm([lat, lng], [t.lat, t.lng]) * 1000 <= GEOFENCE_M) {
        markTarget(m, t, via);
        hit = true;
        toast(`✅ ${t.name}に到着！（${m.title}）`, [], 10000);
      }
    });
  });
  if (hit) {
    save();
    updateMissionProgress();
    renderMissions();
    drawMissions();
  }
}

// 今いる場所で判定する（iPhoneは走っている間に位置を取れないので、止まって開いたときに判定する）
function checkMissionsHere() {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(
    (pos) => checkMissionsAt(pos.coords.latitude, pos.coords.longitude, 'live'),
    (err) => console.warn(err),
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
  );
}

// 走った記録（GPXを含む）で、あとからまとめて判定する
function checkMissionsWithTrack() {
  const points = typeof trackPoints !== 'undefined' ? trackPoints : [];
  let count = 0;
  state.missions.forEach((m) => {
    if (m.type !== 'spots') return;
    m.targets.forEach((t) => {
      if (t.done || t.lat == null) return;
      if (points.some((p) => haversineKm([p.lat, p.lng], [t.lat, t.lng]) * 1000 <= GEOFENCE_M)) {
        markTarget(m, t, 'track');
        count++;
      }
    });
  });
  save();
  updateMissionProgress();
  renderMissions();
  drawMissions();
  toast(count ? `走った記録から、${count}か所の到着を見つけました` : '走った記録の中に、新しく到着したスポットはありませんでした');
}

// 名前しかない目的地の場所を調べる（ミッションのページを開いたとき）
async function resolveTargets() {
  if (targetsResolved) return;
  targetsResolved = true;
  const status = document.getElementById('mission-status');
  const pending = state.missions.flatMap((m) => m.targets.filter((t) => t.lat == null).map((t) => t));
  for (let i = 0; i < pending.length; i++) {
    const t = pending[i];
    status.textContent = `目的地の場所を調べています… ${i + 1}/${pending.length}（${t.name}）`;
    try {
      const candidates = await geocodeCandidates(t.name);
      if (candidates.length) {
        t.lat = candidates[0].lat;
        t.lng = candidates[0].lng;
      }
    } catch (e) {
      console.warn(e);
      break;
    }
  }
  status.textContent = '';
  save();
  renderMissions();
  drawMissions();
}

// ----- 写真 -----

// 写真を縮小してJPEGにする（容量を抑えるため）
function resizeImage(file, max = 1280) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('写真を変換できませんでした'))), 'image/jpeg', 0.8);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('写真を読み込めませんでした'));
    };
    img.src = url;
  });
}

// 撮影したときの位置（取れなければ、最後にわかっている位置）
function currentPositionOrNull() {
  return new Promise((resolve) => {
    const fallback = () => resolve(typeof lastFix !== 'undefined' && lastFix ? [lastFix.lat, lastFix.lng] : null);
    if (!navigator.geolocation) {
      fallback();
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve([pos.coords.latitude, pos.coords.longitude]),
      fallback,
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  });
}

async function savePhoto(file) {
  const m = state.missions.find((x) => x.id === photoMissionId);
  if (!m) return;
  try {
    const [blob, pos] = await Promise.all([resizeImage(file), currentPositionOrNull()]);
    const photo = { id: uid(), missionId: m.id, blob, lat: pos ? pos[0] : null, lng: pos ? pos[1] : null, t: Date.now() };

    // 対象のスポットがあるミッションなら、近くのスポットを達成にする
    let message = '写真を保存しました';
    if (m.targets.length) {
      const near = pos && m.targets
        .filter((t) => !t.done && t.lat != null)
        .map((t) => ({ t, d: haversineKm(pos, [t.lat, t.lng]) * 1000 }))
        .filter((x) => x.d <= PHOTO_RADIUS_M)
        .sort((a, b) => a.d - b.d)[0];
      if (near) {
        markTarget(m, near.t, 'photo');
        photo.targetId = near.t.id;
        message = `📷 ${near.t.name}で写真を撮りました！`;
      } else if (m.type === 'photo') {
        message = pos
          ? '近くに対象のスポットがありません（写真は保存しました）'
          : '位置がわからなかったので、スポットの判定はできませんでした（写真は保存しました）';
      }
    }
    await dbPut('photos', photo);
    m.photos.push(photo.id);
    save();
    updateMissionProgress();
    renderMissions();
    drawMissions();
    toast(message);
  } catch (e) {
    toast(e.message);
  }
}

async function photoUrl(id) {
  if (!photoUrls[id]) {
    const photo = await dbGet('photos', id);
    if (!photo) return null;
    photoUrls[id] = URL.createObjectURL(photo.blob);
  }
  return photoUrls[id];
}

// ミッションのアルバム（サムネイル）を表示する
async function fillAlbums() {
  const boxes = document.querySelectorAll('[data-album]');
  for (const box of boxes) {
    const m = state.missions.find((x) => x.id === box.dataset.album);
    if (!m) continue;
    const urls = await Promise.all(m.photos.map(photoUrl));
    box.innerHTML = urls.filter(Boolean)
      .map((u) => `<img src="${u}" alt="ミッションの写真" data-view-photo="${u}">`).join('');
  }
}

// 今の日程のルートの経由地から、ミッションを作る（出発地と最後のゴールは除く）
function createMissionFromRoute() {
  const points = state.days.flatMap((d) => d.points || []);
  const first = points[0];
  const last = points[points.length - 1];
  const seen = new Set();
  const places = points
    .filter((p) => ![first, last].some((q) => q.name === p.name) && p.name !== '現在地' && !seen.has(p.name) && seen.add(p.name))
    .map((p) => ({ name: p.label && safeName(p.label) === p.name ? p.label : p.name, lat: p.pos[0], lng: p.pos[1] }));
  if (!places.length) {
    toast('先に地図で「地名から距離を計算」を押してください');
    return;
  }
  createMissionFromPlaces(`今の日程（${state.days.length}日）のスポットをめぐる`, places);
  toast(`ルートの${places.length}か所からミッションを作りました`);
}

// ----- 表示 -----

// 目的地が、何日目のルートにあるか。入っていなければ「ルートに入れる」を出す
function targetRouteHtml(m, t) {
  if (t.done) return '';
  const near = whereOnRoute(t);
  if (!near) return '';
  if (near.on) return `<small class="on-route">🏍️ ${near.index + 1}日目</small>`;
  return `<small>${near.index + 1}日目から${near.km < 10 ? near.km.toFixed(1) : Math.round(near.km)}km</small>
    <button type="button" class="link" data-target-route="${m.id}:${t.id}">＋ ルートに入れる</button>`;
}

// まだ達成していない、場所がわかっている目的地
function openTargets(m) {
  return m.targets.filter((t) => !t.done && t.lat != null);
}

function renderMissions() {
  const box = document.getElementById('mission-list');
  if (!box || !state.missions) return;
  const doneCount = state.missions.filter((m) => m.done).length;
  document.getElementById('mission-badges').innerHTML = `🏅 達成 <b>${doneCount}</b> / ${state.missions.length}`;

  box.innerHTML = state.missions.map((m) => {
    const p = progress(m);
    const pct = p.goal ? Math.min(100, Math.round((p.value / p.goal) * 100)) : 0;
    const targets = m.targets.map((t) => `
      <li class="${t.done ? 'done' : ''}">
        <label class="check"><input type="checkbox" data-toggle-target="${m.id}:${t.id}"${t.done ? ' checked' : ''}>
          ${escapeHtml(t.name)}</label>
        ${t.done && t.via ? `<small>${VIA_LABELS[t.via] || ''}</small>` : ''}
        ${t.lat == null ? '<small class="minus">場所未確定</small>' : targetRouteHtml(m, t)}
        <button type="button" class="link" data-remove-target="${m.id}:${t.id}">×</button>
      </li>`).join('');
    return `
    <div class="card mission${m.done ? ' done' : ''}">
      <div class="spot-title">
        <b>${m.done ? '🏅 ' : ''}${escapeHtml(m.title)}</b><span class="spacer"></span>
        <small>${MISSION_TYPES[m.type] || ''}</small>
      </div>
      <div class="progress"><span style="width:${pct}%"></span></div>
      <p class="note">${p.value.toLocaleString('ja-JP')} / ${p.goal.toLocaleString('ja-JP')} ${p.unit}
        ${m.type === 'camp_nights' && !state.settings.startDate ? '（設定で出発日を入れると数えます）' : ''}
        ${m.type.startsWith('distance') ? '（走行記録から計算）' : ''}</p>
      ${m.targets.length ? `<ul class="targets">${targets}</ul>` : ''}
      <div class="album" data-album="${m.id}"></div>
      ${openTargets(m).length ? `<div class="buttons">
        <button type="button" class="small go" data-mission-route="${m.id}">🔗 目的地をルートに入れる</button>
        <button type="button" class="small go" data-mission-plan="${m.id}">✨ この目的地でプランを作る</button>
      </div>` : ''}
      <div class="buttons">
        ${['spots', 'photo', 'manual'].includes(m.type) ? `<button type="button" class="small" data-add-target="${m.id}">＋ 目的地</button>` : ''}
        <button type="button" class="small" data-take-photo="${m.id}">📷 写真</button>
        <button type="button" class="small" data-edit-goal="${m.id}">目標を変える</button>
        <button type="button" class="small" data-rename="${m.id}">名前を変える</button>
        <button type="button" class="small" data-remove-mission="${m.id}">削除</button>
      </div>
    </div>`;
  }).join('');
  fillAlbums();
}

function drawMissions() {
  if (!missionLayer) return;
  missionLayer.clear();
  state.missions.forEach((m) => {
    m.targets.forEach((t) => {
      if (t.lat == null) return;
      MV.emoji(missionLayer, [t.lat, t.lng], t.done ? '✅' : '🎯',
        `<b>${escapeHtml(t.name)}</b><br><small>${escapeHtml(m.title)}${t.done ? '（達成）' : ''}</small>${streetViewLink([t.lat, t.lng], t.name)}${t.done ? '' : `<br>${targetRouteHtml(m, t)}`}`,
        (el) => el.querySelectorAll('[data-target-route]').forEach((b) => b.addEventListener('click', () => putSpotInDays(t))));
    });
  });
  // 写真の場所
  dbGetAll('photos').then((photos) => {
    photos.filter((p) => p.lat != null).forEach((p) => {
      // 写真はポップアップを開いたときに読み込む
      MV.emoji(missionLayer, [p.lat, p.lng], '📷', async () => {
        const url = await photoUrl(p.id);
        return url ? `<img src="${url}" class="popup-photo" alt="写真">` : '写真が見つかりません';
      });
    });
  }).catch((e) => console.warn(e));
}

// ----- 操作 -----

function findMission(id) {
  return state.missions.find((m) => m.id === id);
}

async function handleMissionClick(e) {
  const { targetRoute, missionRoute, missionPlan } = e.target.dataset;
  if (targetRoute) {
    const [mid, tid] = targetRoute.split(':');
    putSpotInDays(findMission(mid).targets.find((t) => t.id === tid));
    return;
  }
  if (missionRoute) {
    e.target.disabled = true; // 続けて押されないように
    await putPlacesInDays(openTargets(findMission(missionRoute)));
    renderMissions();
    return;
  }
  if (missionPlan) {
    const m = findMission(missionPlan);
    planFromTargets(m.title, openTargets(m));
    return;
  }
  const d = e.target.dataset;
  if (d.viewPhoto) {
    document.getElementById('photo-viewer-img').src = d.viewPhoto;
    document.getElementById('photo-viewer').hidden = false;
    return;
  }
  if (d.takePhoto) {
    photoMissionId = d.takePhoto;
    document.getElementById('photo-input').click();
    return;
  }
  if (d.addTarget) {
    const name = prompt('目的地の名前（例：本栖湖、若狭(福井)）');
    if (!name) return;
    const m = findMission(d.addTarget);
    const t = makeTarget(name.trim());
    m.targets.push(t);
    m.done = false;
    try {
      const c = await geocodeCandidates(t.name);
      if (c.length) {
        t.lat = c[0].lat;
        t.lng = c[0].lng;
      } else {
        toast(`「${t.name}」の場所が見つかりませんでした。手でチェックすることはできます。`);
      }
    } catch (err) {
      toast(err.message);
    }
  } else if (d.removeTarget) {
    const [mid, tid] = d.removeTarget.split(':');
    const m = findMission(mid);
    m.targets = m.targets.filter((t) => t.id !== tid);
  } else if (d.editGoal) {
    const m = findMission(d.editGoal);
    const value = prompt(`目標（${progress(m).unit}）`, m.goal);
    if (value === null) return;
    m.goal = Math.max(1, num(value));
    m.done = false;
  } else if (d.rename) {
    const m = findMission(d.rename);
    const value = prompt('ミッションの名前', m.title);
    if (!value) return;
    m.title = value.trim();
  } else if (d.removeMission) {
    if (!confirm('このミッションを削除しますか？')) return;
    state.missions = state.missions.filter((m) => m.id !== d.removeMission);
  } else {
    return;
  }
  save();
  updateMissionProgress();
  renderMissions();
  drawMissions();
}

// チェックボックスで手動で達成／取り消し
function handleMissionChange(e) {
  const key = e.target.dataset.toggleTarget;
  if (!key) return;
  const [mid, tid] = key.split(':');
  const m = findMission(mid);
  const t = m.targets.find((x) => x.id === tid);
  if (e.target.checked) markTarget(m, t, 'manual');
  else {
    t.done = false;
    t.via = null;
    m.done = false;
  }
  save();
  updateMissionProgress();
  renderMissions();
  drawMissions();
}

// 新しいミッションを作る
function createMissionFromForm() {
  const title = document.getElementById('new-mission-title').value.trim();
  const type = document.getElementById('new-mission-type').value;
  const goal = num(document.getElementById('new-mission-goal').value);
  const names = document.getElementById('new-mission-targets').value
    .split(/[\n,、→]/).map((s) => s.trim()).filter(Boolean);
  if (!title) {
    toast('ミッションの名前を入れてください');
    return;
  }
  const m = makeMission(title, type, goal || names.length || 1, names);
  state.missions.push(m);
  save();
  ['new-mission-title', 'new-mission-goal', 'new-mission-targets'].forEach((id) => {
    document.getElementById(id).value = '';
  });
  targetsResolved = false;
  resolveTargets();
  renderMissions();
  toast(`ミッション「${title}」を作りました`);
}

function onMissionsShown() {
  resolveTargets();
  updateMissionProgress();
  renderMissions();
}

function initMissions() {
  if (!state.missions) {
    state.missions = presetMissions();
    save();
  }
  document.getElementById('new-mission-type').innerHTML = Object.entries(MISSION_TYPES)
    .map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  document.getElementById('new-mission-create').addEventListener('click', createMissionFromForm);
  document.getElementById('mission-from-spots').addEventListener('click', () => {
    if (!state.spots.length) {
      toast('スポットがまだありません');
      return;
    }
    createMissionFromPlaces('登録したスポットをめぐる', state.spots);
    toast('登録したスポットをめぐるミッションを作りました');
  });
  document.getElementById('mission-from-route').addEventListener('click', createMissionFromRoute);
  document.getElementById('mission-check-here').addEventListener('click', checkMissionsHere);
  document.getElementById('mission-check-track').addEventListener('click', checkMissionsWithTrack);
  document.getElementById('mission-list').addEventListener('click', handleMissionClick);
  document.getElementById('mission-list').addEventListener('change', handleMissionChange);
  document.getElementById('photo-input').addEventListener('change', (e) => {
    if (e.target.files[0]) savePhoto(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('photo-viewer').addEventListener('click', () => {
    document.getElementById('photo-viewer').hidden = true;
  });

  // アプリを開き直したとき、今いる場所でミッションを判定する
  // （一度でも位置情報を使ったことがある場合だけ。いきなり許可を求めないように）
  document.addEventListener('visibilitychange', () => {
    let used = false;
    try { used = localStorage.getItem('touring-planner-geo-used') === '1'; } catch (err) { /* 何もしない */ }
    if (document.visibilityState === 'visible' && used) checkMissionsHere();
  });

  drawMissions();
}
