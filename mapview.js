'use strict';

// ===== 地図の切り替え口（アダプター） =====
// 地図は「OpenStreetMap（Leaflet）」と「Googleマップ」のどちらでも動くようにする。
// ほかのファイルは L.〇〇 や google.maps.〇〇 を直接使わず、ここの MV.〇〇 だけを使う。
// こうしておくと、地図のサービスを変えてもこのファイルだけ直せば済む。
//
// 位置はすべて [緯度, 経度] の配列で受け渡す。

const GOOGLE_SETTINGS_KEY = 'touring-planner-google';

// Googleマップの設定（APIキーなど）。この端末だけに保存する
function loadGoogleSettings() {
  try {
    return { use: false, key: '', mapId: '', ...JSON.parse(localStorage.getItem(GOOGLE_SETTINGS_KEY) || '{}') };
  } catch (e) {
    return { use: false, key: '', mapId: '' };
  }
}

function saveGoogleSettings(value) {
  try {
    localStorage.setItem(GOOGLE_SETTINGS_KEY, JSON.stringify(value));
  } catch (e) {
    console.warn(e);
  }
}

// ----- 最後に見ていた場所 -----
// 開き直したときに、同じ場所から始められるように覚えておく（この端末だけ）

const LAST_VIEW_KEY = 'touring-planner-view'; // { pos, zoom }

function loadLastView() {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_VIEW_KEY) || 'null');
    return v && Number.isFinite(v.pos[0]) && Number.isFinite(v.pos[1]) && Number.isFinite(v.zoom) ? v : null;
  } catch (e) {
    return null;
  }
}

function saveLastView(pos, zoom) {
  try {
    localStorage.setItem(LAST_VIEW_KEY, JSON.stringify({ pos: pos.map((v) => Number(v.toFixed(5))), zoom }));
  } catch (e) { /* 覚えられなくても困らない */ }
}

// ----- 共通のレイヤー（地図上の「グループ」） -----
// 中身（マーカーや線）の追加・全部消す・範囲の計算は、どちらの地図でも同じ

function makeLayer() {
  const items = [];
  return {
    items,
    add(item) {
      items.push(item);
      return item;
    },
    clear() {
      items.forEach((it) => it.remove());
      items.length = 0;
    },
    isEmpty() {
      return items.length === 0;
    },
    points() {
      return items.flatMap((it) => it.points());
    },
  };
}

// ----- OpenStreetMap（Leaflet） -----

function leafletProvider(containerId) {
  const map = L.map(containerId, { minZoom: 5, maxZoom: 18 }).setView([36.2, 138.25], 5);
  // OpenStreetMapの絵には、海の上に領海や県境の線が描かれていて、広く見るとじゃまになる。
  // 設定で選ぶと、広く見るときだけ、その線がない国土地理院の地図を使う
  const gsi = L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', {
    minZoom: 5,
    maxZoom: 10,
    attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">地理院タイル</a>'
      + '（Shoreline data is derived from: United States. National Imagery and Mapping Agency. "Vector Map Level 0 (VMAP0)."）',
  });
  const osm = (minZoom) => L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    minZoom,
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
      + ' | ルート: &copy; openrouteservice.org by HeiGIT',
  });
  const osmAll = osm(5);
  const osmNear = osm(11); // 国土地理院の地図と組み合わせるとき用
  let shown = [];
  function updateBaseMap() {
    const next = state.settings.gsiWide ? [gsi, osmNear] : [osmAll];
    if (next[0] === shown[0]) return;
    shown.forEach((t) => t.remove());
    next.forEach((t) => t.addTo(map));
    shown = next;
  }
  updateBaseMap();

  function bindPopup(layer, opts) {
    if (!opts.popup) return;
    layer.bindPopup(typeof opts.popup === 'function' ? '読み込み中…' : opts.popup);
    layer.on('popupopen', async (e) => {
      if (typeof opts.popup === 'function') layer.setPopupContent(await opts.popup());
      if (opts.onPopupOpen) opts.onPopupOpen(e.popup.getElement());
    });
  }

  return {
    name: 'leaflet',
    marker(pos, opts) {
      const [w, h] = opts.size || [28, 28];
      const icon = () => L.divIcon({
        className: opts.className || '',
        html: opts.html,
        iconSize: [w, h],
        iconAnchor: [w / 2, h / 2],
      });
      const m = L.marker(pos, { icon: icon(), zIndexOffset: opts.zIndex || 0 }).addTo(map);
      bindPopup(m, opts);
      let current = pos;
      return {
        setPos(p) { current = p; m.setLatLng(p); },
        setHtml(html) { opts.html = html; m.setIcon(icon()); },
        remove() { m.remove(); },
        points() { return [current]; },
      };
    },
    line(latlngs, opts) {
      const pts = latlngs.slice();
      const l = L.polyline(pts, {
        color: opts.color,
        weight: opts.weight || 4,
        opacity: opts.opacity ?? 0.85,
        dashArray: opts.dash ? '6 6' : null,
      }).addTo(map);
      bindPopup(l, opts);
      return {
        addPoint(p) { pts.push(p); l.addLatLng(p); },
        remove() { l.remove(); },
        points() { return pts; },
      };
    },
    fit(points, padding) {
      if (points.length) map.fitBounds(L.latLngBounds(points), { padding: [padding, padding] });
    },
    setView(pos, zoom) { map.setView(pos, zoom); },
    getCenter() { const c = map.getCenter(); return [c.lat, c.lng]; },
    getZoom() { return map.getZoom(); },
    pixelToPos(x, y) { const p = map.containerPointToLatLng([x, y]); return [p.lat, p.lng]; },
    onClick(fn) { map.on('click', (e) => fn(e.latlng.lat, e.latlng.lng)); },
    onUserDrag(fn) { map.on('dragstart', fn); },
    onViewChange(fn) { map.on('moveend', fn); },
    setInteraction(enabled) {
      ['dragging', 'touchZoom', 'doubleClickZoom', 'scrollWheelZoom', 'boxZoom', 'keyboard'].forEach((h) => {
        if (map[h]) map[h][enabled ? 'enable' : 'disable']();
      });
    },
    resize() { map.invalidateSize(); },
    updateBaseMap,
  };
}

// ----- Googleマップ -----

// Googleマップのプログラムを読み込む
function loadGoogleMaps(key) {
  return new Promise((resolve, reject) => {
    if (window.google && window.google.maps && window.google.maps.Map) {
      resolve();
      return;
    }
    window.onGoogleMapsLoaded = () => resolve();
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}`
      + '&v=weekly&language=ja&region=JP&libraries=marker&loading=async&callback=onGoogleMapsLoaded';
    s.async = true;
    s.onerror = () => reject(new Error('Googleマップを読み込めませんでした'));
    // APIキーが正しくないときは、Googleがこの関数を呼ぶ
    window.gm_authFailure = () => {
      toast('GoogleマップのAPIキーが使えません。キーの制限や、APIの有効化を確認してください。', [], 15000);
    };
    document.head.appendChild(s);
  });
}

function googleProvider(containerId, settings) {
  const g = window.google.maps;
  const map = new g.Map(document.getElementById(containerId), {
    center: { lat: 36.2, lng: 138.25 },
    zoom: 5,
    mapId: settings.mapId || 'DEMO_MAP_ID',
    gestureHandling: 'greedy',
    clickableIcons: false,
    streetViewControl: false,
    mapTypeControl: false,
    fullscreenControl: false,
  });
  const info = new g.InfoWindow();
  const ll = ([lat, lng]) => ({ lat, lng });
  let overlay = null; // なぞる機能で使う

  // ポップアップ（InfoWindow）を開く
  async function openPopup(opts, anchorOrPos) {
    const el = document.createElement('div');
    el.className = 'gm-popup';
    el.innerHTML = typeof opts.popup === 'function' ? '読み込み中…' : opts.popup;
    info.setContent(el);
    if (anchorOrPos.position !== undefined) info.open({ map, anchor: anchorOrPos });
    else {
      info.setPosition(anchorOrPos);
      info.open({ map });
    }
    if (typeof opts.popup === 'function') el.innerHTML = await opts.popup();
    if (opts.onPopupOpen) opts.onPopupOpen(el);
  }

  return {
    name: 'google',
    marker(pos, opts) {
      const content = document.createElement('div');
      content.className = `gm-marker ${opts.className || ''}`;
      content.innerHTML = opts.html;
      const [w, h] = opts.size || [28, 28];
      content.style.width = `${w}px`;
      content.style.height = `${h}px`;
      const m = new g.marker.AdvancedMarkerElement({
        map,
        position: ll(pos),
        content,
        zIndex: opts.zIndex || 0,
        gmpClickable: Boolean(opts.popup),
      });
      if (opts.popup) m.addListener('click', () => openPopup(opts, m));
      let current = pos;
      return {
        setPos(p) { current = p; m.position = ll(p); },
        setHtml(html) { content.innerHTML = html; },
        remove() { m.map = null; },
        points() { return [current]; },
      };
    },
    line(latlngs, opts) {
      const pts = latlngs.slice();
      const weight = opts.weight || 4;
      const opacity = opts.opacity ?? 0.85;
      const l = new g.Polyline({
        map,
        path: pts.map(ll),
        strokeColor: opts.color,
        strokeWeight: weight,
        strokeOpacity: opts.dash ? 0 : opacity,
        // 点線は、短い線を繰り返し描いて表現する
        icons: opts.dash ? [{
          icon: { path: 'M 0,-1 0,1', strokeOpacity: opacity, strokeColor: opts.color, scale: weight / 2 + 1 },
          offset: '0',
          repeat: '12px',
        }] : [],
      });
      if (opts.popup) l.addListener('click', (e) => openPopup(opts, e.latLng));
      return {
        addPoint(p) { pts.push(p); l.getPath().push(new g.LatLng(p[0], p[1])); },
        remove() { l.setMap(null); },
        points() { return pts; },
      };
    },
    fit(points, padding) {
      if (!points.length) return;
      const b = new g.LatLngBounds();
      points.forEach((p) => b.extend(ll(p)));
      map.fitBounds(b, padding);
    },
    setView(pos, zoom) {
      map.setCenter(ll(pos));
      if (zoom != null) map.setZoom(zoom);
    },
    getCenter() { const c = map.getCenter(); return [c.lat(), c.lng()]; },
    getZoom() { return map.getZoom(); },
    // 画面の位置から緯度・経度を出すには、地図に重ねた透明なレイヤー（OverlayView）が必要
    prepareDraw() {
      if (overlay) return;
      overlay = new g.OverlayView();
      overlay.onAdd = () => {};
      overlay.draw = () => {};
      overlay.onRemove = () => {};
      overlay.setMap(map);
    },
    pixelToPos(x, y) {
      const projection = overlay && overlay.getProjection();
      const p = projection && projection.fromContainerPixelToLatLng(new g.Point(x, y));
      return p ? [p.lat(), p.lng()] : null;
    },
    onClick(fn) { map.addListener('click', (e) => fn(e.latLng.lat(), e.latLng.lng())); },
    onUserDrag(fn) { map.addListener('dragstart', fn); },
    onViewChange(fn) { map.addListener('idle', fn); },
    setInteraction(enabled) {
      map.setOptions({ gestureHandling: enabled ? 'greedy' : 'none', keyboardShortcuts: enabled });
    },
    updateBaseMap() { /* Googleマップでは何もしない */ },
    resize() { /* Googleマップは自動で大きさを合わせる */ },
  };
}

// ----- 外から使う窓口 -----

const MV = {
  provider: null,
  ready: false,
  google: loadGoogleSettings(),

  // Googleマップを使うかどうか（設定でオンにして、APIキーもあるとき）
  usingGoogle() {
    return this.google.use && this.google.key !== '';
  },

  async init(containerId) {
    if (this.usingGoogle()) {
      try {
        await loadGoogleMaps(this.google.key);
        this.provider = googleProvider(containerId, this.google);
      } catch (e) {
        toast(`${e.message}。OpenStreetMapの地図で表示します。`, [], 10000);
        this.google.use = false;
      }
    }
    if (!this.provider) {
      if (typeof L === 'undefined') throw new Error('地図を読み込めませんでした。通信状態を確認してください。');
      this.provider = leafletProvider(containerId);
    }
    this.ready = true;
  },

  layer() { return makeLayer(); },

  // opts: { html, className, size, zIndex, popup（文字か、文字を返す関数）, onPopupOpen(要素) }
  marker(layer, pos, opts) { return layer.add(this.provider.marker(pos, opts)); },
  // opts: { color, weight, opacity, dash, popup, onPopupOpen }
  line(layer, latlngs, opts) { return layer.add(this.provider.line(latlngs, opts)); },
  // 絵文字のマーカー
  emoji(layer, pos, emoji, popup, onPopupOpen) {
    return this.marker(layer, pos, { html: emoji, className: 'emoji-icon', popup, onPopupOpen });
  },

  fitLayers(layers, padding = 20) { this.provider.fit(layers.flatMap((l) => l.points()), padding); },
  setView(pos, zoom) { this.provider.setView(pos, zoom); },
  getCenter() { return this.provider.getCenter(); },
  getZoom() { return this.provider.getZoom(); },
  prepareDraw() { if (this.provider.prepareDraw) this.provider.prepareDraw(); },
  pixelToPos(x, y) { return this.provider.pixelToPos(x, y); },
  onClick(fn) { this.provider.onClick(fn); },
  onUserDrag(fn) { this.provider.onUserDrag(fn); },
  onViewChange(fn) { this.provider.onViewChange(fn); },
  setInteraction(enabled) { if (this.provider) this.provider.setInteraction(enabled); },
  resize() { if (this.provider) this.provider.resize(); },
  updateBaseMap() { this.provider.updateBaseMap(); },
};

// ----- Googleの地名検索とルート計算 -----

// 地名の候補（Googleの Geocoding）。near を渡すと、そのまわりを優先して探す
function isWholeCountry(label, types = []) {
  return types.includes('country') || /^(日本|Japan)$/.test(String(label).trim());
}

function googleGeocode(query, near) {
  return new Promise((resolve, reject) => {
    const g = window.google.maps;
    const request = { address: query, region: 'jp', componentRestrictions: { country: 'JP' } };
    if (near) {
      request.bounds = new g.LatLngBounds(
        { lat: near[0] - 1.5, lng: near[1] - 1.5 },
        { lat: near[0] + 1.5, lng: near[1] + 1.5 },
      );
    }
    new g.Geocoder().geocode(request, (results, status) => {
      if (status === 'OK') {
        // 見つからないと「日本」（国の真ん中）だけが返ることがあるので、除く
        const found = results.filter((r) => !isWholeCountry(r.formatted_address, r.types));
        resolve(found.slice(0, 5).map((r) => ({
          lat: r.geometry.location.lat(),
          lng: r.geometry.location.lng(),
          label: r.formatted_address,
        })));
      } else if (status === 'ZERO_RESULTS') {
        resolve([]);
      } else {
        reject(new Error(`Googleの地名検索に失敗しました（${status}）`));
      }
    });
  });
}

// ルートの計算（Google Routes API）。日本では二輪のルートに対応していないので車のルートを使う
async function googleRoute(coords, avoidHighways, avoidFerries = true) {
  if (coords.length > 27) throw new Error('経由地が多すぎます（1日25か所まで）');
  const point = ([lat, lng]) => ({ location: { latLng: { latitude: lat, longitude: lng } } });
  const body = {
    origin: point(coords[0]),
    destination: point(coords[coords.length - 1]),
    intermediates: coords.slice(1, -1).map(point),
    travelMode: 'DRIVE',
    routeModifiers: { avoidHighways, avoidFerries },
    languageCode: 'ja-JP',
    units: 'METRIC',
  };
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    // APIキーの「ウェブサイトの制限」で判定できるように、ページのURLをそのまま送る
    // （何も指定しないと、ブラウザは https://〇〇.github.io/ の部分しか送らない）
    referrerPolicy: 'no-referrer-when-downgrade',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': MV.google.key,
      'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) {
    const detail = data.error ? `（${data.error.status || ''} ${data.error.message || ''}）` : '';
    throw new Error(`GoogleのAPIキーが使えないか、Routes APIが有効になっていません${detail}`);
  }
  if (!res.ok) throw new Error(`ルートの計算に失敗しました（${res.status}${data.error ? `：${data.error.message}` : ''}）`);
  const route = (data.routes || [])[0];
  if (!route) throw new Error('ルートが見つかりませんでした');
  return {
    km: route.distanceMeters / 1000,
    minutes: Math.round(parseInt(route.duration, 10) / 60),
    geometry: route.polyline.encodedPolyline,
  };
}

// ----- ストリートビュー -----

// ストリートビューのURLは座標でしか開けず、近くに撮影した道がないと何も出ない（湖や山の上など）。
// そこで、名前がわかる場所は、名前で検索してその場所のページ（写真とストリートビューがある）を開く。
// 座標で開くリンクも、道の途中を見たいとき用に残す。APIキーは不要
function streetViewLink([lat, lng], name = '', label = '') {
  const byPos = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat}%2C${lng}`;
  const link = (url, text) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${text}</a>`;
  if (!name || /^（名前なし）$|^現在地$/.test(name)) return `<br>${link(byPos, '👀 ストリートビュー')}`;

  // 同じ名前の別の場所が出にくいように、県名がわかれば付ける
  const known = typeof PLACE_BY_NAME === 'undefined' ? null : PLACE_BY_NAME[name];
  const pref = known ? known.pref : (String(label).match(/北海道|東京都|京都府|大阪府|[^\s,、\d]{2,3}県/) || [''])[0];
  const query = toQuery(name) + (pref && !name.includes(pref) ? ` ${pref}` : '');
  const byName = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
  return `<br>${link(byName, '👀 写真・ストリートビュー')} <small>${link(byPos, '座標で開く')}</small>`;
}

// ----- ナビアプリで開く -----

// Googleマップ（アプリがあればアプリ）で、その日のルートを開く
function googleMapsUrl(points) {
  const fmt = (p) => (p.pos ? `${p.pos[0]},${p.pos[1]}` : p.name);
  // なぞって決めた点も渡す。経由地は9か所までなので、多いときはなぞった点から減らす
  const all = points.flatMap((p, k) => [p, ...(k < points.length - 1 ? p.via || [] : []).map((pos) => ({ pos, shape: true }))]);
  let via = all.slice(1, -1);
  while (via.length > 9 && via.some((p) => p.shape)) {
    const shapes = via.filter((p) => p.shape);
    const drop = shapes[Math.floor(shapes.length / 2)];
    via = via.filter((p) => p !== drop);
  }
  via = via.slice(0, 9);
  const params = new URLSearchParams({
    api: '1',
    origin: fmt(points[0]),
    destination: fmt(points[points.length - 1]),
    travelmode: 'driving',
  });
  if (via.length) params.set('waypoints', via.map(fmt).join('|'));
  return `https://www.google.com/maps/dir/?${params}`;
}

// Appleのマップで開く（経由地は渡せないので、出発地からゴールまで）
function appleMapsUrl(points) {
  const fmt = (p) => (p.pos ? `${p.pos[0]},${p.pos[1]}` : p.name);
  const params = new URLSearchParams({
    saddr: fmt(points[0]),
    daddr: fmt(points[points.length - 1]),
    dirflg: 'd',
  });
  return `https://maps.apple.com/?${params}`;
}
