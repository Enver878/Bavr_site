"use strict";
// ---------------------------------------------------------------- утилиты
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const nf = (v, d = 0) => (v === null || v === undefined || Number.isNaN(v)) ? "нет" :
  Number(v).toLocaleString("ru-RU", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (v, d = 1) => nf(v * 100, d) + " %";
const rub = (v) => nf(Math.round(v)) + " ₽";
const mln = (v, d = 2) => nf(v, d) + " млн ₽";
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const C = { navy: "#21295c", green: "#1f9d5c", teal: "#1c7293", red: "#b3322a", amber: "#9a5b00", grey: "#9aa5b8", light: "#c9d3f0" };
const PROT = ["БАВР", "Zelio", "Нет"];
const PROT_RU = { "БАВР": "БАВР 072", "Zelio": "Zelio Logic", "Нет": "Без защиты" };
const PROT_COLOR = { "БАВР": C.green, "Zelio": C.amber, "Нет": C.red };
const EV_RU = { voltage_sag: "Провал напряжения", interruption: "Прерывание", overvoltage: "Перенапряжение", harmonic_distortion: "Превышение THD" };

Chart.defaults.font.family = '"Segoe UI", system-ui, Arial, sans-serif';
Chart.defaults.color = "#5b6474";
const charts = {};
function chart(id, cfg) {
  if (charts[id]) charts[id].destroy();
  charts[id] = new Chart(document.getElementById(id), cfg);
  return charts[id];
}

let R = null;      // report.json
let M = null;      // model.json
let THD_P = 0.2;   // вероятность останова при превышении THD
let SW = {};       // время переключения защит, мс

// ---------------------------------------------------------------- модель: случайный лес в браузере
function features(e) {
  const isSag = e.type === "voltage_sag" || e.type === "interruption";
  const v = {
    duration_ms: e.dur, log_duration: Math.log10(e.dur),
    depth_pct: isSag ? e.depth : 100, thd_pct: e.type === "harmonic_distortion" ? e.thd : 0,
    both_inputs: e.both, ride_through_ms: e.ride, umin_pct: e.umin,
  };
  PROT.forEach((p) => { v["prot_" + p] = e.prot === p ? 1 : 0; });
  ["voltage_sag", "interruption", "overvoltage", "harmonic_distortion"].forEach((t) => { v["ev_" + t] = e.type === t ? 1 : 0; });
  return M.features.map((f) => v[f]);
}
function forestProba(x) {
  let s = 0;
  for (const t of M.trees) {
    let n = 0;
    while (t.l[n] !== -1) n = x[t.f[n]] <= t.t[n] ? t.l[n] : t.r[n];
    s += t.p[n];
  }
  return s / M.trees.length;
}

// ---------------------------------------------------------------- инженерное правило
// Возвращает вероятность останова: 0 или 1 для провалов, прерываний и перенапряжений; THD_P для превышения THD.
function ruleStop(e, m, prot) {
  if (e.type === "harmonic_distortion") return THD_P;
  const sw = SW[prot] === null || SW[prot] === undefined ? Infinity : SW[prot];
  const saved = sw < m.ride_through_ms && !e.both;
  const violation = e.type === "overvoltage" || (e.dur > m.ride_through_ms && (e.depth ?? 100) < m.umin_pct);
  return violation && !saved ? 1 : 0;
}

// ---------------------------------------------------------------- рендер общих разделов
function renderHome() {
  const s = R.summary, bp = Object.fromEntries(R.by_protection.map((d) => [d.key, d]));
  $("#kpis").innerHTML = [
    [nf(s.events_total_year), "событий ПКЭ за год, из них " + s.events + " в рабочее время"],
    [nf(s.stops), "остановов станков за год"],
    [mln(s.loss / 1e6), "фактические потери за год"],
    [pct(bp["БАВР"].share) + " / " + pct(bp["Нет"].share, 0), "доля остановов с БАВР 072 и без защиты"],
    [pct(R.metrics.accuracy, 0), "точность модели останова на тесте"],
  ].map(([v, l]) => `<div class="kpi"><div class="v">${v}</div><div class="l">${l}</div></div>`).join("");
  shareChart("chHomeProt", R.by_protection, (d) => PROT_COLOR[d.key]);
}

function shareChart(id, rows, color) {
  chart(id, {
    type: "bar",
    data: { labels: rows.map((d) => [d.name, `${d.stops} из ${d.n}`]), datasets: [{ data: rows.map((d) => d.share * 100), backgroundColor: rows.map(color) }] },
    options: { plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${nf(c.raw, 1)} %, остановов ${rows[c.dataIndex].stops} из ${rows[c.dataIndex].n}` } } },
      scales: { y: { min: 0, max: 100, title: { display: true, text: "доля остановов, %" } } } },
  });
}

const ANALOGS = [
  ["Традиционный АВР", "0,5-5 с", 5000, false, "электромеханика, медленный"],
  ["ТАВР (тиристорный)", "200-300 мс", 300, false, "быстрее АВР, но недостаточно"],
  ["Zelio Logic (ПЛК)", "200-500 мс", 500, false, "гибкий, нет специальных алгоритмов"],
  ["БАВР 072 (Россия)", "17-65 мс", 65, true, "патент РФ, более 460 объектов, надёжность 96 %"],
  ["ABB HSTS (Швейцария)", "менее 30 мс", 30, true, "ресурс 20 000 циклов, импорт"],
];
function renderAnalogs() {
  $("#anTable").innerHTML = `<tr><th>Решение</th><th>Время переключения</th><th>Защищает ЧПУ (менее 80 мс)</th><th>Особенности</th></tr>` +
    ANALOGS.map(([n, t, , ok, f]) => `<tr${ok ? ' class="best"' : ""}><td>${n}</td><td>${t}</td><td class="${ok ? "yes" : "no"}">${ok ? "да" : "нет"}</td><td>${f}</td></tr>`).join("");
  chart("chSwitch", {
    type: "bar",
    data: { labels: ANALOGS.map((a) => a[0]), datasets: [
      { label: "верхняя граница времени переключения, мс", data: ANALOGS.map((a) => a[2]), backgroundColor: ANALOGS.map((a) => (a[3] ? C.green : C.red)), order: 2 },
      { type: "line", label: "порог для ЧПУ: 80 мс", data: ANALOGS.map(() => 80), borderColor: C.navy, borderDash: [6, 4], pointRadius: 0, order: 1 },
    ] },
    options: { indexAxis: "y", scales: { x: { type: "logarithmic", min: 10, max: 10000, title: { display: true, text: "мс" },
      ticks: { maxRotation: 0, autoSkip: false, callback: (v) => ([10, 30, 80, 300, 1000, 5000].includes(v) ? nf(v) : "") },
      afterBuildTicks: (ax) => { ax.ticks = [10, 30, 80, 300, 1000, 5000].map((v) => ({ value: v })); } } } },
  });
  const gap = [["Традиционный АВР", 7], ["ТАВР", 7], ["Zelio Logic", 10], ["БАВР 072", 28], ["Разрабатываемая ИС", 100]];
  chart("chGap", {
    type: "bar",
    data: { labels: gap.map((g) => g[0]), datasets: [{ data: gap.map((g) => g[1]), backgroundColor: gap.map((g, i) => (i === 4 ? C.navy : C.grey)) }] },
    options: { indexAxis: "y", plugins: { legend: { display: false } }, scales: { x: { min: 0, max: 100, title: { display: true, text: "% нужной функциональности" } } } },
  });
}

function renderData() {
  const s = R.summary;
  $("#dataNote").innerHTML = `Представление <b>v_ml_machine_event</b> базы PrintFactoryDB за ${s.period[0]} - ${s.period[1]}: ${s.obs} пар «событие × работавший станок»
    (${s.events} событий в рабочее время, ${s.machines} станков). Остановов ${s.stops} (${pct(s.stop_share)}), без останова ${s.obs - s.stops}.`;
  shareChart("chProt", R.by_protection, (d) => PROT_COLOR[d.key]);
  shareChart("chEvent", R.by_event, () => C.teal);
  $("#descTable").innerHTML = `<tr><th>Признак</th><th class="num">мин</th><th class="num">медиана</th><th class="num">макс</th><th class="num">пропуски</th></tr>` +
    R.describe.map((d) => `<tr><td>${d.name}</td><td class="num">${nf(d.min, d.max > 1000 ? 0 : 1)}</td><td class="num">${nf(d.median, d.max > 1000 ? 0 : 1)}</td>
      <td class="num">${nf(d.max, d.max > 1000 ? 0 : 1)}</td><td class="num">${d.missing}</td></tr>`).join("");
  const n = R.corr.names, v = R.corr.values;
  const cell = (x) => {
    if (x === null) return `<td></td>`;
    const a = Math.min(Math.abs(x), 1), col = x >= 0 ? `rgba(179,50,42,${a * 0.75})` : `rgba(28,114,147,${a * 0.75})`;
    return `<td style="background:${col};color:${a > 0.55 ? "#fff" : "inherit"}">${nf(x, 2)}</td>`;
  };
  $("#corrTable").innerHTML = `<tr><th></th>${n.map((x) => `<th>${x}</th>`).join("")}</tr>` +
    v.map((row, i) => `<tr><th>${n[i]}</th>${row.map(cell).join("")}</tr>`).join("");
  $("#machTable").innerHTML = `<tr><th>Станок</th><th>Защита</th><th class="num">Допустимый перерыв питания, мс</th><th class="num">Мин. напряжение, %</th>
    <th class="num">Наблюдений</th><th class="num">Остановов</th><th class="num">Потери за год</th><th class="num">Потери одного останова</th></tr>` +
    R.machines.map((m) => `<tr><td>${m.name}</td><td>${PROT_RU[m.protection]}</td><td class="num">${nf(m.ride_through_ms)}</td><td class="num">${nf(m.umin_pct)}</td>
      <td class="num">${m.obs}</td><td class="num">${m.stops}</td><td class="num">${rub(m.loss)}</td><td class="num">${rub(m.loss_per_stop)}</td></tr>`).join("");
}

function renderModel() {
  const m = R.metrics;
  $("#mKpis").innerHTML = [
    [pct(m.accuracy, 1), `доля правильных ответов (простой прогноз «не остановится» даёт ${pct(m.baseline, 0)})`],
    [pct(m.precision, 1), "точность: доля верных среди предсказанных остановов"],
    [pct(m.recall, 1), "полнота: доля найденных остановов"],
    [nf(m.f1, 3), "F-мера"],
    [pct(m.accuracy_no_thd, 1), "доля правильных ответов без событий THD"],
  ].map(([v, l]) => `<div class="kpi"><div class="v">${v}</div><div class="l">${l}</div></div>`).join("");
  const [[tn, fp], [fn, tp]] = m.confusion;
  $("#cmBox").innerHTML = `<div class="h"></div><div class="h">прогноз: работает</div><div class="h">прогноз: останов</div>
    <div class="h">факт: работает</div><div class="c" style="background:#d8eee2">${tn}</div><div class="c" style="background:#f6e3e1">${fp}</div>
    <div class="h">факт: останов</div><div class="c" style="background:#f6e3e1">${fn}</div><div class="c" style="background:#d8eee2">${tp}</div>`;
  $("#cmNote").textContent = `Обучение на ${m.train} парах, проверка на ${m.test} (в тесте ${m.test_stops} остановов). Ошибок ${m.errors}, из них ${m.errors_thd} приходятся на события THD.`;
  chart("chImp", {
    type: "bar",
    data: { labels: R.importance.map((d) => d.name), datasets: [{ data: R.importance.map((d) => d.value * 100), backgroundColor: C.navy }] },
    options: { indexAxis: "y", plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => nf(c.raw, 1) + " %" } } },
      scales: { x: { title: { display: true, text: "важность, %" } } } },
  });
  const names = { accuracy: "Доля правильных ответов", precision: "Точность", recall: "Полнота", f1: "F-мера" };
  $("#cvTable").innerHTML = `<tr><th>Показатель</th><th class="num">Среднее ± разброс</th>${[1, 2, 3, 4, 5].map((i) => `<th class="num">часть ${i}</th>`).join("")}<th class="num">Разбиение 70/30</th></tr>` +
    Object.entries(m.cv).map(([k, v]) => `<tr><td>${names[k]}</td><td class="num">${nf(v.mean, 3)} ± ${nf(v.std, 3)}</td>${v.folds.map((f) => `<td class="num">${nf(f, 3)}</td>`).join("")}<td class="num">${nf(m[k], 3)}</td></tr>`).join("");
}

// ---------------------------------------------------------------- прогноз для одного события
const P_PRESETS = {
  sag: { type: "voltage_sag", dur: 150, depth: 60, thd: 0, both: 0 },
  short: { type: "voltage_sag", dur: 25, depth: 55, thd: 0, both: 0 },
  both: { type: "voltage_sag", dur: 300, depth: 40, thd: 0, both: 1 },
  thd: { type: "harmonic_distortion", dur: 600000, depth: 100, thd: 11, both: 0 },
};
function eventFields(prefix) {
  return `
    <label><span class="n">Тип события</span>
      <select name="type">${Object.entries(EV_RU).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></label>
    <label><span class="n">Длительность, мс</span>от 1 мс до нескольких часов
      <input type="number" name="dur" min="1" step="any" value="150"></label>
    <label><span class="n">Остаточное напряжение, %</span>для провала и прерывания: до какого уровня упало
      <input type="number" name="depth" min="0" max="100" step="any" value="60"></label>
    <label><span class="n">THD, %</span>для превышения THD
      <input type="number" name="thd" min="0" max="50" step="any" value="0"></label>
    <label><span class="n">Событие на обоих вводах</span>тогда резервного ввода нет
      <select name="both"><option value="0">нет</option><option value="1">да</option></select></label>`;
}
function readEvent(form) {
  const f = (n) => form.querySelector(`[name=${n}]`);
  const e = { type: f("type").value, dur: parseFloat(f("dur").value), depth: parseFloat(f("depth").value), thd: parseFloat(f("thd").value), both: +f("both").value };
  if (!(e.dur > 0)) throw new Error("Длительность должна быть больше нуля.");
  const isSag = e.type === "voltage_sag" || e.type === "interruption";
  if (isSag && !(e.depth >= 0 && e.depth <= 100)) throw new Error("Остаточное напряжение должно быть от 0 до 100 %.");
  if (!isSag) e.depth = null;
  if (e.type === "harmonic_distortion" && !(e.thd > 0)) throw new Error("Для превышения THD укажите THD больше нуля.");
  return e;
}
function setEvent(form, p) {
  Object.entries(p).forEach(([k, v]) => { const el = form.querySelector(`[name=${k}]`); if (el) el.value = v; });
}
function initPredict() {
  const form = $("#pForm");
  form.innerHTML = eventFields() + `
    <label><span class="n">Станок</span>паспортные данные подставятся сами
      <select name="machine">${R.machines.map((m) => `<option value="${m.id}">${esc(m.name)}</option>`).join("")}<option value="custom">другой станок</option></select></label>
    <label><span class="n">Защита станка</span>
      <select name="prot">${PROT.map((p) => `<option value="${p}">${PROT_RU[p]}</option>`).join("")}</select></label>
    <label><span class="n">Допустимый перерыв питания, мс</span>сколько станок работает без напряжения
      <input type="number" name="ride" min="1" step="any"></label>
    <label><span class="n">Мин. допустимое напряжение, %</span>ниже этого станок отключается
      <input type="number" name="umin" min="1" max="100" step="any"></label>`;
  const fillMachine = () => {
    const id = form.machine.value;
    if (id === "custom") return;
    const m = R.machines.find((x) => String(x.id) === id);
    form.ride.value = m.ride_through_ms; form.umin.value = m.umin_pct; form.prot.value = m.protection;
  };
  form.machine.addEventListener("change", () => { fillMachine(); runPredict(); });
  ["ride", "umin"].forEach((n) => form[n].addEventListener("input", () => { form.machine.value = "custom"; }));
  fillMachine();
  setEvent(form, P_PRESETS.sag);
  $$("[data-ev]").forEach((b) => b.addEventListener("click", () => { setEvent(form, P_PRESETS[b.dataset.ev]); runPredict(); }));
  $("#pBtn").addEventListener("click", runPredict);
  form.addEventListener("change", (ev) => { if (ev.target.name !== "machine") runPredict(); });
  runPredict();
}
function runPredict() {
  const form = $("#pForm");
  $("#pErr").textContent = "";
  let e;
  try {
    e = readEvent(form);
    e.ride = parseFloat(form.ride.value); e.umin = parseFloat(form.umin.value); e.prot = form.prot.value;
    if (!(e.ride > 0)) throw new Error("Укажите допустимый перерыв питания станка.");
    if (!(e.umin > 0 && e.umin <= 100)) throw new Error("Минимальное напряжение должно быть от 1 до 100 %.");
  } catch (err) { $("#pErr").textContent = err.message; return; }
  const p = forestProba(features(e));
  const m = { ride_through_ms: e.ride, umin_pct: e.umin };
  const level = p >= 0.6 ? ["bad", "станок остановится"] : p >= 0.35 ? ["warn", "возможен останов"] : ["ok", "станок продолжит работу"];
  const color = { bad: C.red, warn: C.amber, ok: C.green }[level[0]];
  const machine = R.machines.find((x) => String(x.id) === form.machine.value);
  const rows = PROT.map((pr) => {
    const r = ruleStop(e, m, pr);
    const sw = SW[pr] === null ? "нет переключения" : SW[pr] + " мс";
    const res = e.type === "harmonic_distortion" ? `<span class="muted">случайно, около ${pct(THD_P, 0)}</span>` : r ? '<span class="no">останов</span>' : '<span class="yes">работает</span>';
    const loss = machine ? rub(r * machine.loss_per_stop) : "нет данных";
    return `<tr${pr === e.prot ? ' class="best"' : ""}><td>${PROT_RU[pr]}</td><td>${sw}</td><td>${res}</td><td class="num">${loss}</td></tr>`;
  }).join("");
  let why;
  if (e.type === "harmonic_distortion") why = "Превышение THD останавливает станок случайно, примерно в каждом пятом случае: по параметрам события его нельзя предсказать точно.";
  else if (e.both) why = "Событие на обоих вводах: резервного ввода нет, поэтому защита не может переключить питание.";
  else if (e.type === "overvoltage") why = "Перенапряжение останавливает станок, если защита не переключит его на резервный ввод быстрее, чем он отключится.";
  else if (!(e.dur > e.ride && (e.depth ?? 100) < e.umin)) why = `Событие слабее, чем выдерживает станок: длительность ${nf(e.dur)} мс при допустимых ${nf(e.ride)} мс или напряжение не ниже ${nf(e.umin)} %.`;
  else {
    const sw = SW[e.prot];
    why = `Событие сильнее, чем выдерживает станок (${nf(e.dur)} мс при допустимых ${nf(e.ride)} мс). Спасает только защита, которая переключает быстрее ${nf(e.ride)} мс: ` +
      (sw === null ? "у станка защиты нет." : sw < e.ride ? `${PROT_RU[e.prot]} переключает за ${sw} мс и успевает.` : `${PROT_RU[e.prot]} переключает за ${sw} мс и не успевает.`);
  }
  $("#pOut").innerHTML = `<h3>Результат</h3>
    <div class="muted">Вероятность останова по модели случайного леса</div>
    <div class="big"><span class="p" style="color:${color}">${pct(p, 0)}</span><span class="badge ${level[0]}">${level[1]}</span></div>
    <div class="bar"><i style="width:${p * 100}%;background:${color}"></i></div>
    <p><b>Почему.</b> ${why}</p>
    <h3 style="margin-top:16px">Что дала бы каждая защита (инженерное правило)</h3>
    <div class="table-wrap"><table><tr><th>Защита</th><th>Переключение</th><th>Исход</th><th class="num">Потери</th></tr>${rows}</table></div>
    <p class="muted small">Модель обучена на данных, где каждый станок работал только с одной защитой, поэтому сравнение вариантов защиты
      делается по инженерному правилу, которое совпадает с данными в ${pct(R.rule.fit, 0)} случаев (кроме THD).</p>`;
}

// ---------------------------------------------------------------- сценарии
let yearPlan = {};
function annual(plan, sample = false) {
  let stops = 0, loss = 0;
  const per = {};
  R.machines.forEach((m) => { per[m.id] = { stops: 0, loss: 0 }; });
  const mm = Object.fromEntries(R.machines.map((m) => [m.id, m]));
  for (const e of R.events) {
    for (const id of e.m) {
      const m = mm[id];
      let s = ruleStop(e, m, plan[id]);
      if (sample) s = Math.random() < s ? 1 : 0;
      per[id].stops += s; per[id].loss += s * m.loss_per_stop;
      stops += s; loss += s * m.loss_per_stop;
    }
  }
  return { stops, loss, per };
}
function initScenarios() {
  const f = $("#sEvForm");
  f.innerHTML = eventFields();
  setEvent(f, { type: "voltage_sag", dur: 150, depth: 60, thd: 0, both: 0 });
  f.addEventListener("input", renderEventScenario);
  f.addEventListener("change", renderEventScenario);
  renderEventScenario();

  R.machines.forEach((m) => { yearPlan[m.id] = m.protection; });
  $$("[data-all]").forEach((b) => b.addEventListener("click", () => {
    R.machines.forEach((m) => { yearPlan[m.id] = b.dataset.all === "cur" ? m.protection : b.dataset.all; });
    renderYear();
  }));
  $("#toEcon").addEventListener("click", () => {
    const cur = annual(Object.fromEntries(R.machines.map((m) => [m.id, m.protection]))).loss;
    const plan = annual(yearPlan).loss;
    $("#eForm").save.value = ((cur - plan) / 1e6).toFixed(3);
    $("#eSrc").textContent = `Экономия ${rub(cur - plan)} в год взята из сценария защиты (сравнение с текущей схемой).`;
    renderEcon();
    document.querySelector('#tabs [data-tab="econ"]').click();
  });
  renderYear();
}
function renderEventScenario() {
  let e;
  try { e = readEvent($("#sEvForm")); } catch (err) { $("#sEvTable").innerHTML = `<tr><td class="no">${esc(err.message)}</td></tr>`; return; }
  const tot = { "БАВР": 0, "Zelio": 0, "Нет": 0 };
  const rows = R.machines.map((m) => {
    const cells = PROT.map((p) => {
      const s = ruleStop(e, m, p);
      tot[p] += s * m.loss_per_stop;
      if (e.type === "harmonic_distortion") return `<td class="muted">с вер. ${pct(s, 0)}</td>`;
      return s ? `<td class="no">останов, ${rub(m.loss_per_stop)}</td>` : `<td class="yes">работает</td>`;
    }).join("");
    return `<tr><td>${esc(m.name)}</td><td class="num">${nf(m.ride_through_ms)} мс</td>${cells}</tr>`;
  }).join("");
  $("#sEvTable").innerHTML = `<tr><th>Станок</th><th class="num">Выдерживает</th>${PROT.map((p) => `<th>${PROT_RU[p]}${SW[p] ? ", " + SW[p] + " мс" : ""}</th>`).join("")}</tr>${rows}`;
  const base = tot["Нет"];
  $("#sEvStats").innerHTML = PROT.map((p) => `<div><div class="v" style="color:${PROT_COLOR[p]}">${rub(tot[p])}</div>
    <div class="muted small">потери, если все станки с защитой «${PROT_RU[p]}»${p !== "Нет" && base > 0 ? `, снижение на ${pct(1 - tot[p] / base, 1)}` : ""}</div></div>`).join("");
}
function renderYear() {
  const curPlan = Object.fromEntries(R.machines.map((m) => [m.id, m.protection]));
  const cur = annual(curPlan), plan = annual(yearPlan), none = annual(Object.fromEntries(R.machines.map((m) => [m.id, "Нет"])));
  $("#sYearTable").innerHTML = `<tr><th>Станок</th><th>Сейчас</th><th>Вариант</th><th class="num">Остановов в год</th><th class="num">Потери в год</th><th class="num">Сейчас потери</th></tr>` +
    R.machines.map((m) => `<tr><td>${esc(m.name)}</td><td>${PROT_RU[m.protection]}</td>
      <td><select data-m="${m.id}">${PROT.map((p) => `<option value="${p}"${yearPlan[m.id] === p ? " selected" : ""}>${PROT_RU[p]}</option>`).join("")}</select></td>
      <td class="num">${nf(plan.per[m.id].stops, 1)}</td><td class="num">${rub(plan.per[m.id].loss)}</td><td class="num">${rub(cur.per[m.id].loss)}</td></tr>`).join("") +
    `<tr class="best"><td>Итого</td><td></td><td></td><td class="num">${nf(plan.stops, 1)}</td><td class="num">${rub(plan.loss)}</td><td class="num">${rub(cur.loss)}</td></tr>`;
  $$("#sYearTable select").forEach((s) => s.addEventListener("change", () => { yearPlan[s.dataset.m] = s.value; renderYear(); }));
  const save = cur.loss - plan.loss;
  $("#sYearStats").innerHTML = `
    <div><div class="v" style="color:${save >= 0 ? C.green : C.red}">${rub(save)}</div><div class="muted small">экономия в год по сравнению с текущей схемой</div></div>
    <div><div class="v">${nf(cur.stops - plan.stops, 1)}</div><div class="muted small">предотвращённых остановов в год</div></div>
    <div><div class="v">${rub(none.loss - plan.loss)}</div><div class="muted small">предотвращает выбранная схема по сравнению с цехом без защиты (${rub(none.loss)})</div></div>`;
}

// ---------------------------------------------------------------- экономика
const E_PRESETS = {
  main: { inv: 2.5, save: 1.68, opex: 0, years: 7, rate: 12, src: "Вариант из материалов к аттестации: одно устройство БАВР 072 на вводе главного щита предотвращает около 1,68 млн ₽ потерь в год." },
  big: { inv: 8, save: 3.5, opex: 0, years: 7, rate: 12, src: "Вариант из презентации: инвестиции 8 млн ₽, годовой поток 3,5 млн ₽." },
};
function initEcon() {
  $("#eForm").innerHTML = [
    ["inv", "Инвестиции, млн ₽", "стоимость оборудования и монтажа"],
    ["save", "Предотвращённые потери в год, млн ₽", "экономия от защиты"],
    ["opex", "Расходы на обслуживание в год, млн ₽", ""],
    ["years", "Срок, лет", "горизонт расчёта"],
    ["rate", "Ставка дисконтирования, %", ""],
  ].map(([n, l, h]) => `<label><span class="n">${l}</span>${h}<input type="number" name="${n}" step="any" min="0"></label>`).join("");
  const setP = (k) => { const p = E_PRESETS[k]; ["inv", "save", "opex", "years", "rate"].forEach((n) => { $("#eForm")[n].value = p[n]; }); $("#eSrc").textContent = p.src; renderEcon(); };
  $$("[data-pr]").forEach((b) => b.addEventListener("click", () => setP(b.dataset.pr)));
  $("#eForm").addEventListener("input", renderEcon);
  setP("main");
}
function npvAt(cf, r) { return cf.reduce((s, c, t) => s + c / Math.pow(1 + r, t), 0); }
function irr(cf) {
  if (npvAt(cf, 0) <= 0) return null;
  let lo = 0, hi = 10;
  for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2; if (npvAt(cf, mid) > 0) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}
function renderEcon() {
  const f = $("#eForm"), v = (n) => parseFloat(f[n].value);
  const inv = v("inv"), save = v("save"), opex = v("opex") || 0, years = Math.round(v("years")), rate = v("rate") / 100;
  if (!(inv > 0) || !(years >= 1 && years <= 50) || !(rate >= 0) || Number.isNaN(save)) {
    $("#eFacts").innerHTML = `<div style="grid-column:1/-1">Заполните параметры: инвестиции больше нуля, срок от 1 до 50 лет.</div>`; return;
  }
  const flow = save - opex, cf = [-inv, ...Array(years).fill(flow)];
  const npv = npvAt(cf, rate), pv = npv + inv, i = irr(cf);
  let acc = -inv, disc = [-inv], payback = null;
  for (let t = 1; t <= years; t++) {
    const d = flow / Math.pow(1 + rate, t), prev = acc;
    acc += d; disc.push(acc);
    if (payback === null && acc >= 0) payback = t - 1 + (-prev) / d;
  }
  const simple = flow > 0 ? inv / flow : null;
  $("#eFacts").innerHTML = [
    [(npv >= 0 ? "+" : "") + nf(npv, 2) + " млн ₽", "NPV"], [i === null ? "нет" : pct(i, 1), "IRR"], [nf(pv / inv, 2), "PI"],
    [simple === null ? "нет" : nf(simple, 1) + " года", "простая окупаемость"], [payback === null ? "за срок нет" : nf(payback, 1) + " года", "дисконтированная окупаемость"],
    [nf(flow, 2) + " млн ₽", "чистый поток в год"],
  ].map(([a, b]) => `<div><b>${a}</b>${b}</div>`).join("");
  chart("chNpv", {
    type: "bar",
    data: { labels: disc.map((_, t) => "год " + t), datasets: [{ data: disc, backgroundColor: disc.map((x) => (x >= 0 ? C.green : C.red)) }] },
    options: { plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => mln(c.raw) } } }, scales: { y: { title: { display: true, text: "млн ₽" } } } },
  });
}

// ---------------------------------------------------------------- Монте-Карло
function poisson(l) {
  // для больших λ нормальное приближение, для малых алгоритм Кнута
  if (l > 30) { let u = 0, v = 0; while (u === 0) u = Math.random(); while (v === 0) v = Math.random();
    return Math.max(0, Math.round(l + Math.sqrt(l) * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v))); }
  const L = Math.exp(-l); let k = 0, p = 1;
  do { k++; p *= Math.random(); } while (p > L);
  return k - 1;
}
function initMc() {
  $("#mcForm").innerHTML = `
    <label><span class="n">Событий ПКЭ в рабочее время за год, в среднем</span>по данным года: ${R.summary.events}
      <input type="number" name="lambda" min="1" max="500" step="any" value="${R.summary.events}"></label>
    <label><span class="n">Число моделируемых лет</span>от 100 до 20 000
      <input type="number" name="years" min="100" max="20000" step="100" value="10000"></label>
    <label><span class="n">Сравнить текущую схему с вариантом</span>
      <select name="plan"><option value="БАВР">все станки с БАВР 072</option><option value="Zelio">все станки с Zelio Logic</option>
        <option value="Нет">все станки без защиты</option><option value="scen">схема из вкладки «Сценарии защиты»</option></select></label>
    <label><span class="n">Порог крупных потерь, тыс. ₽</span>вероятность превысить его за год
      <input type="number" name="thr" min="0" step="any" value="1500"></label>`;
  $("#mcBtn").addEventListener("click", runMc);
  runMc();
}
function runMc() {
  const f = $("#mcForm");
  const lambda = parseFloat(f.lambda.value), years = Math.min(20000, Math.max(100, Math.round(parseFloat(f.years.value) || 0))), thr = parseFloat(f.thr.value) * 1000;
  if (!(lambda > 0)) return;
  const cur = Object.fromEntries(R.machines.map((m) => [m.id, m.protection]));
  const alt = f.plan.value === "scen" ? { ...yearPlan } : Object.fromEntries(R.machines.map((m) => [m.id, f.plan.value]));
  const mm = Object.fromEntries(R.machines.map((m) => [m.id, m]));
  const simYear = (plan) => {
    let loss = 0;
    const n = poisson(lambda);
    for (let k = 0; k < n; k++) {
      const e = R.events[Math.floor(Math.random() * R.events.length)];
      for (const id of e.m) { const m = mm[id]; if (Math.random() < ruleStop(e, m, plan[id])) loss += m.loss_per_stop; }
    }
    return loss;
  };
  const A = [], B = [];
  for (let y = 0; y < years; y++) { A.push(simYear(cur)); B.push(simYear(alt)); }
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(p * (s.length - 1))]; };
  const share = (a) => a.filter((x) => x > thr).length / a.length;
  const altName = f.plan.options[f.plan.selectedIndex].text;
  $("#mcStats").innerHTML = `
    <div class="card"><div class="muted small">текущая схема</div><div style="font-size:26px;font-weight:700;color:${C.red}">${rub(mean(A))}</div>
      <div class="muted small">средние потери в год; 95 % лет не хуже ${rub(q(A, 0.95))}; потери больше порога в ${pct(share(A), 2)} лет</div></div>
    <div class="card"><div class="muted small">${esc(altName)}</div><div style="font-size:26px;font-weight:700;color:${C.green}">${rub(mean(B))}</div>
      <div class="muted small">средние потери в год; 95 % лет не хуже ${rub(q(B, 0.95))}; потери больше порога в ${pct(share(B), 2)} лет</div></div>
    <div class="card"><div class="muted small">разница</div><div style="font-size:26px;font-weight:700;color:${C.navy}">${rub(mean(A) - mean(B))}</div>
      <div class="muted small">средняя годовая экономия за ${nf(years)} смоделированных лет</div></div>`;
  const max = Math.max(q(A, 0.995), q(B, 0.995)), bins = 40, w = max / bins || 1;
  const hist = (a) => { const h = Array(bins).fill(0); a.forEach((x) => { h[Math.min(bins - 1, Math.floor(x / w))]++; }); return h.map((c) => (c / a.length) * 100); };
  chart("chMc", {
    type: "bar",
    data: { labels: Array.from({ length: bins }, (_, i) => nf((i * w) / 1000, 0)), datasets: [
      { label: "текущая схема", data: hist(A), backgroundColor: "rgba(179,50,42,.7)" },
      { label: altName, data: hist(B), backgroundColor: "rgba(31,157,92,.7)" },
    ] },
    options: { scales: { x: { stacked: false, title: { display: true, text: "годовые потери, тыс. ₽ (левая граница интервала)" } }, y: { title: { display: true, text: "доля лет, %" } } },
      plugins: { tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${nf(c.raw, 2)} % лет` } } } },
  });
}

// ---------------------------------------------------------------- ссылки на репозиторий
function renderLinks() {
  let repo = null;
  if (location.hostname.endsWith("github.io")) {
    const user = location.hostname.split(".")[0], name = location.pathname.split("/").filter(Boolean)[0];
    repo = `https://github.com/${user}/${name || user + ".github.io"}`;
  }
  const code = repo ? `<a href="${repo}">${repo}</a>` : "папка репозитория";
  const nb = repo ? `<a href="${repo}/blob/main/ml/analysis.ipynb">ml/analysis.ipynb</a>` : `<a href="ml/analysis.ipynb">ml/analysis.ipynb</a>`;
  $("#links").innerHTML = `<b>Материалы.</b> Код: ${code}. Ноутбук с анализом: ${nb}. Данные: <a href="ml/data/v_ml_machine_event.csv">v_ml_machine_event.csv</a>.`;
}

// ---------------------------------------------------------------- вкладки и старт
$$("#tabs button").forEach((b) => b.addEventListener("click", () => {
  $$("#tabs button").forEach((x) => x.classList.toggle("active", x === b));
  $$(".tab").forEach((t) => t.classList.toggle("active", t.id === b.dataset.tab));
  history.replaceState(null, "", "#" + b.dataset.tab);
  window.scrollTo(0, 0);
}));

(async () => {
  try {
    const [r, m] = await Promise.all([fetch("assets/report.json").then((x) => x.json()), fetch("assets/model.json").then((x) => x.json())]);
    R = r; M = m; THD_P = R.rule.thd_rate; SW = R.rule.switch_ms;
    $("#status").innerHTML = `модель: ${M.trees.length} деревьев, точность ${pct(R.metrics.accuracy, 0)}<br>данные: PrintFactoryDB, ${R.summary.obs} наблюдений`;
    renderHome(); renderAnalogs(); renderData(); renderModel(); renderLinks();
    initPredict(); initScenarios(); initEcon(); initMc();
    const tab = location.hash.slice(1);
    if (tab) document.querySelector(`#tabs button[data-tab="${tab}"]`)?.click();
  } catch (e) {
    $("#status").textContent = "Ошибка загрузки: " + e.message;
    console.error(e);
  }
})();
