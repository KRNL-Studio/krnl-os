/**
 * The reference template: The owner's burn tracker. Tier 1 blocks for the month's spend against a hard
 * cap, spend by category, the monthly burn line, upcoming renewals and the expense ledger, plus one
 * Tier 2 widget, the Monthly Burn and Hard-Cap Runway Gauge, which reads only what its manifest declares
 * and may only add expenses (title, amount, date) after the person confirms.
 *
 * `burnTrackerSampleData(today)` builds matching databases with six months of expenses dated relative
 * to `today`, so previews and tests always have a current month.
 *
 * This is `burn-tracker@v5` (krnl-serve's ui_templates/burn_tracker_v5.json). The core keeps v1
 * to v4 as shipped. v4 removed the sample cash balance. v5 fixes Log expense and keeps edits made
 * during a save. It upgrades earlier installs in place, keeping their ids and any cash a person set.
 * The three databases carry the columns packages/connectors writes and reads (runtime/sinks.ts): every row
 * a connector makes is keyed by `Sync key`, and `Decision`, `Owner` and `Hard cap` are people's alone. Their
 * names are the ones `resolveBindings()` binds by: Expenses, Fixed Subscriptions and Metered Infra.
 */
import { addDays, type UiDatabaseSnapshot, type UiRow } from '../resolve';
import type { UiPageSpecV1, UiWidgetDefinitionV1 } from '../schema';

export const BURN_DB = {
  expenses: 'db_burn_expenses',
  subscriptions: 'db_burn_subscriptions',
  metered: 'db_burn_metered',
} as const;

export const BURN_PROPS = {
  item: 'p_item',
  amount: 'p_amount',
  category: 'p_category',
  date: 'p_date',
  vendor: 'p_vendor',
  recurring: 'p_recurring',
  syncKey: 'p_sync_key',
  account: 'p_account',
  product: 'p_product',
  currency: 'p_currency',
  amountUsd: 'p_amount_usd',
  source: 'p_source',
  invoice: 'p_invoice',
  service: 's_service',
  cost: 's_cost',
  renews: 's_renews',
  status: 's_status',
  owner: 's_owner',
  subSyncKey: 's_sync_key',
  subCurrency: 's_currency',
  billing: 's_billing',
  lastCharged: 's_last_charged',
  subDecision: 's_decision',
  notes: 's_notes',
  meteredName: 'm_name',
  meteredSyncKey: 'm_sync_key',
  meteredProvider: 'm_provider',
  meteredAccount: 'm_account',
  month: 'm_month',
  mtdSpend: 'm_mtd',
  eomProjection: 'm_eom',
  providerCap: 'm_provider_cap',
  hardCap: 'm_hard_cap',
  meteredCurrency: 'm_currency',
  meteredOwner: 'm_owner',
  meteredDecision: 'm_decision',
  lastSynced: 'm_last_synced',
} as const;

/** A starting cap the person changes; the description calls it one they set. */
const HARD_CAP = 300_000;

// ---------------------------------------------------------------------------------------------------------
// The widget

const GAUGE_HTML = String.raw`<style>
.w{display:flex;flex-direction:column;gap:12px;padding:2px}
.top{display:flex;gap:20px;align-items:center;flex-wrap:wrap}
.gauge{width:184px;height:104px;flex:none}
.pct{font-family:var(--font-mono);font-size:var(--text-xl);font-weight:600;fill:var(--foreground)}
.sub{font-size:var(--text-2xs);fill:var(--muted-foreground)}
.facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 20px;flex:1;min-width:200px;margin:0}
.facts dt{font-size:var(--text-xs);color:var(--muted-foreground)}
.facts dd{margin:2px 0 0;font-family:var(--font-mono);font-size:var(--text-md);font-variant-numeric:tabular-nums;color:var(--foreground)}
.warn{color:var(--warning-fg)!important}
.breach{color:var(--danger-fg)!important}
.note{margin:0;font-size:var(--text-xs);color:var(--muted-foreground)}
.add{display:flex;gap:6px;flex-wrap:wrap;align-items:center;border-top:1px solid var(--border);padding-top:10px}
.add input{font:inherit;font-size:var(--text-sm);height:28px;padding:0 8px;border:1px solid var(--input);border-radius:var(--radius-md);background:var(--background);color:var(--foreground);min-width:0;flex:1 1 120px}
.add input.amt{flex:0 1 110px;font-family:var(--font-mono)}
.add button{font:inherit;font-size:var(--text-sm);font-weight:500;height:28px;padding:0 10px;border:0;border-radius:var(--radius-md);background:var(--primary-fill);color:var(--primary-foreground);cursor:pointer}
.add button:disabled{background:var(--muted);color:var(--muted-foreground);cursor:default}
</style>
<div class="w">
  <div class="top">
    <svg class="gauge" viewBox="0 0 184 104" role="img" aria-labelledby="g-title">
      <title id="g-title">Spend this month against the hard cap</title>
      <path d="M12 94 A80 80 0 0 1 172 94" fill="none" style="stroke:var(--ink-100)" stroke-width="12" stroke-linecap="round"/>
      <path id="g-arc" d="M12 94 A80 80 0 0 1 172 94" fill="none" style="stroke:var(--ink-700)" stroke-width="12" stroke-linecap="round" pathLength="100" stroke-dasharray="0 100"/>
      <text id="g-pct" class="pct" x="92" y="84" text-anchor="middle">0%</text>
      <text class="sub" x="92" y="100" text-anchor="middle">of hard cap</text>
    </svg>
    <dl class="facts">
      <div><dt>Spent this month</dt><dd id="f-spend">-</dd></div>
      <div><dt>Hard cap</dt><dd id="f-cap">-</dd></div>
      <div><dt id="f-left-label">Left this month</dt><dd id="f-left">-</dd></div>
      <div><dt>Average burn, last 3 months</dt><dd id="f-burn">-</dd></div>
      <div><dt>Cash in bank</dt><dd id="f-cash">-</dd></div>
      <div><dt>Runway</dt><dd id="f-runway">-</dd></div>
    </dl>
  </div>
  <p class="note" id="g-note"></p>
  <div class="add">
    <input id="q-item" aria-label="Item" placeholder="What was it?">
    <input id="q-amount" class="amt" aria-label="Amount in rupees" inputmode="decimal" placeholder="Amount">
    <button id="q-go" type="button">Log expense</button>
    <span id="q-msg" class="note" role="status"></span>
  </div>
</div>
<script>
(function () {
  var inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
  var $ = function (id) { return document.getElementById(id); };
  var latest = null;
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function today() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function dayOf(v) {
    if (typeof v === 'string') return v.slice(0, 10);
    if (v && typeof v === 'object' && typeof v.start === 'string') return v.start.slice(0, 10);
    return null;
  }
  function col(read, type) {
    for (var i = 0; read && i < read.columns.length; i++) if (read.columns[i].type === type) return read.columns[i].propertyId;
    return null;
  }
  function render(r) {
    latest = r;
    var spend = r.monthSpend && typeof r.monthSpend.value === 'number' ? r.monthSpend.value : 0;
    var cap = r.hardCap && typeof r.hardCap.value === 'number' ? r.hardCap.value : 0;
    var cash = r.cashInBank && typeof r.cashInBank.value === 'number' ? r.cashInBank.value : null;
    var ratio = cap > 0 ? spend / cap : 0;
    var state = ratio >= 1 ? 'breach' : ratio >= 0.8 ? 'warn' : 'ok';
    var arc = $('g-arc');
    arc.setAttribute('stroke-dasharray', Math.min(ratio, 1) * 100 + ' 100');
    arc.style.stroke = state === 'breach' ? 'var(--danger-fg)' : state === 'warn' ? 'var(--warning-fg)' : 'var(--ink-700)';
    $('g-pct').textContent = cap > 0 ? Math.round(ratio * 100) + '%' : '?';
    $('f-spend').textContent = inr.format(spend);
    $('f-spend').className = state === 'ok' ? '' : state;
    $('f-cap').textContent = cap > 0 ? inr.format(cap) : 'Not confirmed';
    $('f-left-label').textContent = cap > 0 && spend > cap ? 'Over cap by' : 'Left this month';
    $('f-left').textContent = cap > 0 ? inr.format(Math.abs(cap - spend)) : 'Not enough data';
    $('f-left').className = cap > 0 && spend > cap ? 'breach' : '';

    // Average of the last three full months, from the expense rows the widget was given.
    var rows = r.expenses ? r.expenses.rows : [];
    var amountId = col(r.expenses, 'number');
    var dateId = col(r.expenses, 'date');
    var thisMonth = today().slice(0, 7);
    var months = {};
    for (var i = 0; i < rows.length; i++) {
      var d = dayOf(rows[i].values[dateId]);
      var a = rows[i].values[amountId];
      if (!d || typeof a !== 'number' || d.slice(0, 7) >= thisMonth) continue;
      months[d.slice(0, 7)] = (months[d.slice(0, 7)] || 0) + a;
    }
    var keys = Object.keys(months).sort().slice(-3);
    var burn = 0;
    for (var k = 0; k < keys.length; k++) burn += months[keys[k]];
    burn = keys.length ? burn / keys.length : 0;
    $('f-burn').textContent = burn ? inr.format(burn) : 'Not enough data';
    $('f-cash').textContent = cash !== null ? inr.format(cash) : 'Not set';
    var runway = cash !== null && burn > 0 ? cash / burn : null;
    $('f-runway').textContent = runway !== null ? runway.toFixed(1) + ' months' : 'Not enough data';
    $('f-runway').className = runway === null ? '' : runway < 6 ? 'breach' : runway < 12 ? 'warn' : '';
    $('g-note').textContent = cap <= 0 ? 'Confirm or change the starting cap to compare spending.' : state === 'breach'
      ? 'This month is over the hard cap. Pause discretionary spend.'
      : state === 'warn'
        ? 'This month is close to the hard cap.'
        : 'Spend is within the hard cap.';
    $('q-go').disabled = !(r.expenses && col(r.expenses, 'title') && amountId && dateId);
  }
  function canonicalDecimal(s) {
    var neg = s.charAt(0) === '-';
    var body = neg ? s.slice(1) : s;
    var parts = body.toLowerCase().split('e');
    var exp = parts[1] ? Number(parts[1]) : 0;
    var num = parts[0].split('.');
    var whole = num[0];
    var frac = num[1] || '';
    var digits = whole + frac;
    var point = whole.length + exp;
    if (point <= 0) {
      while (point < 0) { digits = '0' + digits; point++; }
    } else if (point > digits.length) {
      while (digits.length < point) digits += '0';
    }
    var intPart = digits.slice(0, point).replace(/^0+/, '') || '0';
    var fracPart = digits.slice(point).replace(/0+$/, '');
    if (intPart === '0' && !fracPart) return '0';
    return (neg ? '-' : '') + intPart + (fracPart ? '.' + fracPart : '');
  }
  function parseAmount(text) {
    var t = text.trim();
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?: \d{3})+)(?:\.\d+)?$/.test(t)) return null;
    var raw = t.replace(/[ ,]/g, '');
    var n = Number(raw);
    if (!Number.isFinite(n) || n <= 0 || n > Number.MAX_SAFE_INTEGER) return null;
    return canonicalDecimal(raw) === canonicalDecimal(String(n)) ? n : null;
  }
  $('q-go').addEventListener('click', function () {
    var r = latest;
    var rawItem = $('q-item').value;
    var rawAmount = $('q-amount').value;
    var item = rawItem.trim();
    var amount = parseAmount(rawAmount);
    if (!r || !item || !rawAmount.trim()) { $('q-msg').textContent = 'Add an item and an amount.'; return; }
    if (amount === null) { $('q-msg').textContent = 'Enter a positive amount such as 1250, 1,250 or 12.50.'; return; }
    var values = {};
    values[col(r.expenses, 'title')] = item;
    values[col(r.expenses, 'number')] = amount;
    values[col(r.expenses, 'date')] = { start: today() };
    $('q-go').disabled = true;
    $('q-msg').textContent = 'Waiting for you to confirm';
    window.krnlWidget.requestAction({ type: 'db_row_create', databaseId: r.expenses.database.id, values: values }).then(function (res) {
      $('q-go').disabled = false;
      $('q-msg').textContent = res.ok ? 'Logged.' : res.error === 'Cancelled' ? '' : res.error || 'Not logged.';
      if (res.ok) {
        if ($('q-item').value === rawItem) $('q-item').value = '';
        if ($('q-amount').value === rawAmount) $('q-amount').value = '';
      }
    });
  });
  window.krnlWidget.onData(render);
})();
</script>`;

export const burnRunwayGaugeWidget: UiWidgetDefinitionV1 = {
  id: 'widget_burn_runway_gauge',
  manifest: {
    manifestVersion: 1,
    slug: 'burn-runway-gauge',
    name: 'Monthly Burn and Hard-Cap Runway Gauge',
    version: '1.0.0',
    description: "This month's spend against the hard cap, the three-month average burn and the runway it leaves.",
    reads: [
      { key: 'monthSpend', kind: 'aggregate', description: 'Total spend this month' },
      { key: 'hardCap', kind: 'value', description: 'The monthly hard cap in rupees' },
      { key: 'cashInBank', kind: 'value', description: 'Cash in the bank in rupees' },
      { key: 'expenses', kind: 'rows', description: 'Recent expenses: item, amount and date' },
    ],
    allowedActions: [
      { type: 'db_row_create', databaseId: BURN_DB.expenses, propertyIds: [BURN_PROPS.item, BURN_PROPS.amount, BURN_PROPS.date] },
    ],
  },
  htmlBundle: GAUGE_HTML,
};

// ---------------------------------------------------------------------------------------------------------
// The page

const P = BURN_PROPS;
const thisMonth = { propertyId: P.date, op: 'in_current_month' } as const;

export const burnTrackerTemplateV1: UiPageSpecV1 = {
  specVersion: 1,
  id: 'page_burn_tracker',
  title: 'Burn tracker',
  description: 'See monthly spending and renewals. You can change the starting cap.',
  templateKey: 'burn_tracker',
  locale: 'en-IN',
  embeddable: { allowed: true, blockIds: ['kpi_month_spend', 'widget_runway', 'chart_by_category', 'calendar_renewals'] },
  widgets: [burnRunwayGaugeWidget],
  root: {
    type: 'stack',
    id: 'root',
    gap: 'lg',
    children: [
      {
        type: 'grid',
        id: 'kpis',
        columns: 4,
        children: [
          {
            type: 'kpi_card',
            id: 'kpi_month_spend',
            title: 'Spent this month',
            databaseId: BURN_DB.expenses,
            propertyId: P.amount,
            aggregation: 'sum',
            format: 'currency_inr',
            filter: thisMonth,
            capTarget: { value: HARD_CAP, warnAt: 0.8, label: 'Hard cap', unconfirmed: true },
          },
          {
            type: 'kpi_card',
            id: 'kpi_last_month',
            title: 'Last month',
            databaseId: BURN_DB.expenses,
            propertyId: P.amount,
            aggregation: 'sum',
            format: 'currency_inr',
            filter: { propertyId: P.date, op: 'in_previous_month' },
          },
          {
            type: 'kpi_card',
            id: 'kpi_recurring',
            title: 'Subscriptions per month',
            databaseId: BURN_DB.subscriptions,
            propertyId: P.cost,
            aggregation: 'sum',
            format: 'currency_inr',
            filter: { propertyId: P.status, op: 'none_of', value: ['st_cancelled'] },
          },
          {
            type: 'kpi_card',
            id: 'kpi_count',
            title: 'Expenses this month',
            databaseId: BURN_DB.expenses,
            aggregation: 'count',
            format: 'number',
            filter: thisMonth,
          },
        ],
      },
      {
        type: 'grid',
        id: 'insights',
        columns: 2,
        children: [
          {
            type: 'embedded_widget',
            id: 'widget_runway',
            title: 'Runway',
            widgetSlug: 'burn-runway-gauge',
            height: 300,
            bindings: {
              monthSpend: { kind: 'aggregate', databaseId: BURN_DB.expenses, propertyId: P.amount, aggregation: 'sum', format: 'currency_inr', filter: thisMonth },
              hardCap: { kind: 'value', valueType: 'number', value: HARD_CAP, unconfirmed: true },
              // Nobody's cash is known when the page is made, so none is bound and the gauge says Not set.
              cashInBank: { kind: 'value', valueType: 'number', value: null },
              expenses: {
                kind: 'rows',
                databaseId: BURN_DB.expenses,
                propertyIds: [P.item, P.amount, P.date],
                filter: { propertyId: P.date, op: 'within_past_days', value: 200 },
                sort: [{ propertyId: P.date, direction: 'desc' }],
                limit: 500,
              },
            },
          },
          {
            type: 'chart_block',
            id: 'chart_by_category',
            title: 'This month by category',
            databaseId: BURN_DB.expenses,
            chartType: 'bar',
            groupByPropertyId: P.category,
            valuePropertyId: P.amount,
            aggregation: 'sum',
            format: 'currency_inr',
            filter: thisMonth,
          },
          {
            type: 'chart_block',
            id: 'chart_monthly',
            title: 'Monthly burn',
            databaseId: BURN_DB.expenses,
            chartType: 'line',
            groupByPropertyId: P.date,
            valuePropertyId: P.amount,
            aggregation: 'sum',
            format: 'currency_inr',
          },
          {
            type: 'calendar_view',
            id: 'calendar_renewals',
            title: 'Upcoming renewals',
            databaseId: BURN_DB.subscriptions,
            datePropertyId: P.renews,
            titlePropertyId: P.service,
            badgePropertyId: P.status,
            filter: { propertyId: P.status, op: 'none_of', value: ['st_cancelled'] },
            windowDays: 45,
          },
        ],
      },
      {
        type: 'section',
        id: 'ledger',
        title: 'Ledger',
        description: 'Every expense this month, newest first.',
        children: [
          {
            type: 'tabs',
            id: 'ledger_tabs',
            tabs: [
              {
                id: 'tab_expenses',
                label: 'Expenses',
                children: [
                  {
                    type: 'data_table',
                    id: 'table_expenses',
                    databaseId: BURN_DB.expenses,
                    propertyIds: [P.item, P.vendor, P.category, P.date, P.amount],
                    filter: thisMonth,
                    sort: [{ propertyId: P.date, direction: 'desc' }],
                    showTotals: true,
                  },
                ],
              },
              {
                id: 'tab_categories',
                label: 'By category',
                children: [
                  {
                    type: 'board_view',
                    id: 'board_categories',
                    databaseId: BURN_DB.expenses,
                    groupByPropertyId: P.category,
                    cardPropertyIds: [P.amount, P.date],
                    filter: thisMonth,
                  },
                ],
              },
              {
                id: 'tab_subscriptions',
                label: 'Subscriptions',
                children: [
                  {
                    type: 'data_table',
                    id: 'table_subscriptions',
                    databaseId: BURN_DB.subscriptions,
                    propertyIds: [P.service, P.status, P.owner, P.renews, P.cost],
                    sort: [{ propertyId: P.renews, direction: 'asc' }],
                    showTotals: true,
                  },
                ],
              },
              {
                id: 'tab_metered',
                label: 'Metered infra',
                children: [
                  {
                    type: 'data_table',
                    id: 'table_metered',
                    databaseId: BURN_DB.metered,
                    propertyIds: [P.meteredName, P.meteredProvider, P.month, P.mtdSpend, P.eomProjection, P.hardCap],
                    sort: [{ propertyId: P.month, direction: 'desc' }],
                    showTotals: true,
                  },
                ],
              },
            ],
          },
          {
            type: 'action_button',
            id: 'action_log_expense',
            label: 'Log an expense',
            action: { type: 'db_row_create', databaseId: BURN_DB.expenses, values: {} },
          },
        ],
      },
    ],
  },
};

// ---------------------------------------------------------------------------------------------------------
// Sample data

const CATEGORY_OPTIONS = [
  { id: 'cat_infra', name: 'Infrastructure', color: 'teal' },
  { id: 'cat_software', name: 'Software', color: 'info' },
  { id: 'cat_team', name: 'Team', color: 'review' },
  { id: 'cat_marketing', name: 'Marketing', color: 'orange' },
  { id: 'cat_other', name: 'Other', color: 'neutral' },
];

const STATUS_OPTIONS = [
  { id: 'st_active', name: 'Active', color: 'done' },
  { id: 'st_trial', name: 'Trial', color: 'progress' },
  { id: 'st_cancelled', name: 'Cancelled', color: 'backlog' },
];

const BILLING_OPTIONS = [
  { id: 'bill_monthly', name: 'Monthly', color: 'info' },
  { id: 'bill_quarterly', name: 'Quarterly', color: 'review' },
  { id: 'bill_yearly', name: 'Yearly', color: 'teal' },
  { id: 'bill_weekly', name: 'Weekly', color: 'orange' },
];

const inr = { format: 'currency', currency: '₹' } as const;

/** A month's spend, before scaling: item, vendor, category, amount, recurring. */
const MONTHLY: [string, string, string, number, boolean][] = [
  ['Cloud hosting', 'Amazon Web Services', 'cat_infra', 62_000, true],
  ['Frontend hosting', 'Vercel', 'cat_infra', 4_200, true],
  ['Database', 'Supabase', 'cat_infra', 2_100, true],
  ['Design contractor', 'Studio North', 'cat_team', 85_000, false],
  ['Design tools', 'Figma', 'cat_software', 3_800, true],
  ['Search ads', 'Google Ads', 'cat_marketing', 40_000, false],
  ['Co-working desk', 'WeWork', 'cat_other', 18_000, true],
  ['AI subscriptions', 'Anthropic', 'cat_software', 17_000, true],
];
/** Five months ago to this month: the burn grows, and this month runs close to the cap. */
const SCALE = [0.78, 0.84, 0.9, 0.96, 1.02, 1.12];

export function burnTrackerSampleData(today: string): UiDatabaseSnapshot[] {
  const [y, m, d] = today.split('-').map(Number);
  const expenses: UiRow[] = [];
  SCALE.forEach((scale, i) => {
    const back = SCALE.length - 1 - i;
    const first = new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 10);
    MONTHLY.forEach(([item, vendor, category, amount, recurring], j) => {
      // This month's rows are never in the future.
      const day = Math.min(2 + j * 3, back === 0 ? d : 28);
      expenses.push({
        id: `exp_${i}_${j}`,
        values: {
          [P.item]: item,
          [P.vendor]: vendor,
          [P.category]: category,
          [P.amount]: Math.round((amount * scale) / 100) * 100,
          [P.date]: addDays(first, day - 1),
          [P.recurring]: recurring,
        },
      });
    });
  });
  const sub = (id: string, service: string, cost: number, days: number, status: string, owner: string): UiRow => ({
    id,
    values: { [P.service]: service, [P.cost]: cost, [P.renews]: addDays(today, days), [P.status]: status, [P.owner]: owner },
  });
  const month = today.slice(0, 7);
  const metered = (id: string, provider: string, account: string, mtd: number, eom: number, cap: number): UiRow => ({
    id,
    values: {
      [P.meteredName]: `${provider} · ${account} · ${month}`,
      [P.meteredSyncKey]: `metered:${provider.toLowerCase()}:${account}:${month}`,
      [P.meteredProvider]: provider,
      [P.meteredAccount]: account,
      [P.month]: month,
      [P.mtdSpend]: mtd,
      [P.eomProjection]: eom,
      [P.hardCap]: cap,
      [P.meteredCurrency]: 'INR',
      [P.lastSynced]: today,
    },
  });
  return [
    {
      id: BURN_DB.expenses,
      name: 'Expenses',
      properties: [
        { id: P.item, name: 'Name', type: 'title' },
        { id: P.vendor, name: 'Provider', type: 'text' },
        { id: P.category, name: 'Category', type: 'select', settings: { options: CATEGORY_OPTIONS } },
        { id: P.date, name: 'Date', type: 'date' },
        { id: P.amount, name: 'Amount', type: 'number', settings: inr },
        { id: P.recurring, name: 'Recurring', type: 'checkbox' },
        { id: P.syncKey, name: 'Sync key', type: 'text' },
        { id: P.account, name: 'Account', type: 'text' },
        { id: P.product, name: 'Product', type: 'text' },
        { id: P.currency, name: 'Currency', type: 'text' },
        { id: P.amountUsd, name: 'Amount (USD)', type: 'number', settings: { format: 'currency', currency: '$' } },
        { id: P.source, name: 'Source', type: 'text' },
        { id: P.invoice, name: 'Invoice', type: 'text' },
      ],
      rows: expenses,
    },
    {
      id: BURN_DB.subscriptions,
      name: 'Fixed Subscriptions',
      properties: [
        { id: P.service, name: 'Name', type: 'title' },
        { id: P.status, name: 'Status', type: 'select', settings: { options: STATUS_OPTIONS } },
        { id: P.owner, name: 'Owner', type: 'text' },
        { id: P.renews, name: 'Renews on', type: 'date' },
        { id: P.cost, name: 'Amount', type: 'number', settings: inr },
        { id: P.subSyncKey, name: 'Sync key', type: 'text' },
        { id: P.subCurrency, name: 'Currency', type: 'text' },
        { id: P.billing, name: 'Billing', type: 'select', settings: { options: BILLING_OPTIONS } },
        { id: P.lastCharged, name: 'Last charged', type: 'date' },
        { id: P.subDecision, name: 'Decision', type: 'text' },
        { id: P.notes, name: 'Notes', type: 'text' },
      ],
      rows: [
        sub('sub_domain', 'krnl.studio domain', 1_200, -3, 'st_active', 'Rohan'),
        sub('sub_aws', 'Amazon Web Services', 62_000, 0, 'st_active', 'Rohan'),
        sub('sub_figma', 'Figma', 3_800, 2, 'st_active', 'Design'),
        sub('sub_linear', 'Linear', 2_400, 5, 'st_trial', 'Rohan'),
        sub('sub_anthropic', 'Anthropic', 17_000, 14, 'st_active', 'Rohan'),
        sub('sub_wework', 'WeWork', 18_000, 30, 'st_active', 'Office'),
        sub('sub_notion', 'Notion', 1_600, 9, 'st_cancelled', 'Rohan'),
      ],
    },
    {
      id: BURN_DB.metered,
      name: 'Metered Infra',
      properties: [
        { id: P.meteredName, name: 'Name', type: 'title' },
        { id: P.meteredSyncKey, name: 'Sync key', type: 'text' },
        { id: P.meteredProvider, name: 'Provider', type: 'text' },
        { id: P.meteredAccount, name: 'Account', type: 'text' },
        { id: P.month, name: 'Month', type: 'text' },
        { id: P.mtdSpend, name: 'MTD spend', type: 'number', settings: inr },
        { id: P.eomProjection, name: 'EOM projection', type: 'number', settings: inr },
        { id: P.providerCap, name: 'Provider cap', type: 'number', settings: inr },
        { id: P.hardCap, name: 'Hard cap', type: 'number', settings: inr },
        { id: P.meteredCurrency, name: 'Currency', type: 'text' },
        { id: P.meteredOwner, name: 'Owner', type: 'text' },
        { id: P.meteredDecision, name: 'Decision', type: 'text' },
        { id: P.lastSynced, name: 'Last synced', type: 'date' },
      ],
      rows: [
        metered('met_github', 'GitHub', 'krnl', 4_100, 6_800, 10_000),
        metered('met_vercel', 'Vercel', 'krnl', 3_200, 5_300, 8_000),
      ],
    },
  ];
}

// The saved v5 bundle is immutable. Only the original gauge gets this
// stylesheet, so an author's own markup and spacing stay intact.
export function withGaugeLayout(html: string): string {
  if (html !== GAUGE_HTML) return html;
  return html + `<style>
.w{gap:calc(3 * var(--spacing));padding:calc(.5 * var(--spacing))}
.top{gap:calc(5 * var(--spacing))}
.facts{gap:calc(2.5 * var(--spacing)) calc(5 * var(--spacing))}
.facts dd{margin-top:calc(.5 * var(--spacing))}
.add{gap:calc(1.5 * var(--spacing));padding-top:calc(2.5 * var(--spacing))}
.add input,.add button{height:var(--h-28)}
.add input{padding-inline:calc(2 * var(--spacing))}
.add button{padding-inline:calc(2.5 * var(--spacing))}
</style>`;
}
