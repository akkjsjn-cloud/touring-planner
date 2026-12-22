'use strict';

// ===== 位置情報・走行記録（フェーズ6） =====
// ・現在地をリアルタイムで追いかけて、地図を自動で動かす
// ・走っている間は操作をロックする（道路交通法：止まっているとき以外の画面の注視・操作は禁止）
// ・通ったルートを記録する（iPhoneのWebアプリは、画面を開いている間だけ位置を取れる）
// ・高速の判定、給油や宿代の記録の声かけ、ガス欠の警告、休憩の提案
// 最高速度の記録やランキングは、スピードを出すことを促すので作らない

const MOVING_KMH = 10;                  // これ以上で「走っている」
const STOP_KMH = 3;                     // これ以下で「止まっている」
const MOVING_CONFIRM_MS = 3000;         // 走り出したと判断するまで
const STOP_CONFIRM_MS = 5000;           // 止まったと判断するまで（信号待ちで操作できるように短め）
const LONG_REST_MS = 10 * 60 * 1000;    // これ以上止まったら「休憩した」とみなす
const REST_SUGGEST_MS = 2 * 60 * 60 * 1000; // 休憩なしでこれ以上走ったら休憩を提案
const HIGHWAY_KMH = 70;
const HIGHWAY_SUSTAIN_MS = 3 * 60 * 1000;
const GOOD_ACCURACY_M = 60;             // これより精度が悪い位置は記録しない

let watchId = null;
let tracking = false;
let followMode = true;
let recording = false;
let wakeLock = null;

let lastFix = null;      // 最後に取れた位置 { lat, lng, t, heading, speed }
let speedKmh = 0;
let moving = false;
let movingCandidateSince = null;
let stoppedSince = null;
let continuousStart = null; // 長い休憩なしで走り始めた時刻
let lastRestToast = 0;
let highSpeedSince = null;
let onHighway = false;
let lastHighwayCheck = 0;
let lastStopCheck = 0;
let lastFuelWarn = 0;
let lastProgressUpdate = 0;

let trackPoints = [];    // 走行記録（IndexedDBにも保存）
let lastSavedAt = 0;
let posMarker = null;
let liveLine = null;
let hiddenAt = null;     // ほかのアプリに切り替えた時刻

// ----- 計算 -----

// a から b に向かう方角（北が0度、時計回り）
function bearing(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const y = Math.sin(toRad(b.lng - a.lng)) * Math.cos(toRad(b.lat));
  const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat))
    - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// 点の並びの長さ（km）。記録の途切れ（10分以上・5km以上の飛び）は数えない
function pathKm(points) {
  let km = 0;
  for (let i = 1; i < points.length; i++) {
    const d = haversineKm([points[i - 1].lat, points[i - 1].lng], [points[i].lat, points[i].lng]);
    if (points[i].t - points[i - 1].t <= 10 * 60 * 1000 && d < 5) km += d;
  }
  return km;
}

function localDate(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 日付ごとの走行距離 { '2027-09-10': 230.5, ... }
function trackKmByDate() {
  const groups = {};
  trackPoints.forEach((p) => {
    (groups[localDate(p.t)] = groups[localDate(p.t)] || []).push(p);
  });
  const result = {};
  Object.entries(groups).forEach(([date, pts]) => { result[date] = pathKm(pts); });
  return result;
}

function trackTotalKm() {
  return pathKm(trackPoints);
}

// 最後の満タン給油から走った距離と、残りで走れる距離
function fuelRangeLeft() {
  const full = typeof lastFullFuel === 'function' ? lastFullFuel() : null;
  if (!full) return null;
  const used = pathKm(trackPoints.filter((p) => p.t >= full.t));
  return num(state.settings.tankCapacity) * efficiency() - used;
}

function currentDayIndex() {
  const i = todayIndex();
  if (i === null) return 0;
  return Math.max(0, Math.min(state.days.length - 1, i));
}

// ----- 現在地のアイコン -----

// 現在地のアイコンのHTML（車両の種類で絵が変わり、進む方向に矢印が回る）
function vehicleIconHtml(heading) {
  const emoji = state.settings.vehicleType === '車' ? '🚗' : '🏍️';
  const color = state.settings.iconColor || '#2563eb';
  const arrow = heading == null ? ''
    : `<div class="heading" style="transform:rotate(${heading}deg)"><div class="arrow" style="border-bottom-color:${color}"></div></div>`;
  return `<div class="vehicle-icon">${arrow}<div class="vehicle-body" style="background:${color}">${emoji}</div></div>`;
}

function refreshVehicleIcon() {
  if (posMarker) posMarker.setHtml(vehicleIconHtml(lastFix ? lastFix.heading : null));
}

// ----- 画面の状態 -----

function updateSpeedBadge() {
  const badge = document.getElementById('speed-badge');
  if (!tracking) {
    badge.hidden = true;
    return;
  }
  const left = fuelRangeLeft();
  badge.hidden = false;
  badge.innerHTML = `時速 <b>${Math.round(speedKmh)}</b> km`
    + (left != null ? ` ・ 燃料の残り 約<b>${Math.max(0, Math.round(left))}</b> km` : '')
    + (recording ? ' ・ <span class="rec">● 記録中</span>' : '');
}

function setFollow(value) {
  followMode = value;
  document.getElementById('btn-recenter').hidden = value || !tracking;
  if (value && lastFix) followView();
}

// 速度に合わせて、地図の縮尺を変える（速いほど広く見せる）
function followView() {
  if (!MV.ready || !lastFix) return;
  let zoom = 16;
  if (speedKmh >= 80) zoom = 13;
  else if (speedKmh >= 50) zoom = 14;
  else if (speedKmh >= 20) zoom = 15;
  MV.setView([lastFix.lat, lastFix.lng], zoom);
}

// 走っている／止まっているの切り替え
// 地図を指で動かせるかどうか
function setMapInteraction(enabled) {
  MV.setInteraction(enabled);
}

function setMoving(value, now) {
  moving = value;
  document.body.classList.toggle('moving', value);
  setMapInteraction(!value);
  if (value) {
    if (!continuousStart) continuousStart = now;
    if (!followMode) setFollow(true); // 走り出したら、自動で追いかけに戻る
  } else {
    onStopped(now);
  }
}

function updateMovingState(now) {
  if (speedKmh >= MOVING_KMH) {
    stoppedSince = null;
    if (!moving) {
      if (!movingCandidateSince) movingCandidateSince = now;
      if (now - movingCandidateSince >= MOVING_CONFIRM_MS) setMoving(true, now);
    }
  } else {
    movingCandidateSince = null;
    if (speedKmh < STOP_KMH) {
      if (!stoppedSince) stoppedSince = now;
      if (moving && now - stoppedSince >= STOP_CONFIRM_MS) setMoving(false, now);
      // 長く止まっていたら、休憩したとみなす
      if (!moving && continuousStart && now - stoppedSince >= LONG_REST_MS) continuousStart = null;
    }
  }
}

// ----- 止まったときの声かけ -----

function onStopped(now) {
  // 休憩の提案
  if (continuousStart && now - continuousStart >= REST_SUGGEST_MS && now - lastRestToast > 30 * 60 * 1000) {
    lastRestToast = now;
    const min = Math.round((now - continuousStart) / 60000);
    toast(`${Math.floor(min / 60)}時間${min % 60}分、長い休憩なしで走っています。少し休みませんか？`, [], 15000);
  }

  // 高速を降りたかもしれない
  if (onHighway) {
    toast('高速を降りましたか？', [
      {
        label: '高速代を記録',
        onClick: () => {
          onHighway = false;
          openExpenseForm({ category: 'toll', status: '見込み', dayIndex: currentDayIndex(), memo: '高速代（あとで明細と照らし合わせる）' });
        },
      },
      { label: 'まだ高速', onClick: () => {} },
    ], 20000);
    onHighway = false;
  }

  // 1分止まっていたら、ガソリンスタンドやキャンプ場にいるか調べる
  const stopAt = stoppedSince;
  setTimeout(() => {
    if (!moving && stoppedSince === stopAt && lastFix) checkNearbyStop(lastFix.lat, lastFix.lng);
  }, 60 * 1000);
}

async function checkNearbyStop(lat, lng) {
  const now = Date.now();
  if (now - lastStopCheck < 3 * 60 * 1000) return;
  lastStopCheck = now;
  try {
    const places = await overpass(`[out:json][timeout:15];(nwr["amenity"="fuel"](around:120,${lat},${lng});nwr["tourism"="camp_site"](around:250,${lat},${lng}););out center 5;`);
    const fuel = places.find((p) => p.tags.amenity === 'fuel');
    const camp = places.find((p) => p.tags.tourism === 'camp_site');
    if (fuel) {
      toast(`${fuel.name}にいます。給油しましたか？`, [
        { label: '給油を記録', onClick: () => openExpenseForm({ category: 'fuel', dayIndex: currentDayIndex(), memo: fuel.name }) },
      ], 20000);
    } else if (camp) {
      toast(`${camp.name}に着きましたか？`, [
        { label: '宿代を記録', onClick: () => openExpenseForm({ category: 'stay', dayIndex: currentDayIndex(), memo: camp.name }) },
      ], 20000);
    }
  } catch (e) {
    console.warn(e);
  }
  checkFuelRange(lat, lng);
}

// ガス欠の警告：残りで走れる距離と、近くのスタンドまでの距離を比べる
async function checkFuelRange(lat, lng) {
  const left = fuelRangeLeft();
  const now = Date.now();
  if (left == null || left > 100 || now - lastFuelWarn < 10 * 60 * 1000) return;
  lastFuelWarn = now;
  try {
    const stations = await overpass(`[out:json][timeout:20];nwr["amenity"="fuel"](around:30000,${lat},${lng});out center 30;`);
    if (!stations.length) {
      toast(`燃料の残りで走れるのは約${Math.round(left)}kmです。30km以内にスタンドが見つかりません。早めに給油してください。`, [], 20000);
      return;
    }
    const nearest = stations
      .map((s) => ({ ...s, km: haversineKm([lat, lng], [s.lat, s.lng]) * ROAD_FACTOR }))
      .sort((a, b) => a.km - b.km)[0];
    toast(`燃料の残りで走れるのは約${Math.round(left)}km。いちばん近いスタンドまで約${Math.round(nearest.km)}km（${nearest.name}）です。`, [
      { label: '地図で見る', onClick: () => { showPoiResults([{ ...nearest, category: 'fuel' }]); MV.setView([nearest.lat, nearest.lng], 14); } },
    ], 20000);
  } catch (e) {
    console.warn(e);
  }
}

// ----- 高速に乗ったかの簡易判定 -----
// 時速70km以上が3分続いたら、近くに高速道路があるか調べる

function checkHighway(now) {
  if (speedKmh < HIGHWAY_KMH) {
    highSpeedSince = null;
    return;
  }
  if (!highSpeedSince) highSpeedSince = now;
  if (onHighway || now - highSpeedSince < HIGHWAY_SUSTAIN_MS || now - lastHighwayCheck < 5 * 60 * 1000) return;
  lastHighwayCheck = now;
  const { lat, lng } = lastFix;
  overpassRaw(`[out:json][timeout:15];way(around:80,${lat},${lng})["highway"~"^(motorway|motorway_link)$"];out tags 3;`)
    .then((ways) => {
      // 無料区間（toll=no）は除く
      if (ways.some((w) => (w.tags || {}).toll !== 'no')) onHighway = true;
    })
    .catch((e) => console.warn(e));
}

// ----- 位置が届いたとき -----

function onPosition(pos) {
  const now = pos.timestamp || Date.now();
  const lat = pos.coords.latitude;
  const lng = pos.coords.longitude;
  const accuracy = pos.coords.accuracy ?? 0;
  let speed = pos.coords.speed;     // 秒速m（取れないことがある）
  let heading = pos.coords.heading; // 方角（取れないことがある）

  if (lastFix) {
    const dt = (now - lastFix.t) / 1000;
    const dKm = haversineKm([lastFix.lat, lastFix.lng], [lat, lng]);
    // 速度が取れなければ、前の位置との距離と時間から計算する
    if ((speed == null || Number.isNaN(speed)) && dt > 0) speed = (dKm * 1000) / dt;
    if ((heading == null || Number.isNaN(heading)) && dKm > 0.01) heading = bearing(lastFix, { lat, lng });
  }
  speedKmh = speed != null && !Number.isNaN(speed) ? speed * 3.6 : 0;
  if (heading == null || Number.isNaN(heading)) heading = lastFix ? lastFix.heading : null;
  lastFix = { lat, lng, t: now, heading, speed: speedKmh, accuracy };

  if (MV.ready) {
    if (!posMarker) {
      posMarker = MV.marker(posLayer, [lat, lng], { html: vehicleIconHtml(heading), size: [44, 44], zIndex: 1000 });
    } else {
      posMarker.setPos([lat, lng]);
      posMarker.setHtml(vehicleIconHtml(heading));
    }
    if (followMode) followView();
  }

  updateMovingState(now);
  if (accuracy <= GOOD_ACCURACY_M) recordPoint(now);
  checkHighway(now);
  if (typeof navOnPosition === 'function') navOnPosition(lat, lng, accuracy);
  if (typeof checkMissionsAt === 'function') checkMissionsAt(lat, lng, 'live');
  updateSpeedBadge();

  // 距離のミッションの進み具合を、ときどき更新する
  if (now - lastProgressUpdate > 60 * 1000 && typeof updateMissionProgress === 'function') {
    lastProgressUpdate = now;
    updateMissionProgress();
  }
}

function onGeoError(err) {
  if (err.code === 1) {
    toast('位置情報の利用が許可されていません。iPhoneなら「設定」→「プライバシーとセキュリティ」→「位置情報サービス」→「Safari」で許可してください。', [], 15000);
    stopTracking();
  } else {
    // 電波の弱い場所などで一時的に取れないことがある。取れしだい再開する
    setStatus('現在地を取得できません。電波や空の見える場所で、少し待ってください。', true);
  }
}

function startTracking() {
  if (!navigator.geolocation) {
    toast('この端末では位置情報が使えません');
    return;
  }
  watchId = navigator.geolocation.watchPosition(onPosition, onGeoError, {
    enableHighAccuracy: true,
    maximumAge: 2000,
    timeout: 30000,
  });
  tracking = true;
  try { localStorage.setItem('touring-planner-geo-used', '1'); } catch (e) { /* 何もしない */ }
  document.getElementById('btn-track').classList.add('on');
  setFollow(true);
  updateSpeedBadge();
}

function stopTracking() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  tracking = false;
  if (recording) toggleRecording();
  if (typeof stopNav === 'function') stopNav();
  moving = false;
  document.body.classList.remove('moving');
  setMapInteraction(true);
  document.getElementById('btn-track').classList.remove('on');
  document.getElementById('btn-recenter').hidden = true;
  updateSpeedBadge();
}

// ----- 走行記録 -----

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) {
    console.warn('画面のスリープを止められませんでした', e);
  }
}

function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}

function recordPoint(now) {
  if (!recording) return;
  const interval = (num(state.settings.trackInterval) || 15) * 1000;
  if (now - lastSavedAt < interval) return;
  lastSavedAt = now;
  const point = { t: now, lat: lastFix.lat, lng: lastFix.lng, speed: Math.round(speedKmh), source: 'live' };
  trackPoints.push(point);
  dbAddMany('track', [point]).catch((e) => console.warn(e));
  if (trackLayer) {
    if (!liveLine) liveLine = MV.line(trackLayer, [], { color: '#111827', weight: 3, opacity: 0.6 });
    liveLine.addPoint([point.lat, point.lng]);
  }
  updateTrackCount();
}

function toggleRecording() {
  recording = !recording;
  document.getElementById('btn-record').classList.toggle('on', recording);
  if (recording) {
    if (!tracking) startTracking();
    lastSavedAt = 0;
    requestWakeLock();
    toast('走行記録を始めました。iPhoneでは画面をつけたまま、このページを開いておいてください。');
  } else {
    // ナビの案内中は、画面のスリープを止めたままにする
    if (!(typeof isNavigating === 'function' && isNavigating())) releaseWakeLock();
    liveLine = null;
    toast('走行記録を止めました');
  }
  updateSpeedBadge();
}

// 記録の途切れで線を分けて描く
function drawTrack() {
  if (!trackLayer) return;
  trackLayer.clear();
  liveLine = null;
  let segment = [];
  const flush = () => {
    if (segment.length >= 2) MV.line(trackLayer, segment, { color: '#111827', weight: 3, opacity: 0.6 });
    segment = [];
  };
  trackPoints.forEach((p, i) => {
    const prev = trackPoints[i - 1];
    if (prev && (p.t - prev.t > 10 * 60 * 1000 || haversineKm([prev.lat, prev.lng], [p.lat, p.lng]) > 5)) flush();
    segment.push([p.lat, p.lng]);
  });
  flush();
}

function updateTrackCount() {
  const el = document.getElementById('track-count');
  if (el) el.textContent = `記録した点：${trackPoints.length.toLocaleString('ja-JP')}個（約${Math.round(trackTotalKm()).toLocaleString('ja-JP')}km）`;
}

// GPXファイル（GPSロガーアプリの記録）を取り込む
async function importGpx(file) {
  try {
    const doc = new DOMParser().parseFromString(await file.text(), 'application/xml');
    const pts = [...doc.getElementsByTagNameNS('*', 'trkpt')];
    if (!pts.length) throw new Error('GPXファイルに走行記録（trkpt）が見つかりませんでした');
    const base = Date.now();
    const points = pts.map((el, i) => {
      const time = el.getElementsByTagNameNS('*', 'time')[0];
      return {
        t: time ? Date.parse(time.textContent) : base + i * 1000,
        lat: Number(el.getAttribute('lat')),
        lng: Number(el.getAttribute('lon')),
        speed: null,
        source: 'gpx',
      };
    }).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && Number.isFinite(p.t));
    // 同じ時間の記録が二重になると距離が増えてしまうので、GPXがある時間はGPXだけを残す
    points.sort((a, b) => a.t - b.t);
    let k = 0;
    const kept = trackPoints.filter((p) => {
      while (k < points.length - 1 && points[k + 1].t <= p.t) k++;
      const near = Math.min(Math.abs(points[k].t - p.t), Math.abs((points[k + 1] || points[k]).t - p.t));
      return near > 2 * 60 * 1000;
    });
    const merged = [...kept, ...points].sort((a, b) => a.t - b.t);
    await dbReplaceAll('track', merged);
    trackPoints = merged;
    drawTrack();
    updateTrackCount();
    toast(`GPXから${points.length.toLocaleString('ja-JP')}個の点を取り込みました`);
    if (typeof checkMissionsWithTrack === 'function') checkMissionsWithTrack();
  } catch (e) {
    toast(e.message);
  }
}

async function clearTrack() {
  if (!confirm('走行記録を全部消しますか？元に戻せません。')) return;
  await dbClear('track');
  trackPoints = [];
  drawTrack();
  updateTrackCount();
  if (typeof updateMissionProgress === 'function') updateMissionProgress();
}

async function initTracking() {
  document.getElementById('btn-track').addEventListener('click', () => (tracking ? stopTracking() : startTracking()));
  document.getElementById('btn-record').addEventListener('click', toggleRecording);
  document.getElementById('btn-recenter').addEventListener('click', () => setFollow(true));
  if (MV.ready) MV.onUserDrag(() => { if (tracking) setFollow(false); });

  const interval = document.getElementById('track-interval');
  interval.value = String(state.settings.trackInterval || 15);
  interval.addEventListener('change', () => {
    state.settings.trackInterval = Number(interval.value);
    save();
  });
  document.getElementById('gpx-file').addEventListener('change', (e) => {
    if (e.target.files[0]) importGpx(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('track-clear').addEventListener('click', clearTrack);

  // アプリに戻ってきたとき：画面のスリープ防止をかけ直す
  document.addEventListener('visibilitychange', () => {
    if (!recording) return;
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    requestWakeLock();
    // Googleマップなど、ほかのアプリを開いていた間は記録できない
    const min = hiddenAt ? Math.round((Date.now() - hiddenAt) / 60000) : 0;
    hiddenAt = null;
    if (min >= 1) toast(`ほかのアプリを開いていた約${min}分は記録できていません。GPSロガーのGPXを取り込むと補えます。`, [], 12000);
  });

  try {
    trackPoints = (await dbGetAll('track')).sort((a, b) => a.t - b.t);
  } catch (e) {
    console.warn('走行記録を読み込めませんでした', e);
  }
  drawTrack();
  updateTrackCount();
  if (typeof updateMissionProgress === 'function') updateMissionProgress();
}
