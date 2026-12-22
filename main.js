'use strict';

// ===== 起動 =====
// ファイルの読み込み順（index.html）：
//   db.js → app.js → mapview.js → map.js → expenses.js → poi.js → planner.js → places.js → autoplan.js → ai.js → plans.js → draw.js → tracking.js → missions.js → review.js → nav.js → hotel.js → search.js → sights.js → main.js
// 各ファイルは関数を用意するだけで、ここで順番に動かし始める

(async () => {
  initApp();      // 日程・費用・設定（app.js）
  await initMap(); // 地図（map.js）。Googleマップの読み込みを待つ
  initExpenses(); // 出費の記録（expenses.js）
  initPoi();      // 周辺検索・スポット・天気（poi.js）
  initPlanner();  // 自動プランニング（planner.js）
  initAutoPlan(); // 書くだけで自動プラン（autoplan.js）
  initAI();       // AIで希望を読み取る（ai.js）
  initPlans();    // 保存したプラン（plans.js）
  initMissions(); // ミッション（missions.js）
  renderAll();
  await initTracking(); // 位置情報・走行記録（tracking.js）
  initReview();   // 振り返り（review.js）。走行記録の読み込みのあと
  initNav();      // ナビ（nav.js）
  initHotel();    // 宿の料金検索（hotel.js）
  initSearch();   // お店・施設の検索（search.js）
  initSights();   // ルート沿いのおすすめ観光地（sights.js）
  initDraw();     // 地図をなぞってルートを変える（draw.js）
  showPage();
})();
