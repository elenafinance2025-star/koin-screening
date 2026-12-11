/**
 * Отчёты веб-инструмента. Чистые функции: каждая возвращает таблицу
 * { id, title, note, headers: [...], rows: [[...]], formats: ['text'|'money'|'tariff'|'num3'|'num4'|'pct'] }.
 * Одни и те же таблицы показываются в браузере и выгружаются в Excel.
 */

var ZK_ORDER = ['Лимнос', 'Атлант', 'Лузановский Парк', 'Гавайи'];

function repKey(r) { return r.zk + '|' + r.month; }

function repIndex(rows) {
  var m = {};
  rows.forEach(function (r) { m[repKey(r)] = r; });
  return m;
}

/** Факт введён, если есть счёт или газ/Гкал. */
function repHasFact(r) {
  return !!r && (engineNum(r.bill) > 0 || engineNum(r.gas) > 0 || engineNum(r.gkalHouse) > 0);
}

/** Рабочие данные: факт там, где он введён, иначе план (пометка source). */
function repMerge(planRows, factRows) {
  var f = repIndex(factRows || []);
  return (planRows || []).map(function (p) {
    var x = f[repKey(p)];
    var use = repHasFact(x) ? x : p;
    var copy = {};
    Object.keys(use).forEach(function (k) { copy[k] = use[k]; });
    copy.source = repHasFact(x) ? 'факт' : 'план';
    if (x && x.status === 'закрыт') copy.status = 'закрыт';
    return copy;
  });
}

function repSortRows(rows) {
  return rows.slice().sort(function (a, b) {
    var za = ZK_ORDER.indexOf(a.zk), zb = ZK_ORDER.indexOf(b.zk);
    if (za !== zb) return (za < 0 ? 99 : za) - (zb < 0 ? 99 : zb);
    return ENGINE_MONTHS.indexOf(a.month) - ENGINE_MONTHS.indexOf(b.month);
  });
}

/**
 * Все отчёты.
 * ctx: { plan, fact, settings, journal, closed, koshtPlan: {zk: koshtCompute}, koshtFact: {zk: koshtCompute} }
 */
var REP_BOILER_CLOSED = {};   // { zk: { месяц: тариф котельной, грн/м² } } — закрытые месяцы (ctx.boilerClosed)

/** Тариф котельной месяца, грн/м² (с долей ноября): факт — с учётом закрытых месяцев, план — по плановому кошторису. */
function repBoilerTariff(kosht, zk, monthIdx, useClosed) {
  if (!kosht || !kosht[zk]) return 0;
  return koshtMonthTariffs(kosht[zk], useClosed ? REP_BOILER_CLOSED[zk] : null)[monthIdx] || 0;
}

function repBuildAll(ctx) {
  var S = ctx.settings;
  REP_BOILER_CLOSED = ctx.boilerClosed || {};
  // Газ по сезонному лимиту (gas.js): план — счёт и сверхлимит из объёма; рабочие — прогноз от факта
  var useGas = ctx.gasTariffs && typeof gasApplyPlan === 'function';
  // план считается по ценам, зафиксированным вместе с планом (если фиксировали), рабочие — по текущим
  var planGas = useGas ? gasApplyPlan(ctx.plan, ctx.gasPlanTariffs || ctx.gasTariffs) : ctx.plan;
  var plan = useGas ? gasApplyBillRule(planGas, ctx.gasPlanTariffs || ctx.gasTariffs) : planGas;
  var planCalc = repSortRows(engineCompute(plan, S, {}, {}));
  var work = repMerge(planGas, ctx.fact);
  if (useGas) work = gasApplyHeatReserve(gasApplyBillRule(gasApplyWork(work, ctx.gasTariffs), ctx.gasTariffs), ctx.gasTariffs);
  var workCalc = repSortRows(engineCompute(work, S, ctx.journal || {}, ctx.closed || {}));
  var factIdx = repIndex(ctx.fact || []);
  var planIdx = repIndex(planCalc);
  var boilerPF = ctx.klavka ? repBoilerPF(ctx.klavka, workCalc, ctx.koshtFact, ctx.smetaRows || {}, ctx.mapping || {}) : {};
  return {
    planCalc: planCalc,
    workCalc: workCalc,
    boilerPF: boilerPF,
    tables: [
      repTariffs(workCalc, ctx.koshtFact),
      repAccrual(planCalc, workCalc, factIdx, ctx.koshtPlan, ctx.koshtFact, ctx.devArea || {}, ctx.devTariff || {}),
      repOverlimit(planIdx, workCalc, factIdx),
      repPlanFact(planIdx, workCalc, factIdx, ctx.koshtPlan, ctx.koshtFact),
      repDetails(workCalc),
      repResult(planCalc, workCalc, factIdx, ctx.koshtPlan, ctx.koshtFact, ctx.boilerCosts || {}, boilerPF)
    ]
  };
}

/**
 * 6. Результат сезона по ЖК: начислено − расход = результат (+ доход, − убыток).
 * Газ — с НДС (начисление и счета поставщика с НДС, налог взаимно сокращается).
 * Газ и котельная — с НДС: начислено минус расход (расход котельной вносится одной суммой с НДС, пустой план = кошторис с НДС).
 * costs: { zk: { planCost, factCost } } — расход котельной за сезон с НДС (÷ 1,2); пустой план = кошторис.
 * Прежний формат { planAdmin, planOper, factAdmin, factOper } тоже понимается.
 * Прогноз на конец сезона: газ — факт за месяцы с фактом + план (рабочие данные) остальных; котельная — факт расхода, если внесён, иначе план.
 */
var REP_VAT = 1.2;

function repSet(v) { return v !== '' && v !== undefined && v !== null; }

// ---------- Котельная: план («план клавка») / факт по месяцам ----------
/** Лист плана доходности в файле смет и где в нём плановые колонки ЖК (читается вместе со сметами блоками по 5 колонок). */
var KLAVKA_SHEET = 'Сезон 26-27 (план клавка)';
var KLAVKA_BLOCKS = [{ key: 'klavka_C', col: 'C' }, { key: 'klavka_I', col: 'I' }];
var KLAVKA_SRC = { 'Атлант': ['klavka_C', 0], 'Лимнос': ['klavka_C', 2], 'Лузановский Парк': ['klavka_C', 4], 'Гавайи': ['klavka_I', 0] };
// с 10.12.2026 после «Сервиса» (28) добавлена строка 29 «Ремонтные работы»: обучение 30, прочее 31, итог 32, корректировки 33
var KLAVKA_ROWS = { accrual: 16, expense: 17, resp: 19, oper: 20, optim: 21, esv: 22, tax: 23, water: 25, elec: 26, gasdist: 27,
  service: 28, repair: 29, training: 30, other: 31, corr: 33 };
// прежняя раскладка (без строки «Ремонтные работы») — узнаётся по строке 31 = начислено − расход
var KLAVKA_ROWS_OLD = { accrual: 16, expense: 17, resp: 19, oper: 20, optim: 21, esv: 22, tax: 23, water: 25, elec: 26, gasdist: 27,
  service: 28, repair: 0, training: 29, other: 30, corr: 32 };
/** Оператор котельной в плане — по дням работы (27 дней ноября + полные месяцы). */
var KLAVKA_OPER_DAYS = [27, 31, 31, 28, 31];   // 10.12.2026: старт 4 ноября — 27 дней

/** getStore(key) → сохранённый блок листа; результат: { zk: { accrual, expense, resp, … } } (только ЖК с ненулевым планом). */
function repKlavka(getStore) {
  var out = {};
  Object.keys(KLAVKA_SRC).forEach(function (zk) {
    var src = KLAVKA_SRC[zk], blk = getStore('smeta_' + src[0]);
    if (!blk || !blk.rows) return;
    var o = {};
    var val = function (n) { var row = blk.rows[String(n)]; return row ? engineNum(row[src[1]]) : 0; };
    var old = Math.abs(val(31) - (val(16) - val(17))) < 1 && Math.abs(val(32) - (val(16) - val(17))) >= 1;
    var map = old ? KLAVKA_ROWS_OLD : KLAVKA_ROWS;
    Object.keys(map).forEach(function (k) { o[k] = map[k] ? val(map[k]) : 0; });
    if (o.accrual > 0) out[zk] = o;
  });
  return out;
}

/**
 * План и факт котельной по месяцам. План месяца = план сезона × доля месяца (ноябрь при 4,5 мес. — половина),
 * оператор — по дням. Факт (месяцы с введённым счётом): начислено = тариф котельной месяца × площадь;
 * расход — зарплата, ЕСВ, оптимизация, сервис, обучение, прочее как в плане месяца; свет, вода и распределение газа — из сметы месяца;
 * налоги = 1 % × (газ + котельная) + 20 % × (котельная − вода − свет − распределение газа − сервис − обучение).
 */
function repBoilerPF(klavka, workCalc, koshtFact, smetaRows, mapping) {
  var out = {};
  var daysSum = KLAVKA_OPER_DAYS.reduce(function (a, b) { return a + b; }, 0);
  Object.keys(klavka).forEach(function (zk) {
    var K = klavka[zk];
    var months = koshtFact && koshtFact[zk] ? koshtFact[zk].months : engineNum((mapping[zk] || {}).months) || 4.5;
    var area = repKoshtArea(koshtFact, zk);
    var rows = (smetaRows || {})[zk] || {};
    var mp = (mapping || {})[zk] || { rows: {} };
    var raw = function (key, i) {
      return ((mp.rows || {})[key] || []).reduce(function (s, x) { var r = rows[String(x[0])]; return s + (r ? engineNum(r[i]) : 0); }, 0);
    };
    var w = {};
    (workCalc || []).forEach(function (r) { if (r.zk === zk) w[r.monthIdx] = r; });
    var list = ENGINE_MONTHS.map(function (m, i) {
      var sh = koshtMonthShare(i, months) / months, ds = KLAVKA_OPER_DAYS[i] / daysSum;
      var p = {};
      ['resp', 'esv', 'tax', 'water', 'elec', 'gasdist', 'service', 'repair', 'training', 'other', 'accrual', 'corr'].forEach(function (k) { p[k] = K[k] * sh; });
      p.oper = K.oper * ds;
      var base = K.resp + K.oper;
      p.optim = base > 0 ? K.optim * (p.resp + p.oper) / base : K.optim * sh;
      p.expense = p.resp + p.oper + p.optim + p.esv + p.tax + p.water + p.elec + p.gasdist + p.service + p.repair + p.training + p.other;
      p.result = p.accrual - p.expense;
      var r = w[i], f = null;
      if (r && r.source === 'факт') {
        f = { accrual: repBoilerTariff(koshtFact, zk, i, true) * area, util: raw('utilities', i), gasdist: raw('gasdist', i) };
        var fixed = p.resp + p.oper + p.optim + p.esv + p.service + p.repair + p.training + p.other;
        f.tax = 0.01 * (engineNum(r.charged) + f.accrual) + 0.2 * (f.accrual - f.util - f.gasdist - p.service - p.training);
        f.expense = fixed + f.util + f.gasdist + f.tax;
        f.result = f.accrual - f.expense;
        f.corr = p.corr;
      }
      return { month: m, plan: p, fact: f };
    });
    var sum = function (fn) { return list.reduce(function (s, x) { return s + fn(x); }, 0); };
    var season = { accrual: K.accrual, expense: K.expense, result: K.accrual - K.expense, corr: K.corr };
    var fc = {
      accrual: sum(function (x) { return x.fact ? x.fact.accrual : x.plan.accrual; }),
      expense: sum(function (x) { return x.fact ? x.fact.expense : x.plan.expense; }),
      corr: K.corr
    };
    fc.result = fc.accrual - fc.expense;
    out[zk] = { months: list, season: season, forecast: fc };
  });
  return out;
}

/** Таблица «Котельная: план / факт» одного ЖК (как в отчёте по доходности). */
function repBoilerPFTable(zk, d) {
  var done = d.months.filter(function (x) { return x.fact; });
  var headers = ['Статья'], formats = ['text'];
  done.forEach(function (x) { headers.push(x.month + ' план', x.month + ' факт'); formats.push('money', 'money'); });
  headers.push('План сезона', 'Прогноз сезона'); formats.push('money', 'money');
  var line = function (label, fn, opt) {
    var row = [label];
    done.forEach(function (x) {
      if (opt === 'dev') { row.push('', (x.fact.result - x.fact.corr) - (x.plan.result - x.plan.corr)); return; }
      row.push(fn(x.plan), fn(x.fact));
    });
    if (opt === 'dev') row.push('', (d.forecast.result - d.forecast.corr) - (d.season.result - d.season.corr));
    else row.push(fn(d.season), fn(d.forecast));
    return row;
  };
  var rows = [
    line('Начислено жильцам', function (v) { return v.accrual; }),
    line('Расход', function (v) { return v.expense; }),
    line('Результат', function (v) { return v.result; }),
    line('− корректировки партнёрам', function (v) { return -v.corr; }),
    line('Итог котельная', function (v) { return v.result - v.corr; }),
    line('Отклонение от плана', null, 'dev')
  ];
  return {
    id: 'boilerpf_' + zk, title: 'Котельная ' + zk + ' (при 100 % оплат)',
    note: 'План — «' + KLAVKA_SHEET + '», месяц = сезон × доля месяца (оператор — по дням). Факт — месяцы с введённым счётом: начислено по тарифу котельной месяца; ' +
      'свет, вода, распределение газа — из сметы месяца; зарплата, сервис, ремонт, обучение, прочее — как в плане; налоги — 1 % от газа и котельной + 20 % от котельной без вода/свет/распределение/сервис/обучение. ' +
      'Прогноз сезона — факт прошедших месяцев + план остальных.',
    headers: headers, formats: formats, rows: rows, totalIdx: [4, 5]
  };
}

function repResultCostPlan(kosht, c) {
  if (c && repSet(c.planCost)) return { value: engineNum(c.planCost), src: 'план введён' };
  var hasPlan = c && (c.planAdmin !== '' && c.planAdmin !== undefined && c.planAdmin !== null ||
    c.planOper !== '' && c.planOper !== undefined && c.planOper !== null);
  if (hasPlan) return { value: engineNum(c.planAdmin) * REP_VAT + engineNum(c.planOper), src: 'план введён' };
  return { value: kosht ? kosht.season.gross : 0, src: kosht ? 'план = кошторис' : 'нет кошториса' };
}

function repResult(planCalc, workCalc, factIdx, koshtPlan, koshtFact, costs, boilerPF) {
  var rows = [];
  var sum = function (list, f) { return list.reduce(function (s, r) { return s + engineNum(f(r)); }, 0); };
  var all = { accGasP: 0, accGasD: 0, accGasF: 0, billP: 0, billD: 0, billF: 0, accBP: 0, accBD: 0, accBF: 0, costP: 0, costF: 0 };
  var push = function (zk, item, plan, toDate, fc, src) {
    rows.push([zk, item, plan, toDate, fc, typeof plan === 'number' && typeof fc === 'number' ? fc - plan : '', src]);
  };
  var block = function (zk, v, srcGas, srcCost) {
    push(zk, 'Начислено жильцам: газ (с НДС)', v.accGasP, v.accGasD, v.accGasF, srcGas);
    push(zk, 'Расход: газ — счета поставщика (с НДС)', v.billP, v.billD, v.billF, srcGas);
    push(zk, 'Результат: газ', v.accGasP - v.billP, v.billD === '' ? '' : v.accGasD - v.billD, v.accGasF - v.billF, '');
    push(zk, 'Начислено жильцам: котельная (с НДС)', v.accBP, v.accBD, v.accBF, 'тариф кошториса × площадь');
    push(zk, 'Расход: котельная (с НДС)', v.costP, '', v.costF, srcCost);
    push(zk, 'Результат: котельная', v.accBP - v.costP, '', v.accBF - v.costF, '');
    var totP = v.accGasP - v.billP + v.accBP - v.costP, totF = v.accGasF - v.billF + v.accBF - v.costF;
    push(zk, 'Результат итого', totP, '', totF, '');
  };
  ZK_ORDER.forEach(function (zk) {
    var w = workCalc.filter(function (r) { return r.zk === zk; });
    if (!w.length) return;
    var p = planCalc.filter(function (r) { return r.zk === zk; });
    var isF = function (r) { return repHasFact(factIdx[repKey(r)]); };
    var wf = w.filter(isF);
    var boiler = function (kosht, r, useClosed) { return repBoilerTariff(kosht, zk, r.monthIdx, useClosed) * repKoshtArea(kosht, zk); };
    var c = costs[zk] || {};
    var cp = repResultCostPlan(koshtPlan && koshtPlan[zk], c);
    var hasFact = repSet(c.factCost) || repSet(c.factAdmin) || repSet(c.factOper);
    var factCost = repSet(c.factCost) ? engineNum(c.factCost) : engineNum(c.factAdmin) * REP_VAT + engineNum(c.factOper);
    var pf = boilerPF && boilerPF[zk];
    if (pf) {   // расход котельной из «план клавка» (+ корректировки партнёрам); прогноз — с фактом прошедших месяцев
      cp = { value: pf.season.expense + pf.season.corr, src: 'план клавка: расход + корректировки' };
      hasFact = true; factCost = pf.forecast.expense + pf.forecast.corr;
    }
    var v = {
      accGasP: sum(p, function (r) { return r.charged; }), accGasD: sum(wf, function (r) { return r.charged; }),
      accGasF: sum(w, function (r) { return r.charged; }),
      billP: sum(p, function (r) { return r.billReal; }), billD: sum(wf, function (r) { return r.billReal; }),
      billF: sum(w, function (r) { return r.billReal; }),
      accBP: sum(p, function (r) { return boiler(koshtPlan, r, false); }), accBD: sum(wf, function (r) { return boiler(koshtFact, r, true); }),
      accBF: sum(w, function (r) { return boiler(koshtFact, r, true); }),
      costP: cp.value, costF: hasFact ? factCost : cp.value
    };
    var srcGas = wf.length === w.length ? 'факт за все месяцы' : wf.length ? 'факт ' + wf.length + ' мес. + план ' + (w.length - wf.length) + ' мес.' : 'нет факта — план';
    if (pf) { v.accBP = pf.season.accrual; v.accBF = pf.forecast.accrual; }   // начислено котельной — как в таблице «план / факт»
    if (!wf.length) { v.accGasD = ''; v.billD = ''; v.accBD = ''; }
    Object.keys(all).forEach(function (k) { if (typeof v[k] === 'number') all[k] += v[k]; });
    block(zk, v, srcGas, pf ? 'план клавка; прогноз — факт месяцев + план' : hasFact ? 'факт за сезон' : cp.src + ' (факта ещё нет)');
  });
  if (rows.length > 7) block('Все ЖК', all, '', '');
  return {
    id: 'result', title: 'Результат сезона: начислено − расход',
    note: 'Плюс — доход, минус — убыток. Газ — с НДС (в начислении и в счетах поставщика он одинаков и сокращается). ' +
      'Котельная — с НДС: план и прогноз — из таблиц «Котельная: план / факт» ниже (расход включает корректировки партнёрам); если план клавка не загружен — расход, внесённый вручную. ' +
      '«Факт на сегодня» — только месяцы с введённым счётом. «Прогноз на конец сезона» — факт там, где он есть, остальное по плану. Расход котельной — за сезон: до ввода факта берётся план.',
    headers: ['ЖК', 'Статья', 'План на сезон, грн', 'Факт на сегодня, грн', 'Прогноз на конец сезона, грн', 'Прогноз − план, грн', 'Источник'],
    formats: ['text', 'text', 'money', 'money', 'money', 'money', 'text'],
    rows: rows
  };
}

/** Строки «Результат…» выделяются как итоговые (и после фильтра). */
function repResultMarks(t) {
  var copy = {};
  Object.keys(t).forEach(function (k) { copy[k] = t[k]; });
  copy.totalIdx = [];
  t.rows.forEach(function (r, i) { if (String(r[1]).indexOf('Результат') === 0) copy.totalIdx.push(i); });
  return copy;
}

function repKoshtMonths(kosht, zk) {
  return kosht && kosht[zk] ? kosht[zk].months : 4.5;
}

function repKoshtTariff(kosht, zk) {
  return kosht && kosht[zk] ? kosht[zk].tariff : 0;
}

function repKoshtArea(kosht, zk) {
  return kosht && kosht[zk] ? kosht[zk].area : 0;
}

/** 1. Тарифы месяца (как лист ОТЧЁТ). */
function repTariffs(calc, koshtFact) {
  return {
    id: 'tariffs', title: 'Тарифы по месяцам',
    note: 'Рабочие данные: факт там, где он введён, иначе план. Колонка «Данные» показывает источник.',
    headers: ['Месяц потребления', 'Месяц квитанции', 'ЖК', 'Данные', 'Счёт поставщика, грн',
      'Содержание котельной, грн/м²', 'Газ по счётчику, грн/Гкал', 'Газ без счётчика, грн/м²', 'Газ СПЧ, грн/м²',
      'Расчётно начислено (газ), грн', 'Расхождение, грн', 'Статус'],
    formats: ['text', 'text', 'text', 'text', 'money', 'tariff', 'tariff', 'tariff', 'tariff', 'money', 'money', 'text'],
    rows: calc.map(function (r) {
      var kt = repBoilerTariff(koshtFact, r.zk, r.monthIdx, true);
      return [r.month, r.receipt, r.zk, r.source || 'план', r.billReal, engineRound(kt, 2), r.price, r.tNo, r.tSpch,
        r.charged, r.diff, r.status2];
    })
  };
}

/** 2. Отчёт по начислению: содержание котельной и газ, план / факт / отклонение. */
/**
 * devArea: { zk: [м² ноя…мар] } (или одно число на сезон) — площадь застройщика; devTariff: { zk: 'no' | 'spch' } — по какому тарифу ему начисляют; без теплосчётчиков, не участвующая в расчёте тарифов: в 1С ей начисляется
 * по тарифу без счётчика и тарифу котельной, в конце сезона начисление списывается. Колонки — для сверки с 1С.
 */
function repAccrual(planCalc, workCalc, factIdx, koshtPlan, koshtFact, devArea, devTariff) {
  devArea = devArea || {};
  devTariff = devTariff || {};
  var pIdx = repIndex(planCalc);
  var reserveAcc = {};
  var rows = workCalc.map(function (w) {
    var p = pIdx[repKey(w)] || {};
    var isFact = repHasFact(factIdx[repKey(w)]);
    // Запас = начислено жильцам по газовым тарифам − счёт поставщика (плюс — собрано больше счёта, минус — меньше)
    var reserveFact = isFact ? w.charged - w.billReal : '';
    if (isFact) reserveAcc[w.zk] = (reserveAcc[w.zk] || 0) + reserveFact;
    var boilerPlan = repBoilerTariff(koshtPlan, w.zk, w.monthIdx, false) * repKoshtArea(koshtPlan, w.zk);
    var boilerFact = repBoilerTariff(koshtFact, w.zk, w.monthIdx, true) * repKoshtArea(koshtFact, w.zk);
    var f = function (v) { return isFact ? v : ''; };
    var d = function (a, b) { return isFact ? a - b : ''; };
    var dv = devArea[w.zk];
    var dev = Array.isArray(dv) ? engineNum(dv[w.monthIdx]) : engineNum(dv);
    var devGas = dev * engineNum(devTariff[w.zk] === 'spch' ? w.tSpch : w.tNo);   // тариф застройщика: без счётчика (м²) или СПЧ
    var devBoiler = dev * repBoilerTariff(koshtFact, w.zk, w.monthIdx, true);
    return [w.month, w.zk,
      boilerPlan, isFact ? boilerFact : '', d(boilerFact, boilerPlan),
      engineNum(p.gas), f(w.gas), d(w.gas, engineNum(p.gas)),
      engineNum(p.billReal), f(w.billReal), d(w.billReal, engineNum(p.billReal)),
      engineNum(p.charged), f(w.charged), d(w.charged, engineNum(p.charged)),
      reserveFact, isFact ? reserveAcc[w.zk] : '',
      devGas, devBoiler, w.charged + boilerFact + devGas + devBoiler];
  });
  return {
    id: 'accrual', title: 'Начисление: содержание котельной и расход газа (план / факт)',
    note: 'Котельная: тариф кошториса × площадь × доля месяца (ноябрь — 50 % при 4,5 мес., 100 % при 5 мес.). Газ: объём, счёт поставщика и начислено по газовым тарифам. Факт показывается только для месяцев с введёнными счетами. ' +
      'Застройщик — площадь без счётчиков, не участвующая в расчёте тарифов («Настройки»): начисление в 1С по тарифу без счётчика и тарифу котельной, в конце сезона списывается.',
    headers: ['Месяц', 'ЖК',
      'Котельная план, грн', 'Котельная факт, грн', 'Котельная Δ, грн',
      'Газ план, тыс. м³', 'Газ факт, тыс. м³', 'Газ Δ, тыс. м³',
      'Счёт план, грн', 'Счёт факт, грн', 'Счёт Δ, грн',
      'Начислено газ план, грн', 'Начислено газ факт, грн', 'Начислено газ Δ, грн',
      'ЗАПАС факт, грн', 'ЗАПАС факт нараст., грн',
      'Застройщик: газ, грн', 'Застройщик: котельная, грн', 'Всего начислено с застройщиком (сверка с 1С), грн'],
    formats: ['text', 'text', 'money', 'money', 'money', 'num4', 'num4', 'num4',
      'money', 'money', 'money', 'money', 'money', 'money', 'money', 'money', 'money', 'money', 'money'],
    rows: rows
  };
}

/** 3. Сверхлимит: в счетах и начислено в тарифах, помесячно и нарастающим итогом. */
function repOverlimit(planIdx, workCalc, factIdx) {
  var acc = {}, season = {};
  workCalc.forEach(function (w) { season[w.zk] = (season[w.zk] || 0) + w.olReal; });
  var rows = workCalc.map(function (w) {
    var a = acc[w.zk] = acc[w.zk] || { bill: 0, charged: 0 };
    // режим месячной доли лимита: сверхлимит начислен в месяце (olVirtual), иначе — надбавка и сглаживание (olCharged)
    var charged = w.olVirtual !== null && w.olVirtual !== undefined ? w.olVirtual : w.olCharged;
    a.bill += w.olReal;
    a.charged += charged;
    var g = w.gasInfo;
    return [w.month, w.zk, w.source || 'план',
      g ? g.cum : '', g ? g.limitLeft : '',
      w.olReal, charged, a.charged - a.bill, season[w.zk] - a.charged];
  });
  return {
    id: 'overlimit', title: 'Сверхлимит газа: выставлено в счетах и начислено в тарифах',
    note: 'Данные — факт там, где счёт введён, иначе план. Начислено в тарифах = надбавка μ × Гкал по счётчикам + добавка сглаживания на квартиры без счётчиков и СПЧ. ' +
      '«Разница нараст.» = начислено с ноября − выставлено в счетах с ноября. «Осталось разнести» = сверхлимит сезона − начислено нарастающим итогом (минус — собрано больше, к возврату перерасчётом). Режим «по месячной доле лимита»: сверх накопленной доли лимита начисляется сразу по цене сверх лимита. Сравнение с планом — на вкладке «План-факт».',
    headers: ['Месяц', 'ЖК', 'Данные', 'Накоплено с ноября, тыс. м³', 'Остаток лимита, тыс. м³',
      'В счёте поставщика, грн', 'Начислено в тарифах, грн', 'Разница нараст., грн', 'Осталось разнести, грн'],
    formats: ['text', 'text', 'text', 'num4', 'num4', 'money', 'money', 'money', 'money'],
    rows: rows
  };
}

/** 4. План-факт по всем показателям. */
function repPlanFact(planIdx, workCalc, factIdx, koshtPlan, koshtFact) {
  var items = [
    ['Счёт поставщика, грн', 'billReal', 'money'],
    ['в т.ч. сверхлимит, грн', 'olReal', 'money'],
    ['Газ, тыс. м³', 'gas', 'num4'],
    ['Норматив, Гкал', 'norm', 'num3'],
    ['Гкал по кв. счётчикам', 'gkMeter', 'num3'],
    ['Цена Гкал по счётчику, грн', 'price', 'tariff'],
    ['Тариф без счётчика, грн/м²', 'tNo', 'tariff'],
    ['Тариф СПЧ, грн/м²', 'tSpch', 'tariff'],
    ['Начислено газ, грн', 'charged', 'money'],
    ['Сверхлимит начислен в тарифах, грн', 'olCharged', 'money']
  ];
  var rows = [];
  var formats = ['text', 'text', 'text', 'text', 'x', 'x', 'x', 'pct'];
  var fm = [];
  workCalc.forEach(function (w) {
    var p = planIdx[repKey(w)] || {};
    var isFact = repHasFact(factIdx[repKey(w)]);
    var boilerItems = [['Содержание котельной, грн/м²', repBoilerTariff(koshtPlan, w.zk, w.monthIdx, false),
      repBoilerTariff(koshtFact, w.zk, w.monthIdx, true), 'tariff']];
    items.map(function (it) { return [it[0], engineNum(p[it[1]]), engineNum(w[it[1]]), it[2]]; })
      .concat(boilerItems)
      .forEach(function (it) {
        var plan = it[1], fact = it[2];
        rows.push([w.month, w.zk, it[0], isFact ? 'факт' : 'нет факта', plan, isFact ? fact : '',
          isFact ? fact - plan : '', isFact && plan !== 0 ? (fact - plan) / Math.abs(plan) : '']);
        fm.push(it[3]);
      });
  });
  return {
    id: 'planfact', title: 'План-факт', note: 'План — данные и кошторис, зафиксированные при утверждении приказа. Факт — введённые счета и последняя загрузка сметы.',
    headers: ['Месяц', 'ЖК', 'Показатель', 'Факт введён', 'План', 'Факт', 'Отклонение', 'Отклонение, %'],
    formats: formats, rowFormats: fm, rows: rows
  };
}

/** 5. Детали расчёта (ключевые промежуточные величины). */
function repDetails(calc) {
  return {
    id: 'details', title: 'Детали расчёта', note: 'Промежуточные величины методики v4 (как лист ДЕТАЛИ РАСЧЁТА).',
    headers: ['Месяц', 'ЖК', 'Данные', 'Счёт, грн', 'Сверхлимит факт, грн', 'Норматив, Гкал', 'Источник норматива',
      'Гкал по кв. счётчикам', 'Объём без счётчиков + СПЧ, Гкал', 'ФСО+МЗК итог, Гкал', 'Надбавка μ, грн/Гкал',
      'Пул на без счётчиков, грн', 'Затраты без сч. до сглаживания, грн', 't0, грн/м²', 'Вес месяца', 'Λ, грн/м²',
      'Добавка сглаживания, грн', 'Цена Гкал, грн', 'Тариф без сч., грн/м²', 'Тариф СПЧ, грн/м²', 'Начислено, грн',
      'Расхождение, грн', 'Допуск, грн', 'Удельный без сч. / со сч.', 'Статус'],
    formats: ['text', 'text', 'text', 'money', 'money', 'num3', 'text', 'num4', 'num4', 'num4', 'money', 'money', 'money',
      'num4', 'num3', 'num4', 'money', 'tariff', 'tariff', 'tariff', 'money', 'money', 'money', 'num3', 'text'],
    rows: calc.map(function (r) {
      return [r.month, r.zk, r.source || 'план', r.billReal, r.olReal, r.norm, r.normSrc, r.gkMeter, r.volNo, r.fsoMzkVol, r.mu,
        r.pool, r.costNo, r.t0, r.weight, r.lambda, r.addSmooth, r.price, r.tNo, r.tSpch, r.charged, r.diff, r.tol,
        r.ratio === null ? '' : r.ratio, r.status2];
    })
  };
}

/** Таблица кошториса одного ЖК для отчёта / Excel. */
function repKoshtTable(zk, k) {
  var rows = koshtShownArticles(k).map(function (a) {
    return [a.num, a.title, a.perM2, a.perMonth, a.season].concat(a.monthly);
  });
  rows.push(['', 'Всього, без ПДВ', k.perM2.net, k.perMonth.net, k.season.net].concat(k.net));
  rows.push(['', 'ПДВ 20 %', k.perM2.vat, k.perMonth.vat, k.season.vat].concat(k.vat));
  rows.push(['', 'Всього з ПДВ', k.perM2.gross, k.perMonth.gross, k.season.gross].concat(k.gross));
  return {
    id: 'kosht_' + zk, title: 'Кошторис котельні — ' + zk,
    note: 'Площадь ' + k.area + ' м² · ' + k.months + ' міс. · тариф ' + k.tariff + ' грн/м² на місяць (у т.ч. ПДВ ' +
      k.tariffVat + '), ' + koshtNovNote(k.months) + '.',
    headers: ['№', 'Стаття витрат', 'грн/м² на місяць', 'грн на місяць', 'грн за сезон'].concat(
      ['листопад', 'грудень', 'січень', 'лютий', 'березень']),
    formats: ['text', 'text', 'tariff', 'money', 'money', 'money', 'money', 'money', 'money', 'money'],
    rows: rows
  };
}

/** Отчёты, в которых под каждым ЖК выводится строка «Итого». */
var REP_SUBTOTAL_IDS = ['tariffs', 'accrual', 'overlimit'];

/**
 * Строки «Итого» под каждым ЖК и общий итог. Деньги и объёмы суммируются; тарифы, цены и проценты — нет;
 * колонки «нараст.», «Накоплено», «Остаток», «Осталось» берутся по последнему месяцу ЖК.
 * Возвращает копию таблицы; индексы итоговых строк — в totalIdx.
 */
function repWithSubtotals(t) {
  var zkCol = t.headers.indexOf('ЖК');
  if (zkCol < 0 || !t.rows.length) return t;
  var sumFmt = ['money', 'num3', 'num4'];
  var lastOnly = /нараст|Накоплено|Остаток|Осталось/;
  var total = function (rows, label, zk) {
    var out = t.headers.map(function () { return ''; });
    out[0] = label;
    out[zkCol] = zk;
    t.headers.forEach(function (hd, c) {
      if (c === 0 || c === zkCol || sumFmt.indexOf(t.formats[c]) < 0) return;
      var nums = rows.map(function (r) { return r[c]; }).filter(function (v) { return typeof v === 'number'; });
      if (!nums.length) return;
      out[c] = lastOnly.test(hd) ? nums[nums.length - 1] : nums.reduce(function (s, x) { return s + x; }, 0);
    });
    return out;
  };
  var rows = [], totalIdx = [], groups = [], cur = null;
  t.rows.forEach(function (r) {
    if (!cur || cur.zk !== r[zkCol]) { cur = { zk: r[zkCol], rows: [] }; groups.push(cur); }
    cur.rows.push(r);
  });
  groups.forEach(function (g) {
    g.rows.forEach(function (r) { rows.push(r); });
    if (g.rows.length > 1) { totalIdx.push(rows.length); rows.push(total(g.rows, 'Итого', g.zk)); }
  });
  if (groups.length > 1) {
    totalIdx.push(rows.length);
    // общий итог: суммы по всем строкам; «нараст.» — сумма последних значений ЖК
    var lastRows = groups.map(function (g) { return g.rows[g.rows.length - 1]; });
    var all = total(t.rows, 'Итого по всем ЖК', '');
    t.headers.forEach(function (hd, c) {
      if (lastOnly.test(hd) && sumFmt.indexOf(t.formats[c]) >= 0) {
        var nums = lastRows.map(function (r) { return r[c]; }).filter(function (v) { return typeof v === 'number'; });
        all[c] = nums.length ? nums.reduce(function (s, x) { return s + x; }, 0) : '';
      }
    });
    rows.push(all);
  }
  var copy = {};
  Object.keys(t).forEach(function (k) { copy[k] = t[k]; });
  copy.rows = rows;
  copy.totalIdx = totalIdx;
  return copy;
}

/**
 * Итоги план-факта: по каждому ЖК и показателю — сумма за сезон. План — за все месяцы, факт — за месяцы с фактом,
 * отклонение — факт минус план тех же месяцев. Тарифы и цены (грн/м², грн/Гкал) не суммируются.
 */
function repPlanFactTotals(t) {
  if (!t.rows.length) return t;
  var srcFm = t.rowFormats || t.rows.map(function () { return 'money'; });
  // блоки подряд идущих строк одного ЖК; итоги по показателям — сразу под блоком ЖК
  var blocks = [], cur = null;
  t.rows.forEach(function (r, i) {
    if (!cur || cur.zk !== r[1]) { cur = { zk: r[1], idx: [] }; blocks.push(cur); }
    cur.idx.push(i);
  });
  var rows = [], fm = [], totalIdx = [];
  blocks.forEach(function (b) {
    var groups = [], gi = {};
    b.idx.forEach(function (i) {
      var r = t.rows[i], f = srcFm[i];
      rows.push(r);
      fm.push(f);
      if (f === 'tariff') return;
      if (!gi[r[2]]) { gi[r[2]] = { item: r[2], fmt: f, n: 0, plan: 0, fact: 0, planFact: 0, nFact: 0 }; groups.push(gi[r[2]]); }
      var g = gi[r[2]];
      g.n++;
      g.plan += engineNum(r[4]);
      if (r[3] === 'факт') { g.fact += engineNum(r[5]); g.planFact += engineNum(r[4]); g.nFact++; }
    });
    groups.forEach(function (g) {
      if (g.n < 2) return;
      totalIdx.push(rows.length);
      var dev = g.nFact ? g.fact - g.planFact : '';
      rows.push(['Итого', b.zk, g.item, g.nFact ? 'факт: ' + g.nFact + ' мес.' : 'нет факта', g.plan, g.nFact ? g.fact : '',
        dev, g.nFact && g.planFact !== 0 ? dev / Math.abs(g.planFact) : '']);
      fm.push(g.fmt);
    });
  });
  var copy = {};
  Object.keys(t).forEach(function (k) { copy[k] = t[k]; });
  copy.rows = rows;
  copy.rowFormats = fm;
  copy.totalIdx = totalIdx;
  copy.note = t.note + ' Итого: план — за все месяцы, факт — за месяцы с фактом, отклонение — от плана тех же месяцев; тарифы не суммируются.';
  return copy;
}
