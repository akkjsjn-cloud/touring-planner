'use strict';

// ===== ナビ（音声案内） =====
// ・今いる場所から、その日の経由地を通ってゴールまで案内する
// ・曲がる場所の手前で声で知らせる。走行中に画面を見なくても済むように、声を中心にする
// ・ルートから外れたら、自動で計算し直す
//
// ルートは OpenRouteService（OpenStreetMapのデータ）だけを使う。
// Google Maps Platform の規約では、Googleのデータの読み上げや、Googleマップの代わりになる
// ナビを作ることが禁止されているため。Googleマップの設定のときは、Googleマップのアプリを開く。

const OFF_ROUTE_M = 60;         // ルートからこれ以上離れたら「外れたかも」
const OFF_ROUTE_COUNT = 3;      // 続けてこの回数外れていたら、計算し直す
const REROUTE_WAIT_MS = 20000;  // 計算し直す間隔（APIの回数を使いすぎないように）
const ARRIVE_M = 40;            // ゴールに着いたと判断する距離
const GPS_LOST_MS = 15000;      // これだけ位置が来なければ「GPSを受信できません」

// OpenRouteService の「曲がり方」の番号 → 矢印と言葉
const MANEUVERS = {
  0: ['⬅️', '左方向です'],
  1: ['➡️', '右方向です'],
  2: ['↩️', '大きく左方向です'],
  3: ['↪️', '大きく右方向です'],
  4: ['↖️', '斜め左方向です'],
  5: ['↗️', '斜め右方向です'],
  7: ['🔄', '環状交差点に入ります'],
  8: ['🔄', '環状交差点を出ます'],
  9: ['↩️', 'Uターンです'],
  10: ['🏁', '到着です'],
  12: ['↖️', '左側の道を進みます'],
  13: ['↗️', '右側の道を進みます'],
};

let navLayer = null;
let nav = null;          // 案内中の情報。案内していないときは null
let navSession = 0;      // 計算の途中で案内をやめたとき、古い結果を捨てるための番号
let navVoice = true;

function isNavigating() {
  return nav !== null;
}

// ----- 声 -----

function speak(text) {
  if (!navVoice || !('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ja-JP';
  window.speechSynthesis.cancel(); // 古い案内が残っていたら止めて、新しいほうを話す
  window.speechSynthesis.speak(u);
}

// ----- ルートの準備 -----

// OpenRouteService の結果を、案内に使いやすい形にする
function buildNavRoute(raw) {
  const line = decodePolyline(raw.geometry);
  // cum[i] = 出発地点から i 番目の点までの距離（m）
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum[i] = cum[i - 1] + haversineKm(line[i - 1], line[i]) * 1000;

  const steps = [];
  raw.segments.forEach((segment, k) => {
    segment.steps.forEach((s) => {
      steps.push({
        type: s.type,
        name: s.name && s.name !== '-' ? s.name : '',
        at: cum[s.way_points[0]],   // 曲がる場所までの距離（m）
        end: cum[s.way_points[1]],
        duration: s.duration,
        goal: k === raw.segments.length - 1, // 最後の区間か（経由地とゴールの区別）
        announced: Infinity,        // 最後に案内した「○m手前」
      });
    });
  });
  return { line, cum, steps, total: cum[cum.length - 1], vias: raw.way_points.slice(1).map((i) => cum[i]) };
}

// 今いる場所が、ルートのどこにあたるか。{ along: 出発からの距離m, off: ルートからの距離m }
// 同じ道を往復するルートで先の区間に飛ばないように、前回の位置の近くから探す
function locateOnRoute(route, pos, prevAlong) {
  const search = (from, to) => {
    let best = { along: prevAlong, off: Infinity };
    const kx = 111320 * Math.cos((pos[0] * Math.PI) / 180);
    const ky = 110540;
    for (let i = 1; i < route.line.length; i++) {
      if (route.cum[i] < from || route.cum[i - 1] > to) continue;
      // 今いる場所を原点にして、線分にいちばん近い点を求める
      const ax = (route.line[i - 1][1] - pos[1]) * kx;
      const ay = (route.line[i - 1][0] - pos[0]) * ky;
      const bx = (route.line[i][1] - pos[1]) * kx;
      const by = (route.line[i][0] - pos[0]) * ky;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const off = Math.hypot(ax + t * dx, ay + t * dy);
      if (off < best.off) best = { along: route.cum[i - 1] + t * (route.cum[i] - route.cum[i - 1]), off };
    }
    return best;
  };
  const near = search(prevAlong - 100, prevAlong + 1500);
  if (near.off <= OFF_ROUTE_M) return near;
  // 近くになければ、少し先まで広げる（トンネルなどで位置が飛んだとき）
  const wide = search(prevAlong - 100, prevAlong + 20000);
  return wide.off <= OFF_ROUTE_M ? wide : near;
}

async function fetchNavRoute(from, targets, avoidHighways) {
  const coords = [from, ...targets.map((p) => p.pos)];
  const r = await fetchOrsRoute(coords, avoidHighways, !state.settings.allowFerries);
  if (!r.raw.segments || !r.raw.way_points) throw new Error('案内のデータを受け取れませんでした');
  return buildNavRoute(r.raw);
}

function drawNavRoute() {
  navLayer.clear();
  MV.line(navLayer, nav.route.line, { color: '#0ea5e9', weight: 8, opacity: 0.85 });
}

// ----- 開始・終了 -----

function getPositionOnce() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('この端末では位置情報が使えません'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve([p.coords.latitude, p.coords.longitude]),
      () => reject(new Error('現在地を取得できませんでした。位置情報の許可と、空の見える場所かを確認してください。')),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 5000 },
    );
  });
}

async function startNav(dayIndex) {
  const day = state.days[dayIndex];
  if (!day) return;
  if (MV.usingGoogle()) {
    const points = day.points || parsePoints(day.route).map((name) => ({ name }));
    if (points.length < 2) {
      toast('この日は案内するルートがありません');
      return;
    }
    toast('アプリ内のナビは、OpenStreetMapの地図のときだけ使えます（設定で切り替え）。', [
      { label: 'Googleマップで案内', onClick: () => window.open(googleMapsUrl(points), '_blank', 'noopener') },
    ], 15000);
    return;
  }
  if (getOrsKey() && (!day.points || day.points.length < 2)) {
    toast('先に地図の「地名から距離を計算」を押してください');
    return;
  }
  await startNavTo(day.points ? navTargets(day.points) : [], num(day.toll) === 0);
}

// 案内する順番のリスト。地図をなぞって決めた点（shape）は、通るだけで「到着」とは言わない
function navTargets(points) {
  const farStart = lastFix && haversineKm([lastFix.lat, lastFix.lng], points[0].pos) > 5;
  return points.flatMap((p, k) => [
    ...(k > 0 ? [p] : []),
    // 出発地から離れた所で始めたときは、最初の区間のなぞった点には戻らない
    ...(k < points.length - 1 && !(k === 0 && farStart) ? p.via || [] : []).map((pos) => ({ name: '', pos, shape: true })),
  ]);
}

// 現在地から targets を順番に回る案内を始める
async function startNavTo(targets, avoidHighways) {
  if (!MV.ready || !navLayer) return;
  if (!getOrsKey()) {
    toast('ナビには、設定の「OpenRouteService APIキー」が必要です');
    return;
  }

  stopNav();
  const session = ++navSession;
  // iPhoneでは、ボタンを押した直後に一度話しておかないと、あとから声が出ない
  speak('ルートを計算します');
  location.hash = '#map';
  if (!document.getElementById('review-panel').hidden) closeReview();
  closeSearch();
  closeSights();
  closeDraw();
  setStatus('現在地とルートを調べています…');
  try {
    const from = await getPositionOnce();
    const route = await fetchNavRoute(from, targets, avoidHighways);
    if (session !== navSession) return; // 待っている間にやめた
    nav = {
      targets, avoidHighways, route,
      along: 0, offCount: 0, rerouting: false, lastReroute: Date.now(), lastFixAt: Date.now(),
      timer: setInterval(checkNavGps, 5000),
    };
    document.body.classList.add('navigating');
    document.getElementById('nav-panel').hidden = false;
    drawNavRoute();
    routeLayer.clear(); // 日程の線は案内の線と重なって見にくいので、いったん消す
    if (!tracking) startTracking();
    // 案内と一緒に走行記録も始める（もう記録中なら、そのまま続ける）
    if (!recording) {
      toggleRecording();
      nav.autoRecording = true;
    }
    setFollow(true);
    requestWakeLock();
    setStatus('');
    speak(`案内を始めます。${targets[targets.length - 1].name}まで、${spokenDistance(route.total)}です。実際の交通規則に従って走ってください。`);
    updateNavPanel();
  } catch (e) {
    if (session !== navSession) return;
    setStatus(e.message, true);
    toast(e.message);
  }
}

function stopNav() {
  navSession++;
  if (!nav) return;
  clearInterval(nav.timer);
  const { autoRecording } = nav;
  nav = null;
  if (autoRecording && recording) toggleRecording(); // ナビと一緒に始めた記録は、一緒に終える
  navLayer.clear();
  document.body.classList.remove('navigating');
  document.getElementById('nav-panel').hidden = true;
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  if (!recording) releaseWakeLock();
  drawRoutes(false);
}

// ----- 案内 -----

function spokenDistance(m) {
  if (m >= 10000) return `約${Math.round(m / 1000)}キロ`;
  if (m >= 1000) return `約${(m / 1000).toFixed(1).replace(/\.0$/, '')}キロ`;
  return `約${Math.max(10, Math.round(m / 10) * 10)}メートル`;
}

function shownDistance(m) {
  if (m >= 10000) return `${Math.round(m / 1000)}km`;
  if (m >= 1000) return `${(m / 1000).toFixed(1)}km`;
  return `${Math.max(0, Math.round(m / 10) * 10)}m`;
}

// 次に案内する場所（直進と出発は案内しない）
function nextStep() {
  return nav.route.steps.find((s) => {
    if (!MANEUVERS[s.type] || s.at <= nav.along + 5) return false;
    if (s.type !== 10 || s.goal) return true;
    const via = currentVia(s.at);
    return !(via && via.shape); // なぞった点では案内しない
  });
}

function stepText(step) {
  if (step.type === 10) {
    const target = step.goal ? nav.targets[nav.targets.length - 1] : currentVia(step.at);
    return `${target ? target.name : (step.goal ? 'ゴール' : '経由地')}に到着です`;
  }
  const text = MANEUVERS[step.type][1];
  return step.name ? `${text}。${step.name}に入ります` : text;
}

// その距離にある経由地
function currentVia(at) {
  const k = nav.route.vias.findIndex((v) => Math.abs(v - at) < 1);
  return nav.targets[k];
}

// 何m手前で知らせるか。速いときは早めに知らせる
function announceStages() {
  return speedKmh >= 60 ? [1000, 500, 200] : [500, 200, 70];
}

function announce(step) {
  const left = step.at - nav.along;
  const stage = announceStages().filter((d) => left <= d).pop();
  if (!stage || stage >= step.announced) return;
  step.announced = stage;
  const last = stage === announceStages()[2];
  speak(`${last ? 'まもなく' : `${spokenDistance(left)}先`}、${stepText(step)}`);
}

// 残り時間（秒）：残っている区間の時間を足す
function remainingSeconds() {
  return nav.route.steps.reduce((sum, s) => {
    if (s.end <= nav.along) return sum;
    const len = s.end - s.at;
    const rest = len > 0 ? Math.min(1, (s.end - nav.along) / len) : 0;
    return sum + s.duration * rest;
  }, 0);
}

function updateNavPanel() {
  if (!nav) return;
  const step = nextStep();
  const left = Math.max(0, nav.route.total - nav.along);
  const sec = remainingSeconds();
  document.getElementById('nav-arrow').textContent = step ? MANEUVERS[step.type][0] : '⬆️';
  document.getElementById('nav-distance').textContent = step ? shownDistance(step.at - nav.along) : '';
  document.getElementById('nav-text').textContent = step ? stepText(step) : '道なりに進みます';
  document.getElementById('nav-rest').textContent = `残り ${shownDistance(left)}・${formatDuration(sec * 1000)}・到着 ${formatTime(Date.now() + sec * 1000)}ごろ`;
}

// 位置が届くたびに tracking.js から呼ばれる
function navOnPosition(lat, lng, accuracy) {
  if (!nav || nav.rerouting) return;
  nav.lastFixAt = Date.now();
  if (accuracy > 100) return; // 精度が悪すぎる位置では判断しない

  const hit = locateOnRoute(nav.route, [lat, lng], nav.along);
  if (hit.off > OFF_ROUTE_M + accuracy / 2) {
    nav.offCount++;
    if (nav.offCount >= OFF_ROUTE_COUNT) reroute([lat, lng], true);
    return;
  }
  nav.offCount = 0;
  nav.along = hit.along;

  if (nav.route.total - nav.along <= ARRIVE_M) {
    const name = nav.targets[nav.targets.length - 1].name;
    stopNav();
    speak(`${name}に到着しました。案内を終わります。お疲れさまでした。`);
    toast(`🏁 ${name}に到着しました`, [], 10000);
    return;
  }
  const step = nextStep();
  if (step) announce(step);
  updateNavPanel();
}

// まだ通っていない経由地
function remainingTargets() {
  const rest = nav.targets.filter((_, k) => nav.route.vias[k] > nav.along + ARRIVE_M);
  return rest.length ? rest : nav.targets.slice(-1);
}

// 今いる場所から計算し直す
async function reroute(from, spoken) {
  if (!nav || nav.rerouting) return;
  if (spoken && Date.now() - nav.lastReroute < REROUTE_WAIT_MS) return;
  const session = navSession;
  nav.rerouting = true;
  nav.lastReroute = Date.now();
  if (spoken) speak('ルートを外れました。計算し直します。');
  document.getElementById('nav-text').textContent = 'ルートを計算し直しています…';
  try {
    let targets = remainingTargets();
    // 外れたときは、すぐ先のなぞった点には無理に戻らない
    if (spoken && targets.length > 1 && targets[0].shape) targets = targets.slice(1);
    const route = await fetchNavRoute(from, targets, nav.avoidHighways);
    if (session !== navSession || !nav) return;
    Object.assign(nav, { targets, route, along: 0, offCount: 0 });
    drawNavRoute();
    updateNavPanel();
  } catch (e) {
    if (session !== navSession || !nav) return;
    document.getElementById('nav-text').textContent = '計算し直せませんでした。電波のある場所でもう一度試します。';
    console.warn(e);
  } finally {
    if (nav && session === navSession) nav.rerouting = false;
  }
}

// 次の経由地に寄らずに進む
function skipVia() {
  if (!nav || nav.rerouting) return;
  const rest = remainingTargets();
  if (rest.length < 2) {
    toast('残っているのはゴールだけです');
    return;
  }
  if (!lastFix) return;
  const skipped = rest.find((t) => !t.shape);
  if (skipped === rest[rest.length - 1]) {
    toast('残っているのはゴールだけです');
    return;
  }
  // 飛ばす経由地と、その手前のなぞった点を外す
  const from = nav.targets.indexOf(rest[0]);
  const count = nav.targets.indexOf(skipped) - from + 1;
  nav.targets.splice(from, count);
  nav.route.vias.splice(from, count);
  toast(`「${skipped.name}」を飛ばします`);
  reroute([lastFix.lat, lastFix.lng], false);
}

function checkNavGps() {
  if (nav && Date.now() - nav.lastFixAt > GPS_LOST_MS) {
    document.getElementById('nav-text').textContent = 'GPSを受信できません（トンネルなど）';
  }
}

function initNav() {
  if (MV.ready) navLayer = MV.layer();
  document.getElementById('btn-nav').addEventListener('click', () => {
    if (nav) stopNav();
    else startNav(currentDayIndex());
  });
  document.getElementById('nav-stop').addEventListener('click', stopNav);
  document.getElementById('nav-skip').addEventListener('click', skipVia);
  document.getElementById('nav-voice').addEventListener('click', (e) => {
    navVoice = !navVoice;
    e.target.textContent = navVoice ? '🔊 声あり' : '🔇 声なし';
    if (navVoice) speak('声で案内します');
    else if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  });
  document.getElementById('days').addEventListener('click', (e) => {
    if (e.target.dataset.nav !== undefined) startNav(Number(e.target.dataset.nav));
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && nav) requestWakeLock();
  });
}
