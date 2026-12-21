'use strict';

// ===== 出費の記録（フェーズ3） =====
// state.expenses に { id, t, dayIndex, category, amount, memo, status, liters, odometer, full } を入れる
// status は「確定」か「見込み」（高速代など、あとで明細と照らし合わせる金額）

function costLabel(key) {
  return (COST_TYPES.find((t) => t.key === key) || { label: key }).label;
}

function addExpense(expense) {
  state.expenses.push({
    id: uid(),
    t: Date.now(),
    status: '確定',
    memo: '',
    ...expense,
  });
  save();
  renderExpenses();
  updateTotals();
  if (typeof onExpensesChanged === 'function') onExpensesChanged();
}

// 指定した日の実際の出費の合計
function actualOfDay(i) {
  return state.expenses
    .filter((e) => e.dayIndex === i)
    .reduce((sum, e) => sum + num(e.amount), 0);
}

// 給油記録から実燃費を出す（満タン法）
// 最初の満タン給油から最後の満タン給油までに走った距離 ÷ その間に入れた量
function actualEfficiency() {
  const fills = state.expenses
    .filter((e) => e.category === 'fuel' && num(e.liters) > 0 && num(e.odometer) > 0)
    .sort((a, b) => num(a.odometer) - num(b.odometer));
  const fullIdx = fills.map((f, i) => (f.full ? i : -1)).filter((i) => i >= 0);
  if (fullIdx.length < 2) return null;

  const first = fullIdx[0];
  const last = fullIdx[fullIdx.length - 1];
  const distance = num(fills[last].odometer) - num(fills[first].odometer);
  const liters = fills.slice(first + 1, last + 1).reduce((sum, f) => sum + num(f.liters), 0);
  if (distance <= 0 || liters <= 0) return null;

  const eff = distance / liters;
  return eff >= 3 && eff <= 80 ? Math.round(eff * 10) / 10 : null; // ありえない値は使わない
}

// 最後に満タン給油した記録
function lastFullFuel() {
  return state.expenses
    .filter((e) => e.category === 'fuel' && e.full)
    .sort((a, b) => b.t - a.t)[0] || null;
}

// ----- 入力フォーム -----

function formDayIndex() {
  return Number(document.getElementById('exp-day').value) || 0;
}

// 日の選択肢を、日程に合わせて作り直す
function refreshDaySelect() {
  const select = document.getElementById('exp-day');
  const current = select.value;
  const today = todayIndex();
  select.innerHTML = state.days
    .map((d, i) => `<option value="${i}">${i + 1}日目${dateOfDay(i) ? `（${dateOfDay(i).slice(5).replace('-', '/')}）` : ''}${i === today ? ' 今日' : ''}</option>`)
    .join('');
  if (current !== '' && Number(current) < state.days.length) select.value = current;
  else if (today !== null && today >= 0 && today < state.days.length) select.value = String(today);
}

// 「予定どおり」ボタン（計画の金額をそのまま記録する）
function renderQuickPlan() {
  const i = formDayIndex();
  const day = state.days[i];
  const box = document.getElementById('quick-plan');
  if (!day) {
    box.innerHTML = '';
    return;
  }
  const c = calcDay(day);
  const items = COST_TYPES.filter((t) => c[t.key] > 0);
  box.innerHTML = `
    <p class="note">${i + 1}日目の予定の金額をタップ1回で記録できます。違ったら金額を直して下のフォームから記録してください。</p>
    <div class="buttons">
      ${items.map((t) => `<button type="button" class="small plan-btn ${t.css}" data-quick="${t.key}">${t.label} ${yen(c[t.key])}</button>`).join('')}
      <button type="button" class="small" data-quick="all">全部予定どおり</button>
    </div>`;
}

function quickRecord(key) {
  const i = formDayIndex();
  const c = calcDay(state.days[i]);
  const keys = key === 'all' ? COST_TYPES.map((t) => t.key).filter((k) => c[k] > 0) : [key];
  keys.forEach((k) => {
    addExpense({
      dayIndex: i,
      category: k,
      amount: c[k],
      memo: '予定どおり',
      // 高速代はあとでETCの明細と照らし合わせるので「見込み」にする
      status: k === 'toll' ? '見込み' : '確定',
    });
  });
  toast(`${i + 1}日目：${keys.map(costLabel).join('・')}を記録しました`);
}

// フォームの「種類」に合わせて、給油の欄を出したり隠したりする
function toggleFuelFields() {
  const isFuel = document.getElementById('exp-category').value === 'fuel';
  document.getElementById('fuel-fields').hidden = !isFuel;
}

function submitExpenseForm() {
  const amount = num(document.getElementById('exp-amount').value);
  if (amount <= 0) {
    toast('金額を入れてください');
    return;
  }
  const category = document.getElementById('exp-category').value;
  const expense = {
    dayIndex: formDayIndex(),
    category,
    amount,
    memo: document.getElementById('exp-memo').value.trim(),
    status: document.getElementById('exp-status').value,
  };
  if (category === 'fuel') {
    expense.liters = num(document.getElementById('exp-liters').value) || null;
    expense.odometer = num(document.getElementById('exp-odometer').value) || null;
    expense.full = document.getElementById('exp-full').checked;
  }
  addExpense(expense);
  ['exp-amount', 'exp-memo', 'exp-liters', 'exp-odometer'].forEach((id) => {
    document.getElementById(id).value = '';
  });
  toast(`${costLabel(category)} ${yen(amount)} を記録しました`);
}

// ほかの機能（位置情報の通知など）からフォームを開く
function openExpenseForm(prefill = {}) {
  location.hash = '#cost';
  refreshDaySelect();
  if (prefill.dayIndex !== undefined) document.getElementById('exp-day').value = String(prefill.dayIndex);
  if (prefill.category) document.getElementById('exp-category').value = prefill.category;
  if (prefill.status) document.getElementById('exp-status').value = prefill.status;
  if (prefill.memo) document.getElementById('exp-memo').value = prefill.memo;
  if (prefill.amount) document.getElementById('exp-amount').value = prefill.amount;
  toggleFuelFields();
  renderQuickPlan();
  document.getElementById('expense-form-card').scrollIntoView({ behavior: 'smooth' });
}

// ----- 表示 -----

// 予定と実際の比較
function renderComparison() {
  const box = document.getElementById('comparison');
  if (!box) return;
  const rows = state.days.map((day, i) => {
    const planned = calcDay(day).total;
    const actual = actualOfDay(i);
    const hasExpense = state.expenses.some((e) => e.dayIndex === i);
    return { i, planned, actual, hasExpense };
  }).filter((r) => r.hasExpense);

  if (!rows.length) {
    box.innerHTML = '<p class="note">出費を記録すると、ここに予定との差が出ます。</p>';
    return;
  }
  const plannedSum = rows.reduce((s, r) => s + r.planned, 0);
  const actualSum = rows.reduce((s, r) => s + r.actual, 0);
  const estimateSum = state.expenses.filter((e) => e.status === '見込み').reduce((s, e) => s + num(e.amount), 0);
  const diffCell = (d) => `<td class="${d > 0 ? 'minus' : 'plus'}">${d > 0 ? '+' : ''}${yen(d)}</td>`;

  box.innerHTML = `
    <table class="table">
      <tr><th>日</th><th>予定</th><th>実際</th><th>差</th></tr>
      ${rows.map((r) => `<tr><td>${r.i + 1}日目</td><td>${yen(r.planned)}</td><td>${yen(r.actual)}</td>${diffCell(r.actual - r.planned)}</tr>`).join('')}
      <tr class="sum"><td>合計</td><td>${yen(plannedSum)}</td><td>${yen(actualSum)}</td>${diffCell(actualSum - plannedSum)}</tr>
    </table>
    ${estimateSum ? `<p class="note">実際の金額には「見込み」の ${yen(estimateSum)} が含まれています。明細が出たら確定にしてください。</p>` : ''}
  `;
}

// 給油と燃費
function renderFuelStats() {
  const fills = state.expenses.filter((e) => e.category === 'fuel');
  const eff = actualEfficiency();
  const liters = fills.reduce((s, f) => s + num(f.liters), 0);
  const spent = fills.reduce((s, f) => s + num(f.amount), 0);
  document.getElementById('fuel-stats').innerHTML = `
    <div class="metrics">
      <div class="metric"><div class="label">実燃費</div><div class="value">${eff ? `${eff}km/L` : '—'}</div></div>
      <div class="metric"><div class="label">給油量</div><div class="value">${liters.toFixed(1)}L</div></div>
      <div class="metric"><div class="label">ガソリン代</div><div class="value">${yen(spent)}</div></div>
    </div>
    <p class="note">${eff
      ? `設定の燃費は${num(state.settings.fuelEfficiency)}km/Lです。設定で「給油記録の実燃費で計算する」をオンにすると、費用の計算に実燃費を使います。`
      : '満タン給油を2回以上、メーターの距離と給油量つきで記録すると、実燃費が出ます。'}</p>`;
}

// 記録した出費の一覧（新しい順）
function renderExpenseList() {
  const list = [...state.expenses].sort((a, b) => b.t - a.t);
  const box = document.getElementById('expense-list');
  if (!list.length) {
    box.innerHTML = '<p class="note">まだ記録がありません。</p>';
    return;
  }
  box.innerHTML = list.map((e) => {
    const t = COST_TYPES.find((c) => c.key === e.category) || COST_TYPES[4];
    const fuel = e.category === 'fuel' && e.liters
      ? ` <small>${e.liters}L${e.odometer ? ` / ${e.odometer}km` : ''}${e.full ? ' / 満タン' : ''}</small>` : '';
    return `<div class="expense-row">
      <span class="dot ${t.css}"></span>
      <span class="exp-main">${e.dayIndex + 1}日目 ${t.label}${fuel}
        ${e.memo ? `<br><small>${escapeHtml(e.memo)}</small>` : ''}</span>
      ${e.status === '見込み' ? '<span class="badge warn">見込み</span>' : ''}
      <button type="button" class="link" data-edit-amount="${e.id}">${yen(e.amount)}</button>
      ${e.status === '見込み' ? `<button type="button" class="small" data-confirm="${e.id}">確定</button>` : ''}
      <button type="button" class="small" data-remove="${e.id}">削除</button>
    </div>`;
  }).join('');
}

function renderExpenses() {
  refreshDaySelect();
  renderQuickPlan();
  renderFuelStats();
  renderExpenseList();
  renderComparison();
}

// 一覧のボタン（金額の修正・確定・削除）
function handleExpenseListClick(e) {
  const { editAmount, confirm: confirmId, remove } = e.target.dataset;
  const find = (id) => state.expenses.find((x) => x.id === id);

  if (editAmount) {
    const exp = find(editAmount);
    const value = prompt('金額を入力してください', exp.amount);
    if (value === null) return;
    exp.amount = num(value);
  } else if (confirmId) {
    find(confirmId).status = '確定';
  } else if (remove) {
    if (!window.confirm('この記録を削除しますか？')) return;
    state.expenses = state.expenses.filter((x) => x.id !== remove);
  } else {
    return;
  }
  save();
  renderExpenses();
  updateTotals();
  if (typeof onExpensesChanged === 'function') onExpensesChanged();
}

function initExpenses() {
  document.getElementById('exp-category').innerHTML = COST_TYPES
    .map((t) => `<option value="${t.key}">${t.label}</option>`).join('');
  document.getElementById('exp-category').addEventListener('change', toggleFuelFields);
  document.getElementById('exp-day').addEventListener('change', renderQuickPlan);
  document.getElementById('exp-submit').addEventListener('click', submitExpenseForm);
  document.getElementById('quick-plan').addEventListener('click', (e) => {
    if (e.target.dataset.quick) quickRecord(e.target.dataset.quick);
  });
  document.getElementById('expense-list').addEventListener('click', handleExpenseListClick);
  toggleFuelFields();
}
