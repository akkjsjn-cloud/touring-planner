'use strict';

// ===== 起動 =====
// ファイルの読み込み順（index.html）：
//   db.js → app.js → mapview.js → map.js → expenses.js → poi.js → planner.js → tracking.js → missions.js → main.js
// 各ファイルは関数を用意するだけで、ここで順番に動かし始める

(async () => {
  initApp();      // 日程・費用・設定（app.js）
  await initMap(); // 地図（map.js）。Googleマップの読み込みを待つ
  initExpenses(); // 出費の記録（expenses.js）
  initPoi();      // 周辺検索・スポット・天気（poi.js）
  initPlanner();  // 自動プランニング（planner.js）
  initMissions(); // ミッション（missions.js）
  renderAll();
  await initTracking(); // 位置情報・走行記録（tracking.js）
  showPage();
})();
