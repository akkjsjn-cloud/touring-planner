'use strict';

// ===== 自動プランニング（フェーズ5） =====
// 予算と日数から逆算して、回るスポットと順番を自動で決める
//
// やっていること（オリエンテーリング問題）
//   ・スポットごとに「行きたさ」の点数がある
//   ・走れる距離（日数×1日の上限、予算から逆算した距離）には限りがある
//   ・その中で、点数の合計がいちばん大きくなる行き先と順番を探す
// すべての組み合わせを試すと計算が終わらないので、
//   1. 貪欲法：点数のわりに寄り道が少ないスポットから順に足していく
//   2. 局所探索：順番の入れ替え（2-opt）やスポットの入れ替えで少しずつ良くする
// という方法で、短い時間で「かなり良い答え」を出す。
// 距離は計算を速くするため、直線距離×1.3の概算を使う（決めたあとで地図の道のりを計算できる）

const PLAN_TYPES = [
  { key: 'save', label: '節約', factor: 0.7, note: '走る距離を抑えて、お金と体力に余裕を残す' },
  { key: 'balance', label: 'バランス', factor: 0.85, note: '余裕を少し残しつつ、行きたい所を回る' },
  { key: 'greedy', label: '欲張り', factor: 1.0, note: '上限いっぱいまで回る' },
];

let lastPlans = [];

// 2地点の概算の道のり（km）
function roadKm(a, b) {
  // 橋やフェリーで海をわたるとき（autoplan.js）
  const c = legCrossing(a, b);
  if (c) return c.km;
  return haversineKm([a.lat, a.lng], [b.lat, b.lng]) * ROAD_FACTOR;
}

function tourKm(route) {
  let km = 0;
  for (let i = 1; i < route.length; i++) km += roadKm(route[i - 1], route[i]);
  return km;
}

function spotScore(node) {
  return node.must ? 1000 : num(node.priority) || 1;
}

// node をルートのどこに入れると寄り道がいちばん少ないか
function bestInsertion(route, node) {
  let best = { cost: Infinity, pos: 1 };
  for (let k = 1; k < route.length; k++) {
    const cost = roadKm(route[k - 1], node) + roadKm(node, route[k]) - roadKm(route[k - 1], route[k]);
    if (cost < best.cost) best = { cost, pos: k };
  }
  return best;
}

// 2-opt：ルートの一部を逆順にして短くなるなら採用する（出発と到着は動かさない）
function twoOpt(route) {
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < route.length - 2; i++) {
      for (let k = i + 1; k < route.length - 1; k++) {
        const before = roadKm(route[i - 1], route[i]) + roadKm(route[k], route[k + 1]);
        const after = roadKm(route[i - 1], route[k]) + roadKm(route[i], route[k + 1]);
        if (after < before - 1e-6) {
          const reversed = route.slice(i, k + 1).reverse();
          route.splice(i, k - i + 1, ...reversed);
          improved = true;
        }
      }
    }
  }
  return route;
}

// 貪欲法：入れられるスポットがなくなるまで、点数÷寄り道 が大きい順に足す
function greedyInsert(route, candidates, limitKm) {
  let length = tourKm(route);
  for (;;) {
    let best = null;
    candidates.forEach((c) => {
      if (route.includes(c)) return;
      const ins = bestInsertion(route, c);
      if (length + ins.cost > limitKm) return;
      const ratio = spotScore(c) / (ins.cost + 1);
      if (!best || ratio > best.ratio) best = { c, ins, ratio };
    });
    if (!best) return route;
    route.splice(best.ins.pos, 0, best.c);
    length += best.ins.cost;
  }
}

// 局所探索：ルートに入っているスポットを、もっと点数の高いスポットと入れ替えられないか試す
function trySwaps(route, candidates, limitKm) {
  for (let i = 1; i < route.length - 1; i++) {
    const current = route[i];
    if (current.must) continue;
    for (const c of candidates) {
      if (route.includes(c) || spotScore(c) <= spotScore(current)) continue;
      const without = route.filter((_, j) => j !== i);
      const ins = bestInsertion(without, c);
      if (tourKm(without) + ins.cost <= limitKm) {
        without.splice(ins.pos, 0, c);
        route.splice(0, route.length, ...without);
        return true;
      }
    }
  }
  return false;
}

function buildRoute(start, end, candidates, limitKm) {
  const route = [start, end];
  // 「必ず行く」スポットは、距離の上限を超えても入れる
  candidates.filter((c) => c.must).forEach((c) => {
    const ins = bestInsertion(route, c);
    route.splice(ins.pos, 0, c);
  });
  twoOpt(route);
  greedyInsert(route, candidates, limitKm);
  for (let round = 0; round < 10; round++) {
    twoOpt(route);
    greedyInsert(route, candidates, limitKm);
    if (!trySwaps(route, candidates, limitKm)) break;
  }
  twoOpt(route);
  return route;
}

// ルートを1日ごとに区切る。1日の上限を超えそうになったら、その手前の地点で泊まる
function splitIntoDays(route, maxKm) {
  const days = [[route[0]]];
  let dayKm = 0;
  for (let j = 1; j < route.length; j++) {
    const current = days[days.length - 1];
    const prev = route[j - 1];
    const p = route[j];
    const leg = roadKm(prev, p);
    if (current.length >= 2 && dayKm + leg > maxKm) {
      days.push([prev]);
      dayKm = 0;
    }
    days[days.length - 1].push(p);
    dayKm += leg;
    // 「ここで泊まる」スポットでは、その日を終える
    if (p.stayHere && j < route.length - 1) {
      days.push([p]);
      dayKm = 0;
    }
  }
  return days;
}

// 1日分の泊まる費用（宿代＋風呂代）
function stayCost(stayType) {
  const s = STAY_TYPES[stayType] || { price: 0, bath: 0 };
  return s.price + s.bath;
}

// 地名に「→」「・」が入っていると日程のルート欄で区切られてしまうので置き換える
function safeName(name) {
  return String(name).replace(/→|->|・/g, ' ').trim();
}

async function geocodeOne(name, near) {
  const candidates = await geocodeCandidates(name);
  if (!candidates.length) throw new Error(`「${name}」が見つかりませんでした`);
  const best = pickNearest(candidates, near ? [near.lat, near.lng] : null);
  return { name, lat: best.lat, lng: best.lng };
}

async function runPlanner() {
  const button = document.getElementById('plan-run');
  const box = document.getElementById('plan-results');
  const s = state.settings;
  const startName = document.getElementById('plan-start').value.trim();
  const endName = document.getElementById('plan-end').value.trim() || startName;
  const days = Math.max(1, Math.round(num(document.getElementById('plan-days').value)));
  const stayType = document.getElementById('plan-stay').value;
  const maxKm = num(s.maxKmPerDay) || 250;

  if (!startName) {
    box.innerHTML = '<p class="note minus">出発地を入れてください。</p>';
    return;
  }
  if (!state.spots.length) {
    box.innerHTML = '<p class="note minus">先に行きたいスポットを登録してください。</p>';
    return;
  }

  button.disabled = true;
  box.innerHTML = '<p class="note">出発地と到着地を調べています…</p>';
  try {
    const start = await geocodeOne(startName);
    const end = endName === startName ? { ...start } : await geocodeOne(endName, start);

    // 予算から逆算した、走れる距離
    const fixed = num(s.foodPerDay) * days + stayCost(stayType) * (days - 1);
    const fuelPerKm = num(s.fuelPrice) / efficiency();
    const budgetKm = (num(s.budget) - fixed) / fuelPerKm;
    if (budgetKm <= 0) throw new Error(`予算が足りません。宿代と食費だけで約${yen(fixed)}かかります。`);
    const baseLimit = Math.min(days * maxKm, budgetKm);

    lastPlans = PLAN_TYPES.map((type) => {
      const limit = baseLimit * type.factor;
      const route = buildRoute(start, end, state.spots, limit);
      const dayList = splitIntoDays(route, maxKm);
      const km = tourKm(route);
      const visited = route.slice(1, -1);
      return {
        type,
        limit,
        route,
        days: dayList,
        km,
        visited,
        score: visited.reduce((sum, c) => sum + (c.must ? 0 : spotScore(c)), 0),
        cost: km * fuelPerKm + num(s.foodPerDay) * dayList.length + stayCost(stayType) * (dayList.length - 1),
        tooManyDays: dayList.length > days,
        overBudget: km > budgetKm,
      };
    });
    renderPlans(days, budgetKm, maxKm);
  } catch (e) {
    box.innerHTML = `<p class="note minus">${escapeHtml(e.message)}</p>`;
  } finally {
    button.disabled = false;
  }
}

function samplePlanKey(p) {
  return p.route.map((x) => x.name).join('>');
}

function samePlan(a, b) {
  return samplePlanKey(a) === samplePlanKey(b);
}

function renderPlans(days, budgetKm, maxKm) {
  const box = document.getElementById('plan-results');
  box.innerHTML = `
    <p class="note">${days}日 × 1日${maxKm}km、予算から逆算すると最大約${Math.round(budgetKm).toLocaleString('ja-JP')}km走れます。距離は直線からの概算です。</p>
    ${lastPlans.map((p, i) => `
      <div class="plan-card">
        <div class="spot-title"><b>${p.type.label}プラン</b><span class="spacer"></span>
          <button type="button" class="small" data-apply-plan="${i}">このプランを使う</button></div>
        <p class="note">${p.type.note}${i > 0 && samePlan(p, lastPlans[i - 1]) ? `（${lastPlans[i - 1].type.label}プランと同じ内容になりました）` : ''}</p>
        <div class="metrics">
          <div class="metric"><div class="label">日数</div><div class="value">${p.days.length}日</div></div>
          <div class="metric"><div class="label">距離（概算）</div><div class="value">${Math.round(p.km).toLocaleString('ja-JP')}km</div></div>
          <div class="metric"><div class="label">費用（概算）</div><div class="value">${yen(p.cost)}</div></div>
        </div>
        <p class="note">回るスポット ${p.visited.length}/${state.spots.length}件
          ${p.tooManyDays ? '<br><b class="minus">日数に収まりません。日数を増やすか、スポットを減らしてください。</b>' : ''}
          ${p.overBudget ? '<br><b class="minus">「必ず行く」スポットだけで予算を超えています。</b>' : ''}</p>
        <ol class="plan-days">${p.days.map((d) => `<li>${d.map((x) => escapeHtml(x.name)).join(' → ')}</li>`).join('')}</ol>
      </div>`).join('')}`;
}

// 日ごとの地点のリストを、日程のデータにする（autoplan.js でも使う）
function planToDays(dayList, stayType, roundTrip) {
  return dayList.map((points, i) => {
    const pts = points.map((p) => {
      const name = safeName(p.name);
      rememberPlace(name, p.lat, p.lng); // 同じ名前の別の場所に飛ばないように
      return { name, label: p.name, pos: [p.lat, p.lng] };
    });
    const isLast = i === dayList.length - 1;
    const day = makeDay(
      pts.map((p) => p.name).join('→'),
      Math.round(tourKm(points)),
      isLast ? (roundTrip ? '帰宅' : stayType) : stayType,
    );
    day.points = pts;
    day.geometry = { type: 'line', data: pts.map((p) => p.pos) };
    day.kmSource = 'estimate';
    return day;
  });
}

// 選んだプランを日程にする
function applyPlan(index) {
  const plan = lastPlans[index];
  if (!plan) return;
  if (!confirm(`${plan.type.label}プランで、今の日程を置き換えますか？`)) return;
  const stayType = document.getElementById('plan-stay').value;
  const roundTrip = roadKm(plan.route[0], plan.route[plan.route.length - 1]) < 1;

  keepCurrentDays();
  state.days = planToDays(plan.days, stayType, roundTrip);
  save();
  renderAll();
  showWholeRoute();

  // 回るスポットをミッションにする
  if (typeof createMissionFromPlaces === 'function' && plan.visited.length) {
    createMissionFromPlaces(`${plan.type.label}プランのスポットをめぐる`, plan.visited);
    toast(`日程を${plan.days.length}日分作りました。回るスポットをミッションにしました。地図の「地名から距離を計算」で道のりを出せます。`, [], 10000);
  } else {
    toast(`日程を${plan.days.length}日分作りました。`);
  }
  location.hash = '#plan';
}

function initPlanner() {
  document.getElementById('plan-stay').innerHTML = Object.keys(STAY_TYPES)
    .filter((t) => t !== '帰宅')
    .map((t) => `<option>${t}</option>`).join('');
  document.getElementById('plan-days').value = state.days.length || 14;
  document.getElementById('plan-run').addEventListener('click', runPlanner);
  document.getElementById('plan-results').addEventListener('click', (e) => {
    if (e.target.dataset.applyPlan !== undefined) applyPlan(Number(e.target.dataset.applyPlan));
  });
}
