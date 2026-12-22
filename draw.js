'use strict';

// ===== 地図をなぞって、ルートを変える =====
// ・なぞった線から、形を決める点を数個だけ選び、「そこを通る道」として計算し直す
//   （線の点を全部通すと、少しずれた裏道に入ってしまうため）
// ・点は、経由地の via（その経由地と次の経由地の間に通る場所）に入れる。日程のルート欄には出さない
// ・なぞり始めと終わりがルートの近くなら、その間だけが変わる。経由地はそのまま残る

const DRAW_NEAR_PX = 45;     // 始まりと終わりが、ルートの近くだと判断する距離（画面の点）
const DRAW_TOLERANCE_PX = 14; // これより小さい曲がりは無視する
const DRAW_MAX_VIAS = 8;     // 1回になぞった線から選ぶ点の数の上限
const DAY_MAX_COORDS = 25;   // 1日に通れる地点の数の上限（ルート計算サービスの制限に合わせる）

let drawDay = null;      // 変更中の日（state.days の1つ）
let drawPenOn = true;    // なぞるモードか、地図を動かすモードか
let drawStroke = null;   // なぞっている途中の点 [x, y]
let drawBusy = false;
let drawHistory = [];    // 元に戻すための、変える前の内容
let drawLayer = null;

// ----- 計算 -----

function strokeLength(points) {
  let sum = 0;
  for (let i = 1; i < points.length; i++) sum += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return sum;
}

// 点 p から線分 ab までの距離（画面の上）
function pixelDistance(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

// 線の形がわかる最小限の点を選ぶ（ダグラス・ポイカーの方法）。選んだ点の番号を返す
// いちばん外れている点を残し、その前と後ろで同じことを繰り返す
function simplifyStroke(points, tolerance) {
  const keep = new Set([0, points.length - 1]);
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = 0;
    let index = -1;
    for (let i = a + 1; i < b; i++) {
      const d = pixelDistance(points[i], points[a], points[b]);
      if (d > worst) {
        worst = d;
        index = i;
      }
    }
    if (worst > tolerance) {
      keep.add(index);
      stack.push([a, index], [index, b]);
    }
  }
  return [...keep].sort((x, y) => x - y);
}

// なぞった線から、通る点を選ぶ。まっすぐな線でも、真ん中は必ず通る
function pickVias(stroke) {
  let tolerance = DRAW_TOLERANCE_PX;
  let picked = simplifyStroke(stroke, tolerance);
  while (picked.length > DRAW_MAX_VIAS + 2) {
    tolerance *= 1.4;
    picked = simplifyStroke(stroke, tolerance);
  }
  if (picked.length === 2) picked.splice(1, 0, Math.floor(stroke.length / 2));
  return picked;
}

// ルートの線の上で、pos にいちばん近い場所。{ along: 出発からの距離km, km: 線からの距離 }
function projectOnLine(line, pos, from = 0) {
  const kx = 111.32 * Math.cos((pos[0] * Math.PI) / 180);
  const ky = 110.57;
  let along = 0;
  let best = { along: 0, km: Infinity };
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const len = haversineKm(a, b);
    if (along + len >= from) {
      const ax = (a[1] - pos[1]) * kx;
      const ay = (a[0] - pos[0]) * ky;
      const dx = (b[1] - a[1]) * kx;
      const dy = (b[0] - a[0]) * ky;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const km = Math.hypot(ax + t * dx, ay + t * dy);
      if (km < best.km) best = { along: along + t * len, km };
    }
    along += len;
  }
  return best;
}

// なぞった線を、1日分の経由地のリストに入れる。新しいリストを返す
// stroke：なぞった点の位置、picked：その中で通る点の番号、nearKm：ルートの近くだと判断する距離
function applyStroke(points, line, stroke, picked, nearKm) {
  let start = projectOnLine(line, stroke[0]);
  let end = projectOnLine(line, stroke[stroke.length - 1]);
  let path = stroke;
  let chosen = picked;
  // ルートと逆向きになぞったときは、向きをそろえる
  if (start.along > end.along) {
    [start, end] = [end, start];
    path = [...stroke].reverse();
    chosen = picked.map((i) => stroke.length - 1 - i).reverse();
  }
  const last = path.length - 1;
  const vias = chosen
    // 始まりと終わりがルートの上なら、そこは「つなぎ目」なので通る点にしない
    .filter((i) => !(i === 0 && start.km <= nearKm) && !(i === last && end.km <= nearKm))
    .map((i) => ({ at: i, pos: path[i] }));

  // 経由地がルートのどこにあるか（順番が入れ替わらないように、前の経由地より先から探す）
  let from = 0;
  const alongs = points.map((p, k) => {
    if (k === 0) return 0;
    if (k === points.length - 1) return Infinity;
    from = projectOnLine(line, p.pos, from).along;
    return from;
  });

  // 変える区間にあった古い点は消し、新しい点を入れる場所（どの経由地のあとか）を決める
  const next = points.map((p) => ({ ...p, via: [...(p.via || [])] }));
  next.forEach((p) => {
    p.via = p.via.filter((v) => {
      const { along } = projectOnLine(line, v);
      return along < start.along || along > end.along;
    });
  });
  // なぞった区間の中にある経由地は、線のいちばん近い所で通ることにする
  let first = 0;
  while (first + 1 < points.length - 1 && alongs[first + 1] <= start.along) first++;
  const inside = [];
  for (let k = first + 1; k < points.length - 1 && alongs[k] < end.along; k++) {
    let best = { i: 0, km: Infinity };
    path.forEach((pos, i) => {
      const km = haversineKm(pos, points[k].pos);
      if (i >= (inside.length ? inside[inside.length - 1].i : 0) && km < best.km) best = { i, km };
    });
    inside.push({ k, i: best.i });
  }
  const added = next.map(() => []);
  vias.forEach((v) => {
    const passed = inside.filter((s) => s.i <= v.at);
    added[passed.length ? passed[passed.length - 1].k : first].push(v.pos);
  });
  next.forEach((p, k) => {
    // 残っている古い点のうち、なぞった区間より前のものが先
    const before = p.via.filter((v) => projectOnLine(line, v).along <= start.along);
    const after = p.via.filter((v) => !before.includes(v));
    p.via = [...before, ...added[k], ...after];
    if (!p.via.length) delete p.via;
  });
  return { points: next, count: vias.length };
}

// ----- 画面 -----

function drawMessage(text, isError = false) {
  const el = document.getElementById('draw-note');
  el.textContent = text;
  el.classList.toggle('minus', isError);
}

const DRAW_HELP = '変えたい道を、ルートの上から始めて指でなぞってください。なぞった道の近くを通るように計算し直します。';

function drawTargetDays() {
  return state.days.map((day, i) => ({ day, i })).filter(({ day }) => dayLine(day) && day.points && day.points.length >= 2);
}

function openDraw() {
  const days = drawTargetDays();
  if (!days.length) {
    toast('先に「地名から距離を計算」を押して、ルートを出してください');
    return;
  }
  if (isNavigating()) {
    toast('案内中は変えられません');
    return;
  }
  MV.prepareDraw();
  if (!document.getElementById('review-panel').hidden) closeReview();
  closeSearch();
  closeSights();
  document.getElementById('poi-menu').hidden = true;
  if (tracking) setFollow(false); // なぞっている間に地図が動かないように
  // 今見ている場所にいちばん近い日を選んでおく
  const center = MV.getCenter();
  const near = days.map((d) => ({ ...d, km: distanceToLineKm(center, thinDayLine(d.day)) })).reduce((x, y) => (y.km < x.km ? y : x));
  const select = document.getElementById('draw-day');
  select.innerHTML = days.map(({ i }) => `<option value="${i}">${i + 1}日目</option>`).join('');
  select.value = String(near.i);
  drawHistory = [];
  document.getElementById('draw-panel').hidden = false;
  document.body.classList.add('drawing');
  chooseDrawDay(near.i, near.km > 30);
  setDrawPen(true);
}

function closeDraw() {
  if (document.getElementById('draw-panel').hidden) return;
  document.getElementById('draw-panel').hidden = true;
  document.getElementById('draw-canvas').hidden = true;
  document.body.classList.remove('drawing');
  drawDay = null;
  drawStroke = null;
  if (drawLayer) drawLayer.clear();
}

function chooseDrawDay(i, fit = true) {
  drawDay = state.days[i];
  if (fit && dayLayers[i]) MV.fitLayers([dayLayers[i]], 40);
  drawMessage(DRAW_HELP);
  renderDraw();
}

function setDrawPen(on) {
  drawPenOn = on;
  document.getElementById('draw-canvas').hidden = !on;
  document.getElementById('draw-pen').classList.toggle('on', on);
  document.getElementById('draw-move').classList.toggle('on', !on);
}

// 変更中の日を太く見せて、通る点を出す
function renderDraw() {
  if (!drawDay || !drawLayer) return;
  drawLayer.clear();
  const line = dayLine(drawDay);
  if (line) MV.line(drawLayer, line, { color: '#f97316', weight: 8, opacity: 0.55 });
  let count = 0;
  (drawDay.points || []).forEach((p, k) => (p.via || []).forEach((pos, n) => {
    count++;
    MV.marker(drawLayer, pos, {
      html: '<div class="via-dot"></div>',
      size: [18, 18],
      zIndex: 600,
      popup: '<button type="button" class="small" data-remove-via>この点を消す</button>',
      onPopupOpen: (el) => el.querySelector('[data-remove-via]').addEventListener('click', () => removeVia(k, n)),
    });
  }));
  document.getElementById('draw-undo').disabled = !drawHistory.length;
  document.getElementById('draw-clear').disabled = !count;
}

// 経由地のリストを入れ替えて、計算し直す
async function recalcDraw(points, message) {
  const day = drawDay;
  if (!day || drawBusy) return;
  if (flatCoords(points).length > DAY_MAX_COORDS) {
    drawMessage('この日に通る点が多すぎます。「なぞった点を消す」を押すか、短くなぞってください。', true);
    return;
  }
  const before = Object.fromEntries(ROUTE_FIELDS.map((f) => [f, day[f] ?? null]));
  drawBusy = true;
  drawMessage('計算しています…');
  try {
    const error = await calcDayRoute(day, points, canCalcRoute());
    if (!state.days.includes(day)) return;
    drawHistory.push({ day, before });
    refreshSights(day);
    afterSightChange();
    const diff = day.km - num(before.km);
    drawMessage(`${message}（${diff >= 0 ? '+' : ''}${diff}km、合計${day.km}km）${error ? `。道のりを出せず概算です：${error}` : ''}`, Boolean(error));
  } catch (e) {
    Object.assign(day, before);
    drawMessage(e.message, true);
  } finally {
    drawBusy = false;
    renderDraw();
  }
}

function removeVia(k, n) {
  recalcDraw(drawDay.points.map((p, i) => {
    if (i !== k) return p;
    const copy = { ...p, via: p.via.filter((_, m) => m !== n) };
    if (!copy.via.length) delete copy.via;
    return copy;
  }), '点を消しました');
}

function clearVias() {
  recalcDraw(drawDay.points.map(({ via, ...p }) => p), 'なぞった点を全部消しました');
}

function undoDraw() {
  const last = drawHistory.pop();
  if (!last || drawBusy) return;
  undoDays([last]);
  const i = state.days.indexOf(last.day);
  if (i >= 0) {
    drawDay = last.day;
    document.getElementById('draw-day').value = String(i);
  }
  drawMessage('1つ前に戻しました');
  renderDraw();
}

function finishStroke(stroke) {
  if (strokeLength(stroke) < 40) {
    drawMessage('短すぎました。変えたい道に沿って、長めになぞってください。');
    return;
  }
  const line = dayLine(drawDay);
  if (!line) return;
  const positions = stroke.map(([x, y]) => MV.pixelToPos(x, y));
  if (positions.some((p) => !p)) {
    drawMessage('地図の位置を読み取れませんでした。もう一度なぞってください。', true);
    return;
  }
  // 画面の点を、今の拡大での距離に直す
  const [x, y] = stroke[0];
  const nearKm = haversineKm(MV.pixelToPos(x, y), MV.pixelToPos(x + DRAW_NEAR_PX, y));
  const { points, count } = applyStroke(drawDay.points, line, positions, pickVias(stroke), nearKm);
  if (!count) return;
  recalcDraw(points, 'なぞった道に変えました');
}

// ----- 指の動き -----

function initDraw() {
  if (MV.ready) drawLayer = MV.layer();
  const canvas = document.getElementById('draw-canvas');
  const line = document.getElementById('draw-line');
  const show = () => line.setAttribute('points', (drawStroke || []).map((p) => p.join(',')).join(' '));
  const point = (e) => {
    const box = canvas.getBoundingClientRect();
    return [Math.round(e.clientX - box.left), Math.round(e.clientY - box.top)];
  };
  let pointerId = null;
  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (drawBusy) return;
    if (pointerId !== null) { // 2本目の指が触れたら、なぞるのをやめる
      drawStroke = null;
      pointerId = null;
      show();
      return;
    }
    pointerId = e.pointerId;
    canvas.setPointerCapture(e.pointerId);
    drawStroke = [point(e)];
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawStroke || e.pointerId !== pointerId) return;
    const p = point(e);
    const last = drawStroke[drawStroke.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 4) return;
    drawStroke.push(p);
    show();
  });
  const end = (e, ok) => {
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    const stroke = drawStroke;
    drawStroke = null;
    show();
    if (ok && stroke) finishStroke(stroke);
  };
  canvas.addEventListener('pointerup', (e) => end(e, true));
  canvas.addEventListener('pointercancel', (e) => end(e, false));

  document.getElementById('btn-draw').addEventListener('click', () => (drawDay ? closeDraw() : openDraw()));
  document.getElementById('draw-day').addEventListener('change', (e) => chooseDrawDay(Number(e.target.value)));
  document.getElementById('draw-pen').addEventListener('click', () => setDrawPen(true));
  document.getElementById('draw-move').addEventListener('click', () => setDrawPen(false));
  document.getElementById('draw-undo').addEventListener('click', undoDraw);
  document.getElementById('draw-clear').addEventListener('click', clearVias);
  document.getElementById('draw-close').addEventListener('click', closeDraw);
  window.addEventListener('hashchange', closeDraw);
}
