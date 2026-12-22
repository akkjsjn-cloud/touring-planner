'use strict';

// ===== 定数 =====

// localStorageに保存するときの名前
const STORAGE_KEY = 'touring-planner-v1';

// 宿タイプごとの標準料金と風呂代（宿代を空欄にしたときに使う）
const STAY_TYPES = {
  'キャンプ': { price: 1000, bath: 600 },
  'ネカフェ': { price: 2800, bath: 0 },
  '知人宅':   { price: 0,    bath: 0 },
  '車中泊':   { price: 0,    bath: 600 },
  'ホテル':   { price: 6000, bath: 0 },
  '帰宅':     { price: 0,    bath: 0 },
};

// 「車両と条件」の入力欄の定義
const SETTING_FIELDS = [
  { key: 'vehicleType',    label: '車両',                type: 'select', options: ['バイク', '車'] },
  { key: 'vehicleName',    label: '車種',                type: 'text' },
  { key: 'fuelType',       label: '燃料',                type: 'select', options: ['レギュラー', 'ハイオク', '軽油'] },
  { key: 'fuelEfficiency', label: '燃費 (km/L)',         type: 'number', step: 0.5 },
  { key: 'tankCapacity',   label: 'タンク容量 (L)',      type: 'number', step: 0.5 },
  { key: 'fuelPrice',      label: 'ガソリン単価 (円/L)', type: 'number', step: 1 },
  { key: 'foodPerDay',     label: '食費 (円/日)',        type: 'number', step: 100 },
  { key: 'budget',         label: '予算 (円)',           type: 'number', step: 1000 },
  { key: 'startDate',      label: '出発日',              type: 'date' },
  { key: 'maxKmPerDay',    label: '1日に走る上限 (km)',  type: 'number', step: 10 },
  { key: 'iconColor',      label: '現在地アイコンの色',  type: 'color' },
  { key: 'useActualEfficiency', label: '給油記録の実燃費で計算する', type: 'checkbox' },
  { key: 'autoSights', label: 'ルートを計算したら、おすすめの観光地を探す', type: 'checkbox' },
  { key: 'gsiWide', label: '広く見るときは国土地理院の地図にする（海の上の線が消える。OpenStreetMapのとき）', type: 'checkbox' },
  { key: 'allowFerries', label: 'ルート計算でフェリーも使う（運賃は「観光・その他」に入れてください）', type: 'checkbox' },
];

// 費用の種類（グラフの色分けと出費の記録にも使う）
const COST_TYPES = [
  { key: 'fuel',  label: 'ガソリン',   css: 'c-fuel' },
  { key: 'stay',  label: '宿',         css: 'c-stay' },
  { key: 'food',  label: '食費',       css: 'c-food' },
  { key: 'toll',  label: '高速',       css: 'c-toll' },
  { key: 'other', label: '風呂・観光', css: 'c-other' },
];

// ===== データ =====

// 1日分のデータを作る
function makeDay(route = '', km = 0, stay = 'キャンプ', toll = 0, sight = 0) {
  return { route, km, stay, stayPrice: '', toll, sight };
}

function defaultSettings() {
  return {
    vehicleType: 'バイク',
    vehicleName: 'Ninja 400',
    fuelType: 'レギュラー',
    fuelEfficiency: 25,
    tankCapacity: 14,
    fuelPrice: 190,
    foodPerDay: 1800,
    budget: 100000,
    startDate: '',
    maxKmPerDay: 250,
    iconColor: '#2563eb',
    useActualEfficiency: false,
    autoSights: true,    // ルートの計算のあとに観光地を探すか
    gsiWide: false,      // 広く見るときに国土地理院の地図を使うか
    allowFerries: false, // ルート計算でフェリーを使うか
    trackInterval: 15, // 走行記録の間隔（秒）
  };
}

// サンプル（本州ツーリングの計画）
function sampleDays() {
  return [
    makeDay('高松→瀬戸大橋→蒜山→鳥取砂丘', 230, 'キャンプ', 3000, 500),
    makeDay('浦富海岸→城崎温泉→天橋立', 200, 'キャンプ'),
    makeDay('小浜(福井)→東尋坊→金沢', 230, 'ネカフェ', 0, 500),
    makeDay('白川郷→五箇山→富山', 190, 'キャンプ', 0, 500),
    makeDay('親不知→上越(新潟)→新潟', 260, 'ネカフェ'),
    makeDay('笹川流れ→鶴岡→酒田', 230, 'キャンプ'),
    makeDay('象潟→男鹿', 200, 'キャンプ'),
    makeDay('角館→田沢湖→盛岡', 200, 'ネカフェ'),
    makeDay('盛岡で休養日', 0, 'ネカフェ'),
    makeDay('平泉(岩手)→松島→仙台→遠刈田温泉', 250, 'キャンプ', 0, 1000),
    makeDay('蔵王(宮城)→米沢→会津若松→日光', 260, 'キャンプ'),
    makeDay('中禅寺湖・日光東照宮→東京', 150, '知人宅', 0, 1600),
    makeDay('東京→甲府→四尾連湖', 150, 'キャンプ'),
    makeDay('身延(山梨)→本栖湖', 60, 'キャンプ'),
    makeDay('精進湖→河口湖', 80, 'キャンプ'),
    makeDay('朝霧高原→富士宮→名古屋', 280, '知人宅'),
    makeDay('名古屋→京都', 140, '知人宅'),
    makeDay('京都→明石海峡大橋→淡路島→高松', 250, '帰宅', 4000),
  ];
}

function defaultState() {
  return {
    settings: defaultSettings(),
    days: sampleDays(),
    expenses: [],   // 出費の記録（フェーズ3）
    spots: [],      // 自分で登録した観光地（フェーズ4）
    plans: [],      // 名前を付けて残したプラン（plans.js）
    lines: [],      // マイマップから取り込んだ線（フェーズ4）
    missions: null, // ミッション（フェーズ6）。null のときは最初のミッションを用意する
  };
}

// 古い版で保存したデータに、新しい項目を足す
function migrate(saved) {
  const base = defaultState();
  return {
    ...base,
    ...saved,
    settings: { ...base.settings, ...(saved.settings || {}) },
  };
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? migrate(JSON.parse(raw)) : null;
  } catch (e) {
    console.warn('読み込みに失敗しました', e);
    return null;
  }
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.warn('保存に失敗しました', e);
    toast('保存できませんでした。ブラウザの容量がいっぱいかもしれません。');
  }
}

let state = load() || defaultState();

// ===== 小さな道具 =====

// 数値に変換する（空欄や文字は0）
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// 金額を「12,345円」の形にする
function yen(n) {
  return `${Math.round(n).toLocaleString('ja-JP')}円`;
}

// 入力された文字をHTMLに安全に埋め込む
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 重ならないID
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// 出発日から数えて、i日目の日付（YYYY-MM-DD）
function dateOfDay(i) {
  if (!state.settings.startDate) return null;
  const d = new Date(`${state.settings.startDate}T00:00:00`);
  d.setDate(d.getDate() + i);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 今日が何日目か（0始まり）。出発日が未設定なら null
function todayIndex() {
  if (!state.settings.startDate) return null;
  const start = new Date(`${state.settings.startDate}T00:00:00`);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  return Math.round((now - start) / 86400000);
}

// 計算に使う燃費（設定で選べば、給油記録から出した実燃費）
function efficiency() {
  if (state.settings.useActualEfficiency && typeof actualEfficiency === 'function') {
    const actual = actualEfficiency();
    if (actual) return actual;
  }
  return num(state.settings.fuelEfficiency);
}

// 画面の下に短いお知らせを出す。actions = [{ label, onClick }]
function toast(message, actions = [], timeout = 6000) {
  const box = document.getElementById('toasts');
  // 同時に出すのは3つまで（古いものから消す）
  while (box.children.length >= 3) box.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${escapeHtml(message)}</span>`;
  actions.forEach((a) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = a.label;
    b.addEventListener('click', () => {
      el.remove();
      a.onClick();
    });
    el.appendChild(b);
  });
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'small';
  close.textContent = '×';
  close.addEventListener('click', () => el.remove());
  el.appendChild(close);
  box.appendChild(el);
  if (timeout) setTimeout(() => el.remove(), timeout);
}

// ===== 計算 =====

// 1日分の費用を計算する
function calcDay(day) {
  const s = state.settings;
  const km = num(day.km);
  const eff = efficiency();
  const fuel = eff > 0 ? Math.round((km / eff) * num(s.fuelPrice) / 10) * 10 : 0;

  const stayInfo = STAY_TYPES[day.stay] || { price: 0, bath: 0 };
  const stay = day.stayPrice === '' ? stayInfo.price : num(day.stayPrice);

  const cost = {
    fuel,
    stay,
    food: num(s.foodPerDay),
    toll: num(day.toll),
    other: stayInfo.bath + num(day.sight),
  };
  cost.total = cost.fuel + cost.stay + cost.food + cost.toll + cost.other;
  return cost;
}

// ===== 表示 =====

// 「設定」ページの車両と条件
function renderSettings() {
  const html = SETTING_FIELDS.map((f) => {
    const raw = state.settings[f.key];
    const value = escapeHtml(raw ?? '');
    let input;
    if (f.type === 'select') {
      const options = f.options
        .map((o) => `<option${o === raw ? ' selected' : ''}>${o}</option>`)
        .join('');
      input = `<select data-key="${f.key}">${options}</select>`;
    } else if (f.type === 'checkbox') {
      return `<label class="wide check"><input type="checkbox" data-key="${f.key}"${raw ? ' checked' : ''}> ${f.label}</label>`;
    } else {
      const extra = f.type === 'number' ? ` inputmode="decimal" step="${f.step}"` : '';
      input = `<input type="${f.type}" data-key="${f.key}" value="${value}"${extra}>`;
    }
    return `<label>${f.label}${input}</label>`;
  }).join('');
  document.getElementById('settings').innerHTML = html;
}

// 距離の出どころと走行時間の表示（地図で計算した日だけ）
function routeInfo(day) {
  const parts = [];
  if (day.planned) parts.push('📍 現在地から');
  if (day.kmSource === 'route') parts.push('距離：道のり');
  if (day.kmSource === 'estimate') parts.push('距離：直線からの概算');
  if (day.minutes) {
    const h = Math.floor(day.minutes / 60);
    const m = day.minutes % 60;
    parts.push(`走行 約${h}時間${m}分`);
  }
  return parts.length ? `<div class="route-info">${parts.join(' / ')}</div>` : '';
}

// 「日程」ページのカード
function renderDays() {
  const stayOptions = (selected) => Object.keys(STAY_TYPES)
    .map((t) => `<option${t === selected ? ' selected' : ''}>${t}</option>`)
    .join('');
  const today = todayIndex();

  const html = state.days.map((day, i) => {
    const date = dateOfDay(i);
    const weather = typeof weatherText === 'function' ? weatherText(day.weather) : '';
    return `
    <div class="card${i === today ? ' today' : ''}">
      <div class="day-head">
        <strong>${i + 1}日目${date ? ` <small>${date.slice(5).replace('-', '/')}</small>` : ''}${i === today ? ' <span class="badge">今日</span>' : ''}</strong>
        <button type="button" class="small" data-nav="${i}">🧭 ナビ</button>
        <button type="button" class="small" data-show-day="${i}">地図</button>
        <button type="button" class="small" data-delete="${i}">削除</button>
      </div>
      <div class="grid">
        <label class="wide">ルート
          <input type="text" data-index="${i}" data-field="route" value="${escapeHtml(day.route)}">
        </label>
        <label>距離 (km)
          <input type="number" inputmode="decimal" data-index="${i}" data-field="km" value="${escapeHtml(day.km)}">
        </label>
        <label>宿
          <select data-index="${i}" data-field="stay">${stayOptions(day.stay)}</select>
        </label>
        <label>宿代（空欄で標準）
          <input type="number" inputmode="numeric" data-index="${i}" data-field="stayPrice"
                 value="${escapeHtml(day.stayPrice)}" placeholder="${(STAY_TYPES[day.stay] || { price: 0 }).price}">
        </label>
        <label>高速代
          <input type="number" inputmode="numeric" data-index="${i}" data-field="toll" value="${escapeHtml(day.toll)}">
        </label>
        <label>観光・その他
          <input type="number" inputmode="numeric" data-index="${i}" data-field="sight" value="${escapeHtml(day.sight)}">
        </label>
      </div>
      <div id="hotel-${i}"></div>
      <div class="buttons">
        <button type="button" class="small" data-from-here="${i}">📍 現在地からルートを出す</button>
        ${day.planned ? `<button type="button" class="small" data-restore="${i}">計画に戻す</button>` : ''}
      </div>
      <div class="weather" id="weather-${i}">${weather}</div>
      <div class="cost" id="cost-${i}"></div>
      ${day.points ? `<div class="buttons"><button type="button" class="small" data-find-stay="${i}">この日の泊まる場所を探す</button></div>` : ''}
      ${typeof navLinks === 'function' ? navLinks(i) : ''}
    </div>`;
  }).join('');
  document.getElementById('days').innerHTML = html;
  if (typeof renderHotelBoxes === 'function') renderHotelBoxes();
}

// 合計とグラフ、各日の費用を更新する
function updateTotals() {
  const s = state.settings;
  const costs = state.days.map((day) => calcDay(day));

  // 各日のカードの費用
  costs.forEach((c, i) => {
    const el = document.getElementById(`cost-${i}`);
    if (el) {
      el.innerHTML = routeInfo(state.days[i])
        + `ガソリン ${yen(c.fuel)} / 宿 ${yen(c.stay)} / 食費 ${yen(c.food)}`
        + ` / 高速 ${yen(c.toll)} / 風呂・観光 ${yen(c.other)}`
        + `<span class="total">${yen(c.total)}</span>`;
    }
  });

  // 合計
  const totalKm = state.days.reduce((sum, d) => sum + num(d.km), 0);
  const totalCost = costs.reduce((sum, c) => sum + c.total, 0);
  const remaining = num(s.budget) - totalCost;
  const range = Math.round(num(s.tankCapacity) * efficiency());

  // 種類ごとの合計
  const byType = COST_TYPES.map((t) => ({
    ...t,
    sum: costs.reduce((sum, c) => sum + c[t.key], 0),
  }));

  // 日ごとの積み上げ棒グラフ（いちばん高い日を100%とする）
  const maxTotal = Math.max(1, ...costs.map((c) => c.total));
  const chart = costs.map((c, i) => {
    const segments = COST_TYPES
      .map((t) => `<span class="${t.css}" style="width:${(c[t.key] / maxTotal) * 100}%"></span>`)
      .join('');
    return `<div class="chart-row">
      <span class="day-label">${i + 1}日</span>
      <span class="bar">${segments}</span>
      <span class="amount">${yen(c.total)}</span>
    </div>`;
  }).join('');

  document.getElementById('summary').innerHTML = `
    <div class="metrics">
      <div class="metric"><div class="label">総距離</div><div class="value">${totalKm.toLocaleString('ja-JP')}km</div></div>
      <div class="metric"><div class="label">総費用（予定）</div><div class="value">${yen(totalCost)}</div></div>
      <div class="metric"><div class="label">予算の残り</div>
        <div class="value${remaining < 0 ? ' minus' : ''}">${yen(remaining)}</div></div>
    </div>
    <div class="breakdown">
      ${byType.map((t) => `<span><span class="dot ${t.css}"></span>${t.label} ${yen(t.sum)}</span>`).join('')}
    </div>
    ${chart}
    <p class="note">${escapeHtml(s.vehicleName || s.vehicleType)}：燃費${efficiency().toFixed(1)}km/L、満タンで約${range.toLocaleString('ja-JP')}km走れます（${state.days.length}日間）</p>
  `;

  // 地図ページの上に出す小さな合計
  document.getElementById('map-summary').innerHTML = `
    <div class="mini-summary">
      <div class="metric"><div class="label">${state.days.length}日間</div><div class="value">${totalKm.toLocaleString('ja-JP')}km</div></div>
      <div class="metric"><div class="label">総費用</div><div class="value">${yen(totalCost)}</div></div>
      <div class="metric"><div class="label">予算の残り</div>
        <div class="value${remaining < 0 ? ' minus' : ''}">${yen(remaining)}</div></div>
    </div>
  `;

  // 予定と実際の比較（expenses.js）
  if (typeof renderComparison === 'function') renderComparison();
}

// 地図があれば描き直す（地図の処理は map.js にある）
function redrawMap() {
  if (MV.ready) MV.updateBaseMap();
  if (typeof drawRoutes === 'function') drawRoutes(false); // 見ている場所は動かさない
}

// 全部を描き直す
function renderAll() {
  renderSettings();
  renderDays();
  updateTotals();
  if (typeof renderExpenses === 'function') renderExpenses();
  if (typeof renderSpots === 'function') renderSpots();
  if (typeof renderMissions === 'function') renderMissions();
  redrawMap();
}

// ===== 書き出し =====

// CSVの1マスを安全な形にする
function csvCell(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadCsv(filename, rows) {
  const csv = rows.map((r) => r.map(csvCell).join(',')).join('\n');
  // 先頭のBOM（\uFEFF）はExcelで文字化けしないようにするため
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function exportCsv() {
  const header = ['日', 'ルート', '距離km', '宿タイプ', 'ガソリン', '宿', '食費', '高速', '風呂・観光', '合計'];
  const rows = state.days.map((day, i) => {
    const c = calcDay(day);
    return [i + 1, day.route, num(day.km), day.stay, c.fuel, c.stay, c.food, c.toll, c.other, c.total];
  });
  downloadCsv('touring-plan.csv', [header, ...rows]);
}

// ===== ページの切り替え =====
// URLの「#map」「#plan」などで表示するページを決める

const PAGES = ['map', 'plan', 'cost', 'spots', 'missions', 'settings'];

function showPage() {
  const hash = location.hash.slice(1);
  const name = PAGES.includes(hash) ? hash : 'map';
  document.querySelectorAll('.page').forEach((page) => {
    page.classList.toggle('active', page.id === `page-${name}`);
  });
  document.querySelectorAll('.tabbar a').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.page === name);
  });
  // 隠れていた地図は、表示されたときに大きさを計算し直す必要がある
  if (name === 'map' && typeof onMapShown === 'function') onMapShown();
  if (name === 'missions' && typeof onMissionsShown === 'function') onMissionsShown();
}

// ===== 操作 =====

function initApp() {
  // 「車両と条件」が変わったとき
  document.getElementById('settings').addEventListener('input', (e) => {
    const key = e.target.dataset.key;
    if (!key) return;
    const field = SETTING_FIELDS.find((f) => f.key === key);
    if (field.type === 'number') state.settings[key] = num(e.target.value);
    else if (field.type === 'checkbox') state.settings[key] = e.target.checked;
    else state.settings[key] = e.target.value;
    save();
    updateTotals();
    if (key === 'startDate') renderDays();
    if (key === 'gsiWide' && MV.ready) MV.updateBaseMap();
    if ((key === 'vehicleType' || key === 'iconColor') && typeof refreshVehicleIcon === 'function') refreshVehicleIcon();
  });

  // 日程の入力が変わったとき
  document.getElementById('days').addEventListener('input', (e) => {
    const { index, field } = e.target.dataset;
    if (index === undefined) return;
    const day = state.days[Number(index)];
    day[field] = e.target.value;

    // ルートを変えたら、地図で計算した結果は古くなるので消す
    if (field === 'route') {
      day.geometry = null;
      day.points = null;
      day.planned = null;
      day.kmSource = null;
      day.minutes = null;
      redrawMap();
    }
    // 距離を手で直したら、手入力の扱いにする
    if (field === 'km') {
      day.kmSource = 'manual';
      day.minutes = null;
    }
    // 宿タイプを変えたら、宿代欄の「標準料金」の表示も変える
    if (field === 'stay') {
      const priceInput = e.target.closest('.card').querySelector('[data-field="stayPrice"]');
      priceInput.placeholder = (STAY_TYPES[day.stay] || { price: 0 }).price;
    }
    save();
    updateTotals();
  });

  // 日程カードのボタン（地図・削除・泊まる場所を探す）
  document.getElementById('days').addEventListener('click', (e) => {
    const { showDay, findStay, fromHere, restore, delete: deleteIndex } = e.target.dataset;

    if (fromHere !== undefined) {
      routeFromHere(Number(fromHere));
      return;
    }
    if (restore !== undefined) {
      restorePlannedRoute(Number(restore));
      return;
    }

    if (showDay !== undefined) {
      if (typeof focusDay === 'function') focusDay(Number(showDay));
      location.hash = '#map';
      return;
    }
    if (findStay !== undefined) {
      if (typeof findStayForDay === 'function') findStayForDay(Number(findStay));
      return;
    }
    if (deleteIndex === undefined) return;
    if (!confirm(`${Number(deleteIndex) + 1}日目を削除しますか？`)) return;
    state.days.splice(Number(deleteIndex), 1);
    save();
    renderDays();
    updateTotals();
    redrawMap();
  });

  // 日を追加
  document.getElementById('add-day').addEventListener('click', () => {
    state.days.push(makeDay());
    save();
    renderDays();
    updateTotals();
  });

  // CSV書き出し
  document.getElementById('export-csv').addEventListener('click', exportCsv);

  // サンプルに戻す（日程と設定だけ。出費やミッションは残す）
  document.getElementById('reset').addEventListener('click', () => {
    if (!confirm('日程と設定を消して、サンプルに戻しますか？（出費・スポット・ミッションは残ります）')) return;
    keepCurrentDays();
    state.days = sampleDays();
    state.settings = defaultSettings();
    save();
    renderAll();
    showWholeRoute();
  });

  // 全部のデータを消す
  document.getElementById('wipe-all').addEventListener('click', async () => {
    if (!confirm('保存したプラン・出費・スポット・ミッション・走行記録・写真も含めて、全部のデータを消しますか？元に戻せません。')) return;
    state = defaultState();
    save();
    try {
      await dbClear('track');
      await dbClear('photos');
    } catch (e) {
      console.warn(e);
    }
    location.reload();
  });

  window.addEventListener('hashchange', showPage);
}
