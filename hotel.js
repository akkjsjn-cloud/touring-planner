'use strict';

// ===== 宿の料金検索 =====
// 日程の宿を「ホテル」にすると、その日のゴールの近くの空室と料金を楽天トラベルから自動で探す。
// キャンプ場とネカフェは料金を調べられる共通のAPIがないので、公式サイトを開いて自分で入れる。

const RAKUTEN_KEY = 'touring-planner-rakuten';
const RAKUTEN_URL = 'https://openapi.rakuten.co.jp/engine/api/Travel/VacantHotelSearch/20170426';
const HOTEL_RADIUS_KM = 3; // APIで指定できる最大

// 日ごとの検索結果。{ status, message, hotels }（画面を閉じると消える。料金は変わるので保存しない）
const hotelResults = new WeakMap();

function rakutenSettings() {
  try {
    return { appId: '', accessKey: '', ...JSON.parse(localStorage.getItem(RAKUTEN_KEY) || '{}') };
  } catch (e) {
    return { appId: '', accessKey: '' };
  }
}

function safeUrl(url) {
  return /^https?:\/\//i.test(url || '') ? url : null;
}

// ----- 楽天への問い合わせ -----

// scriptタグで読み込む方法（JSONP）。ブラウザの制限で fetch が使えないときの予備
function jsonp(url, errorMessage) {
  return new Promise((resolve, reject) => {
    const name = `rakutenCallback${uid()}`;
    const s = document.createElement('script');
    const finish = (fn, value) => {
      clearTimeout(timer);
      window[name] = () => {}; // 遅れて届いた結果は捨てる
      s.remove();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('検索が時間切れになりました。電波の状態を確認してください')), 15000);
    window[name] = (data) => finish(resolve, data);
    s.onerror = () => finish(reject, new Error(errorMessage));
    s.referrerPolicy = 'no-referrer-when-downgrade';
    s.src = `${url}&callback=${name}`;
    document.head.appendChild(s);
  });
}

async function rakutenRequest(params) {
  const { appId, accessKey } = rakutenSettings();
  const url = `${RAKUTEN_URL}?${new URLSearchParams({ applicationId: appId, accessKey, format: 'json', ...params })}`;
  let res;
  try {
    // 楽天は、登録したサイトからの問い合わせかを確認するので、ページのURLも送る
    res = await fetch(url, { referrerPolicy: 'no-referrer-when-downgrade' });
  } catch (e) {
    return jsonp(url, '宿を検索できませんでした。条件に合う空室がないか、アプリIDや許可したサイトの設定が違う可能性があります');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 404) return { hotels: [] }; // 条件に合う空室なし
  if (res.status === 429) throw new Error('検索の回数が多すぎます。少し待ってから試してください');
  if (!res.ok) {
    const detail = data.error_description || (data.errors && data.errors.errorMessage) || data.error || '';
    throw new Error(`宿の検索に失敗しました（${res.status}${detail ? `：${detail}` : ''}）`);
  }
  return data;
}

// 結果から、宿ごとにいちばん安いプランを取り出す
function parseHotels(data) {
  return (data.hotels || []).map((h) => {
    const parts = Array.isArray(h) ? h : h.hotel || [];
    const basic = (parts.find((x) => x.hotelBasicInfo) || {}).hotelBasicInfo;
    if (!basic) return null;
    let best = null;
    parts.filter((x) => x.roomInfo).forEach((x) => {
      const room = (x.roomInfo.find((r) => r.roomBasicInfo) || {}).roomBasicInfo || {};
      const charge = (x.roomInfo.find((r) => r.dailyCharge) || {}).dailyCharge;
      const price = charge ? num(charge.total) : 0;
      if (price > 0 && (!best || price < best.price)) best = { price, plan: room.planName || room.roomName || '', url: room.reserveUrl };
    });
    if (!best) return null;
    return {
      name: basic.hotelName,
      lat: num(basic.latitude),
      lng: num(basic.longitude),
      review: num(basic.reviewAverage),
      price: best.price,
      plan: best.plan,
      url: safeUrl(best.url) || safeUrl(basic.hotelInformationUrl),
    };
  }).filter(Boolean).sort((a, b) => a.price - b.price);
}

async function searchHotels(i) {
  const day = state.days[i];
  const show = (result) => {
    hotelResults.set(day, result);
    renderHotelBoxes();
  };
  const s = rakutenSettings();
  if (!s.appId || !s.accessKey) return show({ message: '設定の「宿の料金検索」に、楽天のアプリIDとアクセスキーを入れると、料金を自動で調べます。' });
  const date = dateOfDay(i);
  if (!date) return show({ message: '料金は日によって変わるので、先に設定で出発日を入れてください。' });
  if (!day.points || !day.points.length) return show({ message: '先に地図の「地名から距離を計算」を押してください。' });
  const today = localDate(Date.now());
  if (date < today) return show({ message: 'この日はもう過ぎています。' });

  show({ message: '空室と料金を調べています…' });
  const [lat, lng] = day.points[day.points.length - 1].pos;
  try {
    const hotels = parseHotels(await rakutenRequest({
      checkinDate: date,
      checkoutDate: dateOfDay(i + 1),
      latitude: lat.toFixed(6),
      longitude: lng.toFixed(6),
      datumType: '1', // 緯度・経度（世界測地系）
      searchRadius: String(HOTEL_RADIUS_KM),
      adultNum: '1',
      sort: '+roomCharge',
      hits: '30',
    }));
    show(hotels.length
      ? { hotels }
      : { message: `ゴールから${HOTEL_RADIUS_KM}km以内に空室が見つかりませんでした。何か月も先の日は、まだ予約が始まっていないこともあります。` });
  } catch (e) {
    show({ message: e.message, error: true });
  }
  return undefined;
}

// ----- 表示 -----

function hotelBoxHtml(day, i) {
  const chosen = day.stayName ? `<p class="note">🏨 選んだ宿：<b>${escapeHtml(day.stayName)}</b></p>` : '';
  if (day.stay !== 'ホテル') return chosen;
  const r = hotelResults.get(day);
  let body = '';
  if (r && r.message) body = `<p class="note${r.error ? ' minus' : ''}">${escapeHtml(r.message)}</p>`;
  if (r && r.hotels) {
    body = `${r.hotels.slice(0, 8).map((h, k) => `
      <div class="expense-row">
        <span class="exp-main"><b>${escapeHtml(h.name)}</b>${h.review ? ` ★${h.review}` : ''}<br>
          <small>${escapeHtml(h.plan).slice(0, 40)}</small>
          ${h.url ? `<br><a href="${escapeHtml(h.url)}" target="_blank" rel="noopener">楽天トラベルで見る</a>` : ''}</span>
        <b>${yen(h.price)}</b>
        <button type="button" class="small" data-hotel="${i}:${k}">選ぶ</button>
      </div>`).join('')}
      <p class="note">大人1人・1泊のいちばん安いプラン。予約の前に、楽天トラベルで最新の料金を確認してください。<br>
        <a href="https://developers.rakuten.com/" target="_blank" rel="noopener">Supported by Rakuten Developers</a></p>`;
  }
  return `${chosen}<div class="buttons"><button type="button" class="small" data-hotel-search="${i}">🏨 空室と料金を調べる</button></div>${body}`;
}

function renderHotelBoxes() {
  state.days.forEach((day, i) => {
    const box = document.getElementById(`hotel-${i}`);
    if (box) box.innerHTML = hotelBoxHtml(day, i);
  });
}

// 宿を決めて、宿代に入れる
function chooseStay(i, name, price, stayType) {
  const day = state.days[i];
  if (!day) return;
  day.stay = stayType;
  day.stayName = name;
  day.stayPrice = price === null ? '' : price;
  save();
  renderDays();
  updateTotals();
}

// キャンプ場・ネカフェのポップアップに出す、料金の手がかり
function stayPriceHtml(p, index) {
  if (p.category !== 'camp' && p.category !== 'netcafe') return '';
  const site = safeUrl(p.tags.website) || safeUrl(p.tags['contact:website'])
    || `https://www.google.com/search?q=${encodeURIComponent(`${p.name} 料金`)}`;
  const free = p.tags.fee === 'no' ? '無料（地図の情報）' : '';
  const charge = p.tags.charge ? `${escapeHtml(p.tags.charge)}（地図の情報）` : free;
  return `${charge ? `<br>料金：${charge}` : ''}
    <br><a href="${escapeHtml(site)}" target="_blank" rel="noopener">料金を確認する</a>
    ${stayTargetDay !== null ? `<br><button type="button" class="small" data-choose-stay="${index}">${stayTargetDay + 1}日目の宿にする</button>` : ''}`;
}

function chooseStayFromPoi(index) {
  const p = lastPoiResults[index];
  if (!p || stayTargetDay === null) return;
  const type = p.category === 'camp' ? 'キャンプ' : 'ネカフェ';
  const value = prompt(`${p.name}の料金（円）。空欄なら標準の金額を使います`, '');
  if (value === null) return;
  chooseStay(stayTargetDay, p.name, value.trim() === '' ? null : num(value), type);
  toast(`${stayTargetDay + 1}日目の宿を「${p.name}」にしました`);
}

function initHotel() {
  const appId = document.getElementById('rakuten-app-id');
  const accessKey = document.getElementById('rakuten-access-key');
  const s = rakutenSettings();
  appId.value = s.appId;
  accessKey.value = s.accessKey;
  const store = () => {
    try {
      localStorage.setItem(RAKUTEN_KEY, JSON.stringify({ appId: appId.value.trim(), accessKey: accessKey.value.trim() }));
    } catch (e) {
      console.warn(e);
    }
  };
  appId.addEventListener('change', store);
  accessKey.addEventListener('change', store);

  const days = document.getElementById('days');
  days.addEventListener('change', (e) => {
    if (e.target.dataset.field !== 'stay') return;
    const i = Number(e.target.dataset.index);
    const day = state.days[i];
    // 前に選んだ宿の名前と料金は、宿のタイプを変えたら使えないので消す
    if (day.stayName) {
      day.stayName = '';
      day.stayPrice = '';
      e.target.closest('.card').querySelector('[data-field="stayPrice"]').value = '';
      save();
      updateTotals();
    }
    renderHotelBoxes();
    if (day.stay === 'ホテル') searchHotels(i); // ホテルを選んだら自動で調べる
  });
  days.addEventListener('click', (e) => {
    const { hotel, hotelSearch } = e.target.dataset;
    if (hotelSearch !== undefined) searchHotels(Number(hotelSearch));
    if (hotel !== undefined) {
      const [i, k] = hotel.split(':').map(Number);
      const h = hotelResults.get(state.days[i]).hotels[k];
      chooseStay(i, h.name, h.price, 'ホテル');
      toast(`${i + 1}日目の宿代を${yen(h.price)}にしました（予約はまだです）`);
    }
  });
  renderHotelBoxes();
}
