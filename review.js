'use strict';

// ===== 振り返り =====
// 走行記録（tracking.js の trackPoints）を日付ごとに見返す
//   ・その日のルートを地図に表示して、再生（アニメーション）できる
//   ・距離、走っていた時間、止まっていた時間、平均速度
//   ・長く止まった場所（どこで時間を使ったか）
//   ・その日の予定との比較、出費、写真、達成したミッション
//   ・その日の記録をGPXファイルで書き出す
// 最高速度は、スピードを出すことを促すので表示しない

const STOP_RADIUS_KM = 0.15;          // この範囲にいれば「止まっている」
const STOP_MIN_MS = 10 * 60 * 1000;   // 10分以上で「長く止まった場所」
const MOVING_MIN_KMH = 5;             // これより遅い区間は走行時間に数えない
const REPLAY_MS = 20000;              // 1日分を20秒で再生する

let reviewLayer = null;
let reviewPoints = [];
let replayMarker = null;
let replayTimer = null;
let replayStartAt = 0;
let replayFrom = 0;
const reviewPhotoUrls = [];

// ----- 計算 -----

function pointsOfDate(date) {
  return trackPoints.filter((p) => localDate(p.t) === date);
}

// 記録のある日付（新しい順）
function recordedDates() {
  return [...new Set(trackPoints.map((p) => localDate(p.t)))].sort().reverse();
}

function formatTime(t) {
  const d = new Date(t);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatDuration(ms) {
  const min = Math.round(ms / 60000);
  return min >= 60 ? `${Math.floor(min / 60)}時間${min % 60}分` : `${min}分`;
}

// 走っていた時間（ゆっくりすぎる区間と、記録の途切れは数えない）
function movingTimeMs(points) {
  let ms = 0;
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].t - points[i - 1].t;
    if (dt <= 0 || dt > 10 * 60 * 1000) continue;
    const km = haversineKm([points[i - 1].lat, points[i - 1].lng], [points[i].lat, points[i].lng]);
    if (km / (dt / 3600000) >= MOVING_MIN_KMH) ms += dt;
  }
  return ms;
}

// 長く止まった場所。アプリを閉じていた間（記録の途切れ）に、ほぼ動いていなければそれも止まっていたとみなす
function findStops(points) {
  const stops = [];
  let anchor = 0;
  for (let i = 1; i <= points.length; i++) {
    const p = points[i];
    const a = points[anchor];
    const stillNear = p && haversineKm([a.lat, a.lng], [p.lat, p.lng]) <= STOP_RADIUS_KM;
    if (stillNear) continue;
    const last = points[i - 1];
    if (last.t - a.t >= STOP_MIN_MS) stops.push({ lat: a.lat, lng: a.lng, start: a.t, end: last.t });
    anchor = i;
  }
  return stops;
}

function reviewStats(points) {
  const km = pathKm(points);
  const moving = movingTimeMs(points);
  const total = points.length ? points[points.length - 1].t - points[0].t : 0;
  return {
    km,
    moving,
    stopped: Math.max(0, total - moving),
    avg: moving > 0 ? km / (moving / 3600000) : 0,
    start: points[0] ? points[0].t : null,
    end: points.length ? points[points.length - 1].t : null,
  };
}

// その日が旅の何日目か（出発日が設定されているとき）
function dayIndexOfDate(date) {
  if (!state.settings.startDate) return null;
  const i = Math.round((new Date(`${date}T00:00:00`) - new Date(`${state.settings.startDate}T00:00:00`)) / 86400000);
  return i >= 0 && i < state.days.length ? i : null;
}

// ----- 表示 -----

function openReview() {
  const panel = document.getElementById('review-panel');
  const dates = recordedDates();
  const select = document.getElementById('review-date');
  if (!dates.length) {
    toast('まだ走行記録がありません。地図の⏺で記録するか、設定からGPXファイルを取り込んでください。', [], 8000);
    return;
  }
  select.innerHTML = dates.map((d) => {
    const i = dayIndexOfDate(d);
    return `<option value="${d}">${d.slice(5).replace('-', '/')}${i !== null ? `（${i + 1}日目）` : ''}</option>`;
  }).join('');
  closeSights();
  closeDraw();
  panel.hidden = false;
  document.body.classList.add('reviewing');
  if (typeof tracking !== 'undefined' && tracking) setFollow(false); // 振り返り中は現在地を追いかけない
  showReviewDate(dates[0]);
}

function closeReview() {
  stopReplay();
  document.getElementById('review-panel').hidden = true;
  document.body.classList.remove('reviewing');
  if (reviewLayer) reviewLayer.clear();
  replayMarker = null;
  reviewPhotoUrls.forEach((u) => URL.revokeObjectURL(u));
  reviewPhotoUrls.length = 0;
}

async function showReviewDate(date) {
  stopReplay();
  reviewPoints = pointsOfDate(date);
  const s = reviewStats(reviewPoints);
  const stops = findStops(reviewPoints);
  const dayIndex = dayIndexOfDate(date);

  // 地図：その日のルート、出発・ゴール、止まった場所
  reviewLayer.clear();
  replayMarker = null;
  if (reviewPoints.length >= 2) {
    MV.line(reviewLayer, reviewPoints.map((p) => [p.lat, p.lng]), { color: '#e11d48', weight: 6, opacity: 0.9 });
  }
  if (reviewPoints.length) {
    const first = reviewPoints[0];
    const last = reviewPoints[reviewPoints.length - 1];
    MV.emoji(reviewLayer, [first.lat, first.lng], '🚩', `出発 ${formatTime(first.t)}`);
    MV.emoji(reviewLayer, [last.lat, last.lng], '🏁', `ゴール ${formatTime(last.t)}`);
  }
  stops.forEach((st, k) => {
    MV.marker(reviewLayer, [st.lat, st.lng], {
      html: `<div class="stop-badge">${k + 1}</div>`,
      size: [24, 24],
      popup: `止まった場所 ${k + 1}<br>${formatTime(st.start)}〜${formatTime(st.end)}（${formatDuration(st.end - st.start)}）`,
    });
  });
  if (!reviewLayer.isEmpty()) MV.fitLayers([reviewLayer], 30);

  // 数字
  const planned = dayIndex !== null ? num(state.days[dayIndex].km) : null;
  document.getElementById('review-stats').innerHTML = `
    <div class="metrics">
      <div class="metric"><div class="label">走った距離</div><div class="value">${s.km.toFixed(1)}km</div></div>
      <div class="metric"><div class="label">走っていた時間</div><div class="value">${formatDuration(s.moving)}</div></div>
      <div class="metric"><div class="label">止まっていた時間</div><div class="value">${formatDuration(s.stopped)}</div></div>
    </div>
    <p class="note">${formatTime(s.start)}〜${formatTime(s.end)}・平均${Math.round(s.avg)}km/h（走っていた時間だけで計算）
      ${planned ? `<br>予定は${planned}kmで、${s.km >= planned ? `${Math.round(s.km - planned)}km多く` : `${Math.round(planned - s.km)}km少なく`}走りました` : ''}</p>`;

  // 止まった場所の一覧
  document.getElementById('review-stops').innerHTML = stops.length
    ? `<h4>長く止まった場所（10分以上）</h4>${stops.map((st, k) => `
      <div class="expense-row"><span class="stop-badge small">${k + 1}</span>
        <span class="exp-main">${formatTime(st.start)}〜${formatTime(st.end)}</span>
        <b>${formatDuration(st.end - st.start)}</b>
        <button type="button" class="small" data-stop-view="${k}">地図</button></div>`).join('')}`
    : '';
  document.getElementById('review-stops').dataset.stops = JSON.stringify(stops);

  // その日の出費・ミッション
  const expenses = state.expenses.filter((e) => localDate(e.t) === date || (dayIndex !== null && e.dayIndex === dayIndex));
  const spent = expenses.reduce((sum, e) => sum + num(e.amount), 0);
  const achieved = state.missions.flatMap((m) => m.targets
    .filter((t) => t.done && t.doneAt && localDate(t.doneAt) === date)
    .map((t) => `${t.name}（${m.title}）`));
  document.getElementById('review-extra').innerHTML = `
    ${expenses.length ? `<p class="note">この日の出費：<b>${yen(spent)}</b>（${expenses.length}件）</p>` : ''}
    ${achieved.length ? `<p class="note">達成したミッション：${achieved.map(escapeHtml).join('、')}</p>` : ''}
    <div class="album" id="review-photos"></div>`;

  // その日の写真（地図にも出す）
  try {
    const photos = (await dbGetAll('photos')).filter((p) => localDate(p.t) === date);
    reviewPhotoUrls.forEach((u) => URL.revokeObjectURL(u));
    reviewPhotoUrls.length = 0;
    const box = document.getElementById('review-photos');
    box.innerHTML = photos.map((p) => {
      const url = URL.createObjectURL(p.blob);
      reviewPhotoUrls.push(url);
      if (p.lat != null) MV.emoji(reviewLayer, [p.lat, p.lng], '📷', `<img src="${url}" class="popup-photo" alt="写真">`);
      return `<img src="${url}" alt="${formatTime(p.t)}の写真" data-view-photo="${url}">`;
    }).join('');
  } catch (e) {
    console.warn(e);
  }

  // 再生のつまみ
  const range = document.getElementById('replay-range');
  range.max = String(Math.max(0, reviewPoints.length - 1));
  range.value = '0';
  updateReplayLabel(0);
}

// ----- 再生 -----

function updateReplayLabel(index) {
  const p = reviewPoints[index];
  if (!p) {
    document.getElementById('replay-label').textContent = '';
    return;
  }
  const km = pathKm(reviewPoints.slice(0, index + 1));
  document.getElementById('replay-label').textContent = `${formatTime(p.t)}・${km.toFixed(1)}km`;
  if (!replayMarker) {
    replayMarker = MV.marker(reviewLayer, [p.lat, p.lng], { html: vehicleIconHtml(null), size: [44, 44], zIndex: 900 });
  } else {
    replayMarker.setPos([p.lat, p.lng]);
  }
}

function stepReplay() {
  const n = reviewPoints.length;
  // 途中から再生したときは、残りの分だけの時間で再生する
  const remaining = n - 1 - replayFrom;
  const duration = (REPLAY_MS * remaining) / (n - 1);
  const progress = (Date.now() - replayStartAt) / duration;
  const index = Math.min(n - 1, replayFrom + Math.floor(progress * remaining));
  document.getElementById('replay-range').value = String(index);
  updateReplayLabel(index);
  if (index >= n - 1) {
    stopReplay();
    return;
  }
  replayTimer = requestAnimationFrame(stepReplay);
}

function toggleReplay() {
  if (replayTimer) {
    stopReplay();
    return;
  }
  if (reviewPoints.length < 2) return;
  const range = document.getElementById('replay-range');
  replayFrom = Number(range.value) >= reviewPoints.length - 1 ? 0 : Number(range.value);
  replayStartAt = Date.now();
  document.getElementById('replay-play').textContent = '⏸';
  replayTimer = requestAnimationFrame(stepReplay);
}

function stopReplay() {
  if (replayTimer) cancelAnimationFrame(replayTimer);
  replayTimer = null;
  const button = document.getElementById('replay-play');
  if (button) button.textContent = '▶';
}

// ----- GPXで書き出す -----

function exportReviewGpx() {
  if (!reviewPoints.length) return;
  const date = document.getElementById('review-date').value;
  const pts = reviewPoints.map((p) => `<trkpt lat="${p.lat.toFixed(6)}" lon="${p.lng.toFixed(6)}"><time>${new Date(p.t).toISOString()}</time></trkpt>`).join('\n');
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ツーリングプランナー" xmlns="http://www.topografix.com/GPX/1/1">
<trk><name>${date}</name><trkseg>
${pts}
</trkseg></trk>
</gpx>`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([gpx], { type: 'application/gpx+xml' }));
  a.download = `touring-${date}.gpx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function initReview() {
  if (MV.ready) reviewLayer = MV.layer();
  document.getElementById('btn-review').addEventListener('click', () => {
    if (!reviewLayer) return;
    if (document.getElementById('review-panel').hidden) openReview();
    else closeReview();
  });
  document.getElementById('review-close').addEventListener('click', closeReview);
  document.getElementById('review-date').addEventListener('change', (e) => showReviewDate(e.target.value));
  document.getElementById('replay-play').addEventListener('click', toggleReplay);
  document.getElementById('replay-range').addEventListener('input', (e) => {
    stopReplay();
    updateReplayLabel(Number(e.target.value));
  });
  document.getElementById('review-gpx').addEventListener('click', exportReviewGpx);
  document.getElementById('review-panel').addEventListener('click', (e) => {
    if (e.target.dataset.viewPhoto) {
      document.getElementById('photo-viewer-img').src = e.target.dataset.viewPhoto;
      document.getElementById('photo-viewer').hidden = false;
    }
    if (e.target.dataset.stopView !== undefined) {
      const stops = JSON.parse(document.getElementById('review-stops').dataset.stops || '[]');
      const st = stops[Number(e.target.dataset.stopView)];
      if (st) MV.setView([st.lat, st.lng], 15);
    }
  });
}
