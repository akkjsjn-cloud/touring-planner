'use strict';

// ===== 書くだけで自動プラン =====
// 「四国一周」「東北 5日」「高松から東京まで」のような文から、特徴の違う候補をいくつか作り、選んでもらう。
//   1. parseTrip：文から、地域・一周かどうか・日数・出発地・到着地を読み取る
//   2. buildAutoPlans：places.js のデータから、候補ごとに回る場所と順番を決める
//        一周 … 決まった順番の地点を骨組みにして、寄り道が少ない名所を足す
//        それ以外 … planner.js と同じ考え方（貪欲法＋2-opt）
//   3. 1日の上限に収まるように日ごとに区切る。日数の指定があれば、毎日の距離がそろうように区切る

const AUTO_THEMES = [
  { key: 'short', label: '最短で一周', note: '寄り道をせず、早く安く一周する', loopOnly: true },
  { key: 'famous', label: '名所めぐり', note: '有名な場所をしっかり回る', match: (p) => p.priority >= 4, stretch: 1.2 },
  { key: 'sea', label: '海沿い', note: '岬や海岸など、海の景色を中心に回る', match: (p) => p.tags.includes('s') && p.priority >= 3, stretch: 1.15 },
  { key: 'mountain', label: '山と絶景ロード', note: '高原や峠など、走って気持ちいい場所を中心に回る', match: (p) => p.tags.includes('m') && p.priority >= 3, stretch: 1.25 },
  { key: 'onsen', label: '温泉めぐり', note: '温泉のある場所を中心に、ゆっくり回る', match: (p) => p.tags.includes('o') && p.priority >= 3, stretch: 1.2 },
  { key: 'history', label: '歴史とまちなみ', note: 'お城・寺社・古い町並みを中心に回る', match: (p) => p.tags.includes('h') && p.priority >= 3, stretch: 1.2 },
];
const MAX_STOPS_PER_DAY = 5;

let autoPlans = [];
let autoInfo = null; // 候補を作ったときの条件
let autoAvoid = [];  // 行きたくない場所（途中の休憩場所にも選ばない）
let autoSession = 0; // 続けて頼まれたとき、前のAIの返事を捨てるための番号

// ----- 文を読み取る -----

function kanjiNumber(text) {
  return text.replace(/[一二三四五六七八九十]+(?=泊|日間|日$|日[\sでのか、]|週間)/g, (k) => {
    const digit = (c) => '一二三四五六七八九'.indexOf(c) + 1;
    if (!k.includes('十')) return k.length === 1 ? String(digit(k)) : k;
    const [tens, ones] = k.split('十');
    return String((tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0));
  });
}

function parseTrip(input) {
  let text = kanjiNumber(input.normalize('NFKC').trim());
  const trip = { regions: [], loop: false, days: null, start: '', end: '' };
  const take = (re, fn) => {
    const m = text.match(re);
    if (!m) return;
    fn(m);
    text = text.replace(m[0], ' ');
  };

  // 日数：「2泊3日」「5日間」「1週間」
  take(/(\d+)泊\s*(?:(\d+)日間?)?/, (m) => { trip.days = m[2] ? Number(m[2]) : Number(m[1]) + 1; });
  if (!trip.days) take(/(\d+)週間/, (m) => { trip.days = Number(m[1]) * 7; });
  if (!trip.days) take(/(\d+)日間?/, (m) => { trip.days = Number(m[1]); });
  take(/日帰り/, () => { trip.days = 1; });
  if (/[一1]周|ぐるっと|ビワイチ|アワイチ/.test(text)) trip.loop = true;
  text = text.replace(/[一1]周|ぐるっと/g, ' ');

  // 出発地と到着地
  const clean = (s) => s.replace(/^[\s、。のでをに]+|[\s、。]+$/g, '');
  take(/([^\s、。]+?)(?:から(?:出発)?(?:して)?|発|を?出発(?:して)?|スタート)/, (m) => { trip.start = clean(m[1]); });
  take(/([^\s、。]+?)(?:まで|着(?!物)|ゴール)/, (m) => { trip.end = clean(m[1]); });

  // 地域（長い名前から順に探す）
  const names = [...new Set([...Object.keys(REGIONS), ...Object.keys(RINGS), ...Object.keys(PLACE_DATA), ...Object.keys(REGION_ALIASES)])]
    .sort((a, b) => b.length - a.length);
  names.forEach((name) => {
    if (!text.includes(name)) return;
    text = text.split(name).join(' ');
    const real = REGION_ALIASES[name] || name;
    if (!trip.regions.includes(real)) trip.regions.push(real);
  });
  // 残った言葉は、知らない地名として扱う
  trip.rest = text.replace(/ツーリング|旅行|旅|プラン|計画|めぐり|巡り|したい|行きたい|回りたい|まわりたい|走りたい|バイク|地方|くらい|ぐらい|作って|出して/g, ' ')
    .split(/[\s、。・と県府都を]+/).map((w) => w.replace(/^[のでにへ]+|[のでにへ]+$/g, '')).filter((w) => w.length >= 2)[0] || '';
  return trip;
}

// ----- 島をまたぐ距離（planner.js の roadKm から使う） -----

// 海をわたるときの通り道。{ km, toll, ferry } を返す
function crossing(a, b) {
  const key = ISLE_VIA[a.isle + b.isle] ? a.isle + b.isle : b.isle + a.isle;
  let chain = ISLE_VIA[key] || '';
  if (!chain) return null;
  if (chain[0] !== a.isle) chain = [...chain].reverse().join('');

  // 島ごとに、いちばん短い通り道を選びながら進む
  let states = [{ pos: [a.lat, a.lng], km: 0, toll: 0, ferry: false }];
  for (let i = 1; i < chain.length; i++) {
    const gates = GATES.filter((g) => g.isles.includes(chain[i - 1]) && g.isles.includes(chain[i]));
    states = gates.map((g) => {
      const forward = g.isles[0] === chain[i - 1];
      const from = forward ? g.a : g.b;
      const to = forward ? g.b : g.a;
      const best = states.map((s) => ({ ...s, km: s.km + haversineKm(s.pos, from) * ROAD_FACTOR + g.km }))
        .reduce((x, y) => (y.km < x.km ? y : x));
      return { pos: to, km: best.km, toll: best.toll + g.toll, ferry: best.ferry || Boolean(g.ferry) };
    });
  }
  return states.map((s) => ({ ...s, km: s.km + haversineKm(s.pos, [b.lat, b.lng]) * ROAD_FACTOR }))
    .reduce((x, y) => (y.km < x.km ? y : x));
}

// 何度も同じ組み合わせを計算するので、結果を覚えておく
const crossingCache = new WeakMap();
function legCrossing(a, b) {
  if (!a.isle || !b.isle || a.isle === b.isle) return null;
  if (!crossingCache.has(a)) crossingCache.set(a, new Map());
  const known = crossingCache.get(a);
  if (!known.has(b)) known.set(b, crossing(a, b));
  return known.get(b);
}

// ----- ルートを作る -----

// 一周の順番を、出発地と到着地につなぐ。寄り道がいちばん短くなる所で輪を切る（逆回りも試す）
function openRing(ring, start, end) {
  let best = null;
  [ring, [...ring].reverse()].forEach((r) => r.forEach((first, i) => {
    const last = r[(i + r.length - 1) % r.length];
    const extra = roadKm(start, first) + roadKm(last, end) - roadKm(last, first);
    if (!best || extra < best.extra - 1e-6) best = { extra, order: [...r.slice(i), ...r.slice(0, i)] };
  }));
  return [start, ...best.order, end];
}

// 点数のわりに寄り道が少ない場所から足す
function addPlaces(route, pool, limitKm, maxPlaces) {
  let km = tourKm(route);
  // 場所ごとに、いちばん良い入れ場所（どの地点の次か）を覚えておく
  const options = pool.filter((c) => !route.includes(c)).map((c) => {
    const ins = bestInsertion(route, c);
    return { c, cost: ins.cost, after: route[ins.pos - 1] };
  });
  while (route.length - 2 < maxPlaces) {
    let best = null;
    options.forEach((o) => {
      if (o.used || km + o.cost > limitKm) return;
      o.ratio = (o.c.priority ** 2) / (Math.max(0, o.cost) + 15);
      if (!best || o.ratio > best.ratio) best = o;
    });
    if (!best) break;
    const pos = route.indexOf(best.after) + 1;
    const next = route[pos];
    route.splice(pos, 0, best.c);
    km += best.cost;
    best.used = true;
    // 今回変わったのは1つの区間だけなので、関係する場所だけ計算し直す
    options.forEach((o) => {
      if (o.used) return;
      if (o.after === best.after) {
        const ins = bestInsertion(route, o.c);
        o.cost = ins.cost;
        o.after = route[ins.pos - 1];
        return;
      }
      [[best.after, best.c], [best.c, next]].forEach(([a, b]) => {
        const cost = roadKm(a, o.c) + roadKm(o.c, b) - roadKm(a, b);
        if (cost < o.cost) Object.assign(o, { cost, after: a });
      });
    });
  }
  return route;
}

// 一周の骨組みは動かさず、足した場所だけをもっと良い位置に入れ直す
function settlePlaces(route, fixed) {
  for (let round = 0; round < 3; round++) {
    route.slice(1, -1).filter((p) => !fixed.has(p)).forEach((p) => {
      const old = route.indexOf(p);
      const oldCost = roadKm(route[old - 1], p) + roadKm(p, route[old + 1]) - roadKm(route[old - 1], route[old + 1]);
      route.splice(old, 1);
      const ins = bestInsertion(route, p);
      route.splice(ins.cost < oldCost - 1e-6 ? ins.pos : old, 0, p);
    });
  }
  return route;
}

// 日数が足りないときは、遠回りになる地点（半島の先など）から順に骨組みから外す。
// 一周と呼べなくなる（長さが元の55%より短くなる）まで外しても収まらなければ null を返す
function trimRing(route, keep, info, targetDays, match) {
  const fits = (r) => splitAuto(fillLongLegs([...r], info.maxKm), info.maxKm, info.firstDayShort).length <= targetDays;
  const least = tourKm(route) * 0.55;
  const current = [...route];
  while (!fits(current)) {
    let best = null;
    for (let j = 1; j < current.length - 1; j++) {
      if (keep.includes(current[j])) continue;
      const saved = roadKm(current[j - 1], current[j]) + roadKm(current[j], current[j + 1]) - roadKm(current[j - 1], current[j + 1]);
      const score = saved / (current[j].priority * (match && match(current[j]) ? 2 : 1)); // テーマに合う地点は残しやすくする
      if (!best || score > best.score) best = { j, score };
    }
    if (!best) return null;
    current.splice(best.j, 1);
    if (tourKm(current) < least) return null;
  }
  return current;
}

// 1日では着けないほど遠い区間には、途中で泊まる場所を入れる
function fillLongLegs(route, maxKm) {
  // 関係ない島へ、わざわざ海をわたって寄らないようにする
  const onTheWay = (p, a, b) => !route.includes(p) && !autoAvoid.includes(p) && (p.isle === a.isle || p.isle === b.isle || Boolean(a.isle !== b.isle && p.isle === 'H'));
  for (let j = 1; j < route.length && route.length < 200; j++) {
    const a = route[j - 1];
    const b = route[j];
    const leg = roadKm(a, b);
    if (leg <= maxKm * 1.1) continue;
    const via = PLACES
      .filter((p) => onTheWay(p, a, b))
      .map((p) => ({ p, to: roadKm(a, p), rest: roadKm(p, b) }))
      .filter((v) => v.to >= maxKm * 0.5 && v.to <= maxKm && v.rest < leg)
      .reduce((x, v) => (!x || v.to + v.rest - v.to * 0.2 < x.to + x.rest - x.to * 0.2 ? v : x), null);
    if (via) route.splice(j, 0, via.p);
  }
  // 長めの区間には、ほとんど寄り道にならない場所を入れる（休憩や泊まる場所になり、日ごとに区切りやすくなる）
  for (let j = 1; j < route.length && route.length < 300; j++) {
    const leg = roadKm(route[j - 1], route[j]);
    if (leg <= maxKm * 0.4) continue;
    let best = null;
    PLACES.forEach((p) => {
      if (!onTheWay(p, route[j - 1], route[j])) return;
      const a = roadKm(route[j - 1], p);
      const b = roadKm(p, route[j]);
      if (a + b - leg > leg * 0.06 || Math.min(a, b) < leg * 0.25) return;
      if (!best || a + b < best.km) best = { p, km: a + b };
    });
    if (best) {
      route.splice(j, 0, best.p);
      j--;
    }
  }
  return route;
}

// firstShort：初日だけ、上限を6割にする
function splitAuto(route, capKm, firstShort = false) {
  const days = [[route[0]]];
  let km = 0;
  for (let j = 1; j < route.length; j++) {
    const leg = roadKm(route[j - 1], route[j]);
    const today = days[days.length - 1];
    if (today.length >= 2 && (km + leg > (firstShort && days.length === 1 ? capKm * 0.6 : capKm) || today.length > MAX_STOPS_PER_DAY)) {
      days.push([route[j - 1]]);
      km = 0;
    }
    days[days.length - 1].push(route[j]);
    km += leg;
  }
  return days;
}

// 日数の指定があるときは、その日数に収まる中で、1日の距離がいちばん短くなるように区切る
function splitForDays(route, maxKm, days, firstShort) {
  if (days) {
    for (let cap = 60; cap < maxKm; cap += 10) {
      const result = splitAuto(route, cap, firstShort);
      if (result.length <= days) return result;
    }
  }
  return splitAuto(route, maxKm, firstShort);
}

function finishPlan(theme, route, info) {
  const { maxKm, stayType } = info;
  const days = theme.loopOnly || theme.only ? null : info.days; // 「最短」は、日数に余裕があっても引き延ばさない
  const s = state.settings;
  const dayList = splitForDays(route, maxKm, days, info.firstDayShort);
  let toll = 0;
  let ferry = false;
  for (let j = 1; j < route.length; j++) {
    const c = legCrossing(route[j - 1], route[j]);
    if (c) {
      toll += c.toll;
      ferry = ferry || c.ferry;
    }
  }
  const km = tourKm(route);
  return {
    theme, route, days: dayList, km, toll, ferry,
    longest: Math.max(...dayList.map(tourKm)),
    visited: route.slice(1, -1),
    cost: km * (num(s.fuelPrice) / (efficiency() || 1)) + num(s.foodPerDay) * dayList.length + stayCost(stayType) * (dayList.length - 1) + toll,
  };
}

function buildAutoPlans(info) {
  const { ring, pool, must, start, end, days, maxKm } = info;
  const direct = roadKm(start, end);
  const plans = [];
  // 好みがわかっているときは、それに合うものを先に出す。好みが2つ以上なら、全部を合わせた候補も作る
  const wanted = AUTO_THEMES.filter((t) => info.styles.includes(t.key));
  const matchers = wanted.filter((t) => t.match);
  const themes = [...wanted, ...AUTO_THEMES.filter((t) => !wanted.includes(t))];
  if (matchers.length >= 2) {
    themes.unshift({
      key: 'wish', label: '希望に合わせたプラン', note: `${matchers.map((t) => t.label).join('＋')}`,
      match: (p) => matchers.some((t) => t.match(p)), stretch: 1.25,
    });
  }
  if (info.targetsOnly) {
    themes.unshift({ key: 'only', label: '目的地だけ', note: '寄り道をせず、ミッションの目的地だけを回る', only: true });
  }
  themes.forEach((theme) => {
    if (theme.loopOnly && !ring) return;
    // 自分で登録したスポットは、どの候補にも出てくるようにする
    const matched = theme.match ? pool.filter((p) => p.own || theme.match(p)) : [];
    if (!ring && matched.length < 2 && !theme.only) return;

    let base = ring ? openRing(ring, start, end) : [start, end];
    must.forEach((p) => {
      if (!base.includes(p)) base.splice(bestInsertion(base, p).pos, 0, p);
    });
    // 温泉に入りたい回数だけ、寄り道の少ない温泉を先に入れておく
    const isOnsen = (p) => p.tags.includes('o');
    const missing = info.onsenCount - base.slice(1, -1).filter(isOnsen).length;
    if (missing > 0) addPlaces(base, pool.filter(isOnsen), Infinity, base.length - 2 + missing);
    const keep = info.onsenCount ? [...must, ...base.slice(1, -1).filter(isOnsen)] : must;
    const full = base.length;
    if (ring && days) {
      // 「最短」以外は、名所に寄る余裕を残すため、少し短めの日数に収める
      base = (!theme.loopOnly && trimRing(base, keep, info, Math.floor(days * 0.85), theme.match))
        || trimRing(base, keep, info, days, theme.match) || base;
    }
    const skipped = full - base.length;
    const fixed = new Set(base);
    const make = (limit, maxPlaces) => {
      const route = addPlaces([...base], matched, limit, maxPlaces);
      if (ring) settlePlaces(route, fixed);
      else twoOpt(route);
      return { ...finishPlan(theme, fillLongLegs(route, maxKm), info), skipped };
    };

    let limit;
    let maxPlaces;
    if (days) {
      limit = days * maxKm;
      maxPlaces = Math.max(base.length - 2, days * 4);
    } else if (ring) {
      limit = tourKm(base) * (theme.stretch || 1);
      maxPlaces = 200;
    } else {
      // 日数がおまかせのときは、有名な順に、県の数に合わせた件数を回る
      limit = info.through ? direct * 1.4 : Infinity;
      maxPlaces = Math.max(6, Math.min(24, info.prefCount * 4));
    }
    let plan = make(limit, maxPlaces);
    // 日数に収まらなければ、寄り道を減らして作り直す
    for (let i = 0; days && i < 25 && plan.days.length > days; i++) {
      limit *= 0.96;
      plan = make(limit, maxPlaces);
    }
    if (!plan.visited.length) return;
    const key = plan.route.map((p) => p.name).join('>');
    if (plans.some((q) => q.route.map((p) => p.name).join('>') === key)) return;
    plans.push(plan);
  });
  return plans;
}

// 出発地などの地名を調べて、どの島にあるかをつける
async function resolvePlace(name, near) {
  const place = await geocodeOne(CAPITALS[name.replace(/[県府都]$/, '')] || name, near);
  const nearest = PLACES.reduce((x, p) => (haversineKm([place.lat, place.lng], [p.lat, p.lng]) < haversineKm([place.lat, place.lng], [x.lat, x.lng]) ? p : x));
  return { ...place, isle: nearest.isle, tags: '' };
}

// 決まった書き方として、全部の言葉を読み取れたか（読み取れていれば、AIには聞かない）
function isSimpleTrip(text, trip) {
  return text.length <= 25 && !trip.rest && (trip.regions.length > 0 || trip.end !== '');
}

// AIが読み取った「必ず行きたい場所」を探す。データになければ地名検索で探す
async function findMustPlaces(names, pool, notes) {
  const found = [];
  for (const name of names) {
    const known = PLACE_BY_NAME[name] || (name.length >= 2 && PLACES.find((p) => p.name.includes(name) || name.includes(p.name)));
    if (known) {
      found.push(known);
      continue;
    }
    try {
      const near = pool[0] || null;
      const p = await resolvePlace(name, near);
      // 同じ名前の、遠くの別の場所に決まることがあるので、行き先から離れすぎていたら使わない
      if (pool.length && !pool.some((q) => haversineKm([p.lat, p.lng], [q.lat, q.lng]) < 100)) throw new Error('遠すぎる');
      found.push({ ...p, priority: 5 });
    } catch (e) {
      notes.push(`「${name}」は場所がわからなかったので、入れていません`);
    }
  }
  return [...new Set(found)];
}

async function runAutoPlan() {
  const button = document.getElementById('auto-run');
  const box = document.getElementById('auto-results');
  const text = document.getElementById('auto-text').value.trim();
  if (!text) {
    box.innerHTML = '<p class="note minus">「四国一周」のように、行きたい所を書いてください。</p>';
    return;
  }
  if (/沖縄/.test(text)) {
    box.innerHTML = '<p class="note minus">沖縄はまだ対応していません。</p>';
    return;
  }
  const session = ++autoSession;
  button.disabled = true;
  box.innerHTML = '<p class="note">プランを考えています…</p>';
  try {
    let trip = parseTrip(text);
    if (!isSimpleTrip(text, trip) && canUseAI()) {
      box.innerHTML = '<p class="note">🤖 AIが希望を読み取っています…</p>';
      trip = await askTrip(text);
      if (trip.stay) document.getElementById('auto-stay').value = trip.stay;
      box.innerHTML = '<p class="note">プランを考えています…</p>';
    } else if (text.length > 25) {
      throw new Error('長い文を読み取るには、設定でGeminiのキーを入れてください。キーがないときは「四国一周 5日」のように短く書いてください。');
    }
    const notes = (trip.unsupported || []).map((w) => `「${w}」には、まだ対応していません`);
    const daysInput = Math.round(num(document.getElementById('auto-days').value));
    const days = trip.days || (daysInput > 0 ? daysInput : null);
    const start = await resolvePlace(trip.start || document.getElementById('auto-start').value.trim() || '高松', null);
    const end = trip.end ? await resolvePlace(trip.end, null) : { ...start };

    const single = trip.regions.length === 1 ? trip.regions[0] : '';
    let loop = trip.loop || single === '日本' || single === '本州' || Boolean(RINGS[single] && !REGIONS[single]);
    let ring = loop && single && RINGS[single] ? RINGS[single] : null;
    let pool;
    let through = false;
    let title = trip.regions.join('・');
    const all = placesWithMine(); // 名所データ＋登録したスポット
    const near = (centers, km) => all.filter((p) => centers.some((c) => c.isle === p.isle && haversineKm([c.lat, c.lng], [p.lat, p.lng]) <= km));

    if (trip.regions.length) {
      const prefs = trip.regions.flatMap((r) => REGIONS[r] || (PLACE_DATA[r] ? [r] : []));
      const local = trip.regions.filter((r) => !REGIONS[r] && !PLACE_DATA[r]).flatMap((r) => RINGS[r]);
      pool = all.filter((p) => prefs.includes(p.pref) || local.includes(p));
      if (local.length) pool = [...new Set([...pool, ...near(local, 30)])];
    } else if (trip.rest) {
      const center = await resolvePlace(trip.rest, null);
      pool = near([center], 80);
      title = `${trip.rest}のまわり`;
      if (!pool.length) throw new Error(`「${trip.rest}」の近くの名所のデータがありません。「四国」「東北」のような地域名で試してください。`);
    } else if (trip.end) {
      // 「高松から東京まで」：途中にある名所を回る
      through = true;
      const direct = roadKm(start, end);
      pool = all.filter((p) => roadKm(start, p) + roadKm(p, end) <= direct * 1.3);
      title = `${start.name}から${end.name}まで`;
    } else {
      throw new Error('行き先がわかりませんでした。「四国一周」「東北 5日」「高松から東京まで」のように書いてみてください。');
    }
    if (loop && !ring) loop = false;

    // 行きたくない場所を外す
    const avoid = trip.avoid || [];
    autoAvoid = PLACES.filter((p) => avoid.some((w) => p.pref === w.replace(/[県府都]$/, '') || (w.length >= 2 && p.name.includes(w))));
    pool = pool.filter((p) => !autoAvoid.includes(p) && !(p.own && avoid.some((w) => p.name.includes(w))));
    // 一周の骨組みにある場所を自分でも登録しているときは、二重に入れない
    if (ring) pool = pool.filter((p) => !(p.own && ring.includes(p.same)));
    if (ring) ring = ring.filter((p) => !autoAvoid.includes(p));

    // 「必ず行く」にしたスポットが近くにあれば、どの候補にも入れる
    const must = state.spots.filter((p) => p.must).map((p) => {
      const close = pool.find((q) => haversineKm([p.lat, p.lng], [q.lat, q.lng]) < 60);
      return close ? { name: p.name, lat: p.lat, lng: p.lng, isle: close.isle, priority: 5, tags: spotTags(p), own: '📌' } : null;
    }).filter(Boolean);
    const ownNames = [...state.spots, ...state.missions.flatMap((m) => m.targets)].map((s) => s.name).filter((n) => !PLACE_BY_NAME[n]); // AIには送らない名前
    must.push(...await findMustPlaces(trip.mustVisit || [], pool, notes));
    must.forEach((m) => { pool = pool.filter((p) => haversineKm([m.lat, m.lng], [p.lat, p.lng]) > 1); });

    autoInfo = {
      ring, pool, must, start, end, days, through, notes,
      byAI: Boolean(trip.byAI),
      styles: trip.styles || [],
      onsenCount: trip.onsenCount || 0,
      firstDayShort: Boolean(trip.firstDayShort),
      mustNames: must.map((p) => p.name),
      avoid,
      saved: matchingPlans(pool, days).map((p) => p.id),
      budget: trip.budget || num(state.settings.budget),
      title: `${title}${loop ? '一周' : ''}`,
      prefCount: new Set(pool.map((p) => p.pref)).size,
      maxKm: trip.maxKm || num(state.settings.maxKmPerDay) || 250,
      stayType: document.getElementById('auto-stay').value,
    };
    await sleep(20); // 「考えています」を表示してから計算する
    autoPlans = buildAutoPlans(autoInfo);
    if (!autoPlans.length) {
      if (!days) throw new Error('プランを作れませんでした。別の書き方で試してください。');
      const reach = Math.min(...pool.map((p) => roadKm(start, p) + roadKm(p, end)));
      throw new Error(`${days}日では回れませんでした。${start.name}からだと、行って帰るだけで約${Math.round(reach).toLocaleString('ja-JP')}km（1日${autoInfo.maxKm}kmで約${Math.ceil(reach / autoInfo.maxKm)}日）かかります。日数を増やすか、出発地を現地の町（例：仙台）にしてください。`);
    }
    if (session !== autoSession) return;
    renderAutoPlans();
    if (trip.byAI) commentPlans(text, ownNames, session);
  } catch (e) {
    autoPlans = [];
    box.innerHTML = `<p class="note minus">${escapeHtml(e.message)}</p>`;
  } finally {
    button.disabled = false;
  }
}

// ミッションの目的地を全部回るプランの候補を出す（missions.js から呼ばれる）
async function planFromTargets(title, targets) {
  const box = document.getElementById('auto-results');
  location.hash = '#plan';
  box.innerHTML = '<p class="note">プランを考えています…</p>';
  setTimeout(() => box.scrollIntoView({ behavior: 'smooth' }), 100);
  const session = ++autoSession;
  try {
    const all = placesWithMine();
    autoAvoid = [];
    const must = targets.map((t) => {
      const nearest = PLACES.reduce((x, p) => (haversineKm([t.lat, t.lng], [p.lat, p.lng]) < haversineKm([t.lat, t.lng], [x.lat, x.lng]) ? p : x));
      return { name: t.name, lat: t.lat, lng: t.lng, isle: nearest.isle, pref: nearest.pref, priority: 5, tags: spotTags(t), own: '🎯' };
    });
    const pool = all.filter((p) => must.every((m) => haversineKm([m.lat, m.lng], [p.lat, p.lng]) > 1)
      && must.some((m) => m.isle === p.isle && haversineKm([m.lat, m.lng], [p.lat, p.lng]) < 50));
    const start = await resolvePlace(document.getElementById('auto-start').value.trim() || '高松', null);
    if (session !== autoSession) return;
    const daysInput = Math.round(num(document.getElementById('auto-days').value));
    autoInfo = {
      ring: null, pool, must, start, end: { ...start }, days: daysInput > 0 ? daysInput : null, through: false, notes: [],
      styles: [], onsenCount: 0, firstDayShort: false, mustNames: [], avoid: [], saved: [], targetsOnly: true,
      budget: num(state.settings.budget), title: `ミッション「${title}」`,
      prefCount: new Set(must.map((p) => p.pref)).size,
      maxKm: num(state.settings.maxKmPerDay) || 250,
      stayType: document.getElementById('auto-stay').value,
    };
    await sleep(20);
    autoPlans = buildAutoPlans(autoInfo);
    renderAutoPlans();
  } catch (e) {
    autoPlans = [];
    box.innerHTML = `<p class="note minus">${escapeHtml(e.message)}</p>`;
  }
}

// ----- 表示 -----

// 候補を見せたあとで、AIのコメントを足す。失敗しても、プランはそのまま使える
async function commentPlans(text, ownNames, session) {
  autoInfo.aiStatus = '🤖 AIが候補を比べています…';
  renderAutoPlans();
  try {
    const plans = [...autoPlans];
    const { best, comments } = await askComments(text, plans, ownNames);
    if (session !== autoSession) return;
    // 待っている間に場所を外したり逆回りにしたりした候補には、古いコメントを付けない
    plans.forEach((p, i) => {
      if (autoPlans[i] === p) autoPlans[i] = { ...p, comment: comments[i], best: i === best };
    });
    autoInfo.aiStatus = '';
  } catch (e) {
    if (session !== autoSession) return;
    autoInfo.aiStatus = `AIのコメントは出せませんでした（${e.message}）。プランはそのまま使えます。`;
  }
  const open = [...document.querySelectorAll('#auto-results details')].findIndex((d) => d.open);
  renderAutoPlans(open);
}

// 実際にプラン作りに使った条件を並べる
function conditionText() {
  const i = autoInfo;
  const styles = AUTO_THEMES.filter((t) => i.styles.includes(t.key)).map((t) => t.label);
  return [
    styles.length ? `好み：${styles.join('・')}` : '',
    i.onsenCount ? `温泉${i.onsenCount}か所以上` : '',
    i.firstDayShort ? '初日は短め' : '',
    i.mustNames.length ? `必ず行く：${i.mustNames.join('、')}` : '',
    i.avoid.length ? `行かない：${i.avoid.join('、')}` : '',
    i.budget !== num(state.settings.budget) ? `予算${yen(i.budget)}` : '',
  ].filter(Boolean).join(' / ');
}

// ルートの形の小さな図（北が上）
function planShape(route) {
  const lat0 = route.reduce((sum, p) => sum + p.lat, 0) / route.length;
  const pts = route.map((p) => [p.lng * Math.cos((lat0 * Math.PI) / 180), -p.lat]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const size = Math.max(Math.max(...xs) - minX, Math.max(...ys) - minY) || 1;
  const xy = pts.map(([x, y]) => [6 + ((x - minX) / size) * 88, 6 + ((y - minY) / size) * 88].map((v) => v.toFixed(1)));
  return `<svg class="plan-shape" viewBox="0 0 100 100" role="img" aria-label="ルートの形">
    <polyline points="${xy.map((p) => p.join(',')).join(' ')}"/>
    <circle cx="${xy[0][0]}" cy="${xy[0][1]}" r="4"/></svg>`;
}

// 自分で登録したスポットには📌、ミッションの目的地には🎯を付ける
function stopLabel(p) {
  return `${p.own || ''}${escapeHtml(p.name)}`;
}

function renderAutoPlans(openIndex = -1) {
  const { title, days, start, end, maxKm } = autoInfo;
  const { budget } = autoInfo;
  const conditions = conditionText();
  document.getElementById('auto-results').innerHTML = `
    <p class="note"><b>${escapeHtml(title)}</b>：${escapeHtml(start.name)}発・${escapeHtml(end.name)}着、${days ? `${days}日以内` : '日数はおまかせ'}、1日${maxKm}kmまで。
      距離と費用は概算です。
      ${conditions ? `<br>${autoInfo.byAI ? '🤖 読み取った希望' : '条件'}：${escapeHtml(conditions)}` : ''}
      ${autoInfo.notes.map((n) => `<br><b class="minus">${escapeHtml(n)}</b>`).join('')}
      ${autoInfo.aiStatus ? `<br>${escapeHtml(autoInfo.aiStatus)}` : ''}</p>
    ${state.plans.filter((p) => autoInfo.saved.includes(p.id)).map((p) => {
    const st = planStats(p);
    return `<div class="plan-card mine"><b>📁 ${escapeHtml(p.name)}</b> <span class="badge">マイプラン</span>
        <div class="plan-stats"><b>${st.days}日</b><b>${Math.round(st.km).toLocaleString('ja-JP')}km</b><b>${yen(st.cost)}</b></div>
        <div class="buttons"><button type="button" data-auto-saved="${escapeHtml(p.id)}">このプランを使う</button></div></div>`;
  }).join('')}
    ${autoPlans.map((p, i) => `
      <div class="plan-card">
        <div class="plan-top">${planShape(p.route)}
          <div><b>${p.theme.label}</b>${p.best ? ' <span class="badge">AIのおすすめ</span>' : ''}<p class="note">${p.theme.note}</p>
            <div class="plan-stats"><b>${p.days.length}日</b><b>${Math.round(p.km).toLocaleString('ja-JP')}km</b><b>${yen(p.cost)}</b></div></div></div>
        ${p.comment ? `<p class="ai-comment">🤖 ${escapeHtml(p.comment)}</p>` : ''}
        <p class="note">おもな場所：${[...p.visited].sort((a, b) => Number(Boolean(b.own)) - Number(Boolean(a.own)) || b.priority - a.priority).slice(0, 6).map(stopLabel).join('、')}${p.visited.length > 6 ? ` ほか${p.visited.length - 6}か所` : ''}
          ${days && p.days.length > days ? `<br><b class="minus">${days}日には収まりません。このルートだと${p.days.length}日かかります。</b>` : ''}
          ${p.skipped ? `<br>日数に合わせて、一周の途中の${p.skipped}か所を省いて近道しています。` : ''}
          ${p.longest > maxKm * 1.1 ? `<br><b class="minus">いちばん長い日は約${Math.round(p.longest)}kmあります。</b>` : ''}
          ${p.cost > budget ? `<br><b class="minus">予算を約${yen(p.cost - budget)}超えます。</b>` : ''}
          ${p.toll ? `<br>橋の高速代 約${yen(p.toll)}を含みます（見込み）。` : ''}
          ${p.ferry ? '<br>フェリーに乗ります。<b>運賃は費用に入っていません。</b>' : ''}</p>
        <details${i === openIndex ? ' open' : ''}><summary>日ごとの内容を見る・場所を外す</summary>
          <ol class="plan-days">${p.days.map((d) => `<li>${d.map((x, j) => {
    const r = p.route.indexOf(x);
    const removable = j > 0 && r > 0 && r < p.route.length - 1;
    return removable ? `<button type="button" class="stop-chip" data-auto-remove="${i},${r}" aria-label="${escapeHtml(x.name)}を外す">${stopLabel(x)} ×</button>` : stopLabel(x);
  }).join(' → ')} <small>（約${Math.round(tourKm(d))}km）</small></li>`).join('')}</ol></details>
        <div class="buttons">
          <button type="button" data-auto-apply="${i}">このプランにする</button>
          <button type="button" class="small" data-auto-reverse="${i}">逆回りにする</button>
          <button type="button" class="small" data-auto-save="${i}">💾 保存だけする</button>
        </div>
      </div>`).join('')}`;
}

function handleAutoClick(e) {
  const { autoApply, autoReverse, autoRemove, autoSave, autoSaved } = e.target.dataset;
  if (autoSaved) usePlan(autoSaved);
  if (autoSave !== undefined) {
    const plan = autoPlans[Number(autoSave)];
    const name = prompt('プランの名前', `${autoInfo.title}・${plan.theme.label}`);
    if (name) storePlan(name, autoPlanDays(plan));
  }
  if (autoApply !== undefined) applyAutoPlan(autoPlans[Number(autoApply)]);
  if (autoReverse !== undefined) {
    const i = Number(autoReverse);
    const r = autoPlans[i].route;
    // 出発地と到着地はそのままで、間の順番だけを逆にする
    autoPlans[i] = { skipped: autoPlans[i].skipped, ...finishPlan(autoPlans[i].theme, [r[0], ...r.slice(1, -1).reverse(), r[r.length - 1]], autoInfo) };
    renderAutoPlans(i);
  }
  if (autoRemove !== undefined) {
    const [i, r] = autoRemove.split(',').map(Number);
    if (autoPlans[i].route.length <= 3) {
      toast('これ以上は外せません');
      return;
    }
    autoPlans[i] = { skipped: autoPlans[i].skipped, ...finishPlan(autoPlans[i].theme, autoPlans[i].route.filter((_, k) => k !== r), autoInfo) };
    renderAutoPlans(i);
  }
}

// 候補を、日程のデータにする
function autoPlanDays(plan) {
  const days = planToDays(plan.days, autoInfo.stayType, roadKm(autoInfo.start, autoInfo.end) < 1);
  days.forEach((day, i) => {
    // 橋を渡る日は高速代を入れる（入れないと、橋を通らないルートで計算されてしまう）
    const points = plan.days[i];
    for (let j = 1; j < points.length; j++) {
      const c = legCrossing(points[j - 1], points[j]);
      if (c) day.toll += c.toll;
    }
  });
  return days;
}

function applyAutoPlan(plan) {
  if (!confirm(`「${autoInfo.title}・${plan.theme.label}」で、今の日程（${state.days.length}日分）を置き換えますか？`)) return;
  const beforeDays = state.days;
  const beforeFerries = state.settings.allowFerries;

  keepCurrentDays();
  state.days = autoPlanDays(plan);
  if (plan.ferry) state.settings.allowFerries = true;
  save();
  renderAll();
  showWholeRoute();
  toast(`日程を${state.days.length}日分作りました。${plan.ferry ? 'フェリーに乗るので、設定の「フェリーも使う」をオンにしました。' : ''}`, [
    { label: '道のりを計算', onClick: () => { location.hash = '#map'; calcAllRoutes(); } },
    { label: 'ミッションも作る', onClick: () => createMissionFromPlaces(`${autoInfo.title}・${plan.theme.label}`, plan.visited) },
    {
      label: '元に戻す',
      onClick: () => {
        state.days = beforeDays;
        state.settings.allowFerries = beforeFerries;
        save();
        renderAll();
      },
    },
  ], 20000);
  document.getElementById('days').scrollIntoView({ behavior: 'smooth' });
}

function initAutoPlan() {
  document.getElementById('auto-stay').innerHTML = document.getElementById('plan-stay').innerHTML;
  document.getElementById('auto-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runAutoPlan();
  });
  // 文字を変換しているときのEnterでは始めない
  document.getElementById('auto-text').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    runAutoPlan();
  });
  document.getElementById('auto-examples').addEventListener('click', (e) => {
    if (!e.target.dataset.trip) return;
    document.getElementById('auto-text').value = e.target.dataset.trip;
    runAutoPlan();
  });
  document.getElementById('auto-results').addEventListener('click', handleAutoClick);
}
