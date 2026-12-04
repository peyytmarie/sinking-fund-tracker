'use strict';

/* =========================================================================
   Sinking Fund Tracker
   All data lives in the browser's localStorage. Use Settings → Export
   backup regularly; the JSON file is the only copy outside this browser.
   ========================================================================= */

const STORAGE_KEY = 'sinkingFund.v1';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EPS = 0.005;

// ---------- small helpers ----------
const peso = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' });
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const fmt = n => peso.format(round2(n || 0));
const sum = (arr, f) => arr.reduce((a, x) => a + (Number(f(x)) || 0), 0);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const toISO = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayISO = () => toISO(new Date());
const parseISO = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const fmtDate = s => s ? parseISO(s).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' }) : '';
const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.ts || 0) - (b.ts || 0));

function addMonths(iso, n) {
  const d = parseISO(iso);
  const day = d.getDate();
  const t = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();
  t.setDate(Math.min(day, last));
  return toISO(t);
}

// ---------- state ----------
function defaultState() {
  return {
    version: 1,
    settings: {
      fundName: 'Sinking Fund',
      year: new Date().getFullYear(),
      perHead: 300, // minimum contribution per head per payday
      frequency: 'semimonthly', // or 'monthly'
      startMonth: 1,
      endMonth: 11, // last contribution month; December is for the year-end party and share-out
      rates: { 1: 5, 2: 4, 3: 3 }, // % per month, by term in months
      retentionPct: 10,
      reservePct: 20, // share of cash on hand that is never lent out
      openingByYear: {}, // { "2026": 1234.5 } carry-over brought into that year
    },
    members: [],       // { id, name, heads, joined, notes, ts }
    contributions: [], // { id, memberId, date, amount, note, ts }
    loans: [],         // { id, memberId, date, principal, term, rate, note, ts }
    payments: [],      // { id, loanId, date, amount, note, ts }
    others: [],        // { id, date, type: 'in'|'out', amount, description, ts }
    deductions: [],    // { id, date, amount, description, memberIds, ts } money taken out of the fund for a group purpose; memberIds = who shares it (empty = everyone)
    topups: [],        // { id, memberId, date, amount, note, ts } money a member pays in to cover what they owe after deductions
    history: [],       // closed-year snapshots
  };
}

function normalize(s) {
  const d = defaultState();
  const settings = { ...d.settings, ...(s.settings || {}) };
  settings.rates = { ...d.settings.rates, ...((s.settings || {}).rates || {}) };
  settings.openingByYear = { ...((s.settings || {}).openingByYear || {}) };
  return { ...d, ...s, settings };
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normalize(JSON.parse(raw));
  } catch (e) { console.error('Could not load saved data', e); }
  return defaultState();
}

let state = load();

// Online mode (see cloud.js). Without Firebase config the app stays local-only and fully editable.
// In online mode the fund is private: only signed-in admins and allowed viewers can load it.
const cloud = { enabled: false, ready: true, canEdit: false, user: null, error: '', needSignIn: false, denied: false, viewers: [] };
const canEdit = () => !cloud.enabled || cloud.canEdit;

function save() {
  state.updatedAt = new Date().toISOString();
  if (!cloud.enabled) return localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  // Online: nothing is cached in the browser, so no fund data is left behind after signing out.
  if (cloud.canEdit && window.cloudSave) window.cloudSave(state).catch(err => alert('Could not save online: ' + err.message));
}

// Hooks used by cloud.js
window.sfApp = {
  setCloud(patch) {
    if (patch.enabled && !cloud.enabled) { localStorage.removeItem(STORAGE_KEY); state = defaultState(); }
    Object.assign(cloud, patch);
    render();
  },
  applyRemote(data) {
    state = data ? normalize(data) : defaultState();
    render();
  },
};
function commit(msg) { save(); render(); if (msg) toast(msg); }

const S = () => state.settings;
const Y = () => String(S().year);
const inYear = r => r.date && r.date.slice(0, 4) === Y();
const memberById = id => state.members.find(m => m.id === id);
const memberName = id => memberById(id)?.name || '(removed member)';
// A member whose start date is in a later year is "joining next cycle": they don't count in this year's
// heads, dues, interest sharing or payouts, and become active automatically when that year comes.
const startYear = m => (m.joined ? Number(m.joined.slice(0, 4)) : 0);
const isActive = m => startYear(m) <= Number(Y());
const activeMembers = () => state.members.filter(isActive);
const upcomingMembers = () => state.members.filter(m => !isActive(m));
const openingCarryOver = () => Number(S().openingByYear[Y()] || 0);
const rateFor = term => Number(S().rates[term] || 0);
const reservePct = () => Number(S().reservePct ?? 20);
/** Cash that can be lent right now: cash on hand minus the reserve (never below zero). */
const loanableOf = c => {
  const reserve = round2(Math.max(0, c.cash) * reservePct() / 100);
  return { cash: c.cash, reserve, amount: round2(Math.max(0, c.cash - reserve)) };
};
const minDues = m => round2((Number(m.heads) || 0) * S().perHead);
/** What a member pays each payday: their chosen amount, never below the minimum for their heads. */
const duesOf = m => Math.max(round2(Number(m.amount) || 0), minDues(m));
const perPayday = () => (S().frequency === 'monthly' ? 'month' : 'payday');
const endMonth = () => Number(S().endMonth) || 12;
// Loans must be fully repaid by the end of the last contribution month, so nothing is still owed in December.
const loanDeadline = date => toISO(new Date(Number(date.slice(0, 4)), endMonth(), 0));
const lastLoanDate = date => toISO(new Date(Number(date.slice(0, 4)), endMonth() - 1, 0));
/** Longest term (months) a loan released on `date` can have and still be paid off by the deadline; 0 = too late. */
const maxTermFor = date => [3, 2, 1].find(t => addMonths(date, t) <= loanDeadline(date)) || 0;
function loanTermProblem(date, term) {
  const max = maxTermFor(date);
  if (!max) return `Loans close on ${fmtDate(lastLoanDate(date))} so everything is paid by ${fmtDate(loanDeadline(date))}.`;
  if (term > max) return `A loan released on ${fmtDate(date)} can be at most ${max} month${max > 1 ? 's' : ''} so it's paid by ${fmtDate(loanDeadline(date))}.`;
  return '';
}

// Paydays are keyed "2026-06-2" (June, 2nd payday). A contribution's `period` says which payday it pays for,
// which can differ from the date it was paid (late payments). Monthly funds use "-1" only.
const isMonthly = () => S().frequency === 'monthly';
const paydayFromDate = iso => `${iso.slice(0, 7)}-${isMonthly() || Number(iso.slice(8, 10)) <= 15 ? 1 : 2}`;
const periodOf = c => c.period || paydayFromDate(c.date);
function paydayLabel(p) {
  const [y, m, n] = p.split('-');
  return isMonthly() ? `${MONTHS[m - 1]} ${y}` : `${MONTHS[m - 1]} ${n === '1' ? '1st' : '2nd'}`;
}
function paydayDueDate(p) {
  const [y, m, n] = p.split('-').map(Number);
  return n === 1 && !isMonthly() ? `${y}-${pad(m)}-15` : toISO(new Date(y, m, 0));
}
function paydaysOfYear() {
  const out = [];
  for (let m = Number(S().startMonth) || 1; m <= endMonth(); m++) for (const n of isMonthly() ? [1] : [1, 2]) out.push(`${Y()}-${pad(m)}-${n}`);
  return out;
}
/** Paydays due so far that a member hasn't fully covered, with the shortfall for each. */
function unpaidPaydays(m, asOf = todayISO()) {
  if (!isActive(m)) return [];
  const joined = m.joined && m.joined.slice(0, 4) === Y() ? `${m.joined.slice(0, 7)}-01` : '';
  const mine = state.contributions.filter(c => c.memberId === m.id);
  return paydaysOfYear()
    .filter(p => paydayDueDate(p) <= asOf && (!joined || paydayDueDate(p) >= joined))
    .map(p => ({ p, short: round2(duesOf(m) - sum(mine.filter(c => periodOf(c) === p), c => c.amount)) }))
    .filter(x => x.short > EPS);
}
function paydayOptions(selected) {
  const list = paydaysOfYear();
  if (selected && !list.includes(selected)) list.unshift(selected);
  return list.map(p => `<option value="${p}" ${p === selected ? 'selected' : ''}>${paydayLabel(p)}${p.slice(0, 4) !== Y() ? ' ' + p.slice(0, 4) : ''}</option>`).join('');
}

// ---------- calculations ----------
function loanInfo(loan, asOf = todayISO()) {
  const principal = Number(loan.principal);
  const interest = round2(principal * loan.rate / 100 * loan.term);
  const totalDue = round2(principal + interest);
  const installment = round2(totalDue / loan.term);
  const pays = state.payments.filter(p => p.loanId === loan.id).sort(byDate);
  const paid = round2(sum(pays, p => p.amount));
  const applied = Math.min(paid, totalDue);
  const balance = round2(Math.max(0, totalDue - paid));
  // Each payment is split between principal and interest in the same ratio as the loan itself.
  const interestShare = totalDue > 0 ? interest / totalDue : 0;
  const interestPaid = round2(applied * interestShare);
  const principalPaid = round2(applied - interestPaid);

  const schedule = [];
  let cum = 0;
  for (let i = 1; i <= loan.term; i++) {
    const amount = i === loan.term ? round2(totalDue - installment * (loan.term - 1)) : installment;
    cum = round2(cum + amount);
    schedule.push({ no: i, date: addMonths(loan.date, i), amount, cum });
  }
  const nextDue = schedule.find(s => paid < s.cum - EPS) || null;
  const dueNow = round2(Math.max(0, sum(schedule.filter(s => s.date <= asOf), s => s.amount) - paid));
  const status = balance <= EPS ? 'paid' : (nextDue && nextDue.date < asOf ? 'overdue' : 'active');

  return {
    loan, principal, interest, totalDue, installment, pays, paid, balance,
    interestShare, interestPaid, principalPaid,
    principalBalance: round2(principal - principalPaid),
    interestBalance: round2(interest - interestPaid),
    schedule, nextDue, dueNow, status,
    maturity: schedule[schedule.length - 1].date,
  };
}

/**
 * Number of contribution periods whose due date has arrived in the active year as of `asOf`.
 * Monthly dues fall due at month end; semi-monthly on the 15th and at month end.
 */
function periodsDue(asOf, joined) {
  const year = Number(Y());
  let startM = Number(S().startMonth) || 1;
  if (joined) {
    const jy = Number(joined.slice(0, 4));
    if (jy > year) return 0;
    if (jy === year) startM = Math.max(startM, Number(joined.slice(5, 7)));
  }
  let count = 0;
  for (let m = startM; m <= endMonth(); m++) {
    const lastDay = new Date(year, m, 0).getDate();
    const dueDays = S().frequency === 'monthly' ? [lastDay] : [15, lastDay];
    for (const day of dueDays) if (`${year}-${pad(m)}-${pad(day)}` <= asOf) count++;
  }
  return count;
}

/** Active members who share a deduction: the ones picked for it, or everyone if none were picked. */
function deductionSharers(x, members = activeMembers()) {
  const picked = members.filter(m => (x.memberIds || []).includes(m.id));
  return picked.length ? picked : members;
}

function compute({ includeRemainingDues = false } = {}) {
  const s = S();
  const today = todayISO();
  const members = activeMembers();
  const totalHeads = sum(members, m => m.heads);
  const loanInfos = state.loans.map(l => loanInfo(l, today));
  const infoById = new Map(loanInfos.map(li => [li.loan.id, li]));

  const contribsY = state.contributions.filter(inYear);
  const loansY = state.loans.filter(inYear);
  const paysY = state.payments.filter(inYear);
  const othersY = state.others.filter(inYear);
  const deductionsY = state.deductions.filter(inYear);
  const topupsY = state.topups.filter(inYear);

  const opening = openingCarryOver();
  const totalContrib = round2(sum(contribsY, c => c.amount));
  const loansReleased = round2(sum(loansY, l => l.principal));
  const paymentsIn = round2(sum(paysY, p => p.amount));
  const interestCollected = round2(sum(paysY, p => {
    const li = infoById.get(p.loanId);
    return li ? p.amount * li.interestShare : 0;
  }));
  const otherIn = round2(sum(othersY.filter(o => o.type === 'in'), o => o.amount));
  const otherOut = round2(sum(othersY.filter(o => o.type === 'out'), o => o.amount));
  const otherNet = round2(otherIn - otherOut);
  const totalDeducted = round2(sum(deductionsY, x => x.amount));
  const totalTopups = round2(sum(topupsY, t => t.amount));

  const cash = round2(opening + totalContrib + totalTopups + paymentsIn + otherIn - loansReleased - otherOut - totalDeducted);
  const openLoans = loanInfos.filter(li => li.balance > EPS);
  const principalOutstanding = round2(sum(openLoans, li => li.principalBalance));
  const interestReceivable = round2(sum(openLoans, li => li.interestBalance));
  const fundValue = round2(cash + principalOutstanding);

  // Year-end projection: assumes every open loan is settled (by payment or payout deduction).
  const interestTotal = round2(interestCollected + interestReceivable);
  const fullPeriods = periodsDue(`${Y()}-12-31`);

  const rows = members.map(m => {
    const heads = Number(m.heads) || 0;
    const contrib = round2(sum(contribsY.filter(c => c.memberId === m.id), c => c.amount));
    const expected = round2(duesOf(m) * periodsDue(today, m.joined));
    const expectedFull = round2(duesOf(m) * periodsDue(`${Y()}-12-31`, m.joined));
    const remainingDues = round2(Math.max(0, expectedFull - contrib));
    const memberLoans = openLoans.filter(li => li.loan.memberId === m.id);
    const loanBalance = round2(sum(memberLoans, li => li.balance));
    const topup = round2(sum(topupsY.filter(t => t.memberId === m.id), t => t.amount));
    return {
      member: m, heads, contrib, topup, expected, expectedFull, remainingDues,
      arrears: round2(Math.max(0, expected - contrib)),
      advance: round2(Math.max(0, contrib - expected)),
      loanBalance, openLoanCount: memberLoans.length,
      overdue: memberLoans.some(li => li.status === 'overdue'),
      netContribution: round2(contrib - loanBalance),
    };
  });

  const projectedContrib = round2(totalContrib + (includeRemainingDues ? sum(rows, r => r.remainingDues) : 0));
  const earningsPool = round2(opening + interestTotal + otherNet);
  const totalBalance = round2(projectedContrib + totalTopups + earningsPool - totalDeducted);
  const retentionRate = (Number(s.retentionPct) || 0) / 100;
  const earningsPerHead = totalHeads ? earningsPool / totalHeads : 0;
  // Deductions are taken from the contributions of the members sharing them, split equally per member
  // whatever their heads (not from the earnings).
  const deductionShares = new Map();
  for (const x of deductionsY) {
    const sharers = deductionSharers(x, members);
    sharers.forEach(m => deductionShares.set(m.id, (deductionShares.get(m.id) || 0) + x.amount / sharers.length));
  }

  for (const r of rows) {
    r.deductionShare = round2(deductionShares.get(r.member.id) || 0);
    r.netContribution = round2(r.contrib + r.topup - r.deductionShare - r.loanBalance);
    const contribForShare = r.contrib + (includeRemainingDues ? r.remainingDues : 0) + r.topup - r.deductionShare;
    r.contribForShare = round2(contribForShare);
    r.earningsShare = round2(earningsPerHead * r.heads);
    r.grossShare = round2(contribForShare + r.earningsShare);
    // Every member leaves a carry-over: a % of their own contributions (not top-ups or earnings).
    r.retainedShare = round2(Math.max(0, r.contrib + (includeRemainingDues ? r.remainingDues : 0)) * retentionRate);
    r.netShare = round2(r.grossShare - r.retainedShare);
    // Each member must leave their own carry-over, loan or not. If their share (after deductions and any loan)
    // can't cover it, what's missing, plus any deduction shortfall, is what they owe as a top-up.
    const left = round2(r.netShare - r.loanBalance);
    r.owed = left < -EPS ? round2(-left) : 0;
    r.payout = round2(Math.max(0, left));
  }
  const retained = round2(sum(rows, r => r.retainedShare));
  const distributable = round2(totalBalance - retained);

  return {
    today, totalHeads, opening, totalContrib, loansReleased, paymentsIn, interestCollected,
    otherIn, otherOut, otherNet, totalDeducted, totalTopups, cash, principalOutstanding, interestReceivable, fundValue,
    interestTotal, earningsPool, totalBalance, retained, distributable, earningsPerHead,
    retentionRate, projectedContrib, fullPeriods, rows, loanInfos, openLoans, infoById,
  };
}

function ledgerRows() {
  const infoById = new Map(state.loans.map(l => [l.id, loanInfo(l)]));
  const rows = [];
  for (const c of state.contributions.filter(inYear)) {
    rows.push({ date: c.date, ts: c.ts, kind: 'Contribution', who: memberName(c.memberId), desc: `For ${paydayLabel(periodOf(c))}${c.note ? ' · ' + c.note : ''}`, inAmt: c.amount, outAmt: 0 });
  }
  for (const l of state.loans.filter(inYear)) {
    rows.push({ date: l.date, ts: l.ts, kind: 'Loan released', who: memberName(l.memberId), desc: `${l.term} mo @ ${l.rate}%/mo${l.note ? ' · ' + l.note : ''}`, inAmt: 0, outAmt: l.principal });
  }
  for (const p of state.payments.filter(inYear)) {
    const li = infoById.get(p.loanId);
    const who = li ? memberName(li.loan.memberId) : '(removed loan)';
    const intPart = li ? round2(p.amount * li.interestShare) : 0;
    rows.push({ date: p.date, ts: p.ts, kind: 'Loan payment', who, desc: `Principal ${fmt(p.amount - intPart)} · Interest ${fmt(intPart)}${p.note ? ' · ' + p.note : ''}`, inAmt: p.amount, outAmt: 0 });
  }
  for (const o of state.others.filter(inYear)) {
    rows.push({ date: o.date, ts: o.ts, kind: o.type === 'in' ? 'Other income' : 'Expense', who: '', desc: o.description || '', inAmt: o.type === 'in' ? o.amount : 0, outAmt: o.type === 'out' ? o.amount : 0 });
  }
  for (const x of state.deductions.filter(inYear)) {
    rows.push({ date: x.date, ts: x.ts, kind: 'Deduction', who: '', desc: x.description || '', inAmt: 0, outAmt: x.amount });
  }
  for (const t of state.topups.filter(inYear)) {
    rows.push({ date: t.date, ts: t.ts, kind: 'Top-up', who: memberName(t.memberId), desc: `Covers their share of deductions${t.note ? ' · ' + t.note : ''}`, inAmt: t.amount, outAmt: 0 });
  }
  rows.sort(byDate);
  let bal = openingCarryOver();
  for (const r of rows) { bal = round2(bal + r.inAmt - r.outAmt); r.balance = bal; }
  return rows;
}

// ---------- UI infrastructure ----------
const view = document.getElementById('view');
const modal = document.getElementById('modal');
const modalForm = document.getElementById('modal-form');
let currentModal = null;
let ui = { tab: 'dashboard', contribFilter: '', showPaidLoans: false, includeRemainingDues: false };

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2200);
}

function openModal({ title, body, submitLabel = 'Save', onSubmit, onInput, wide = false, footer }) {
  currentModal = { onSubmit, onInput };
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = body;
  document.getElementById('modal-footer').innerHTML = footer ?? (onSubmit
    ? `<button type="button" data-close>Cancel</button><button type="submit" class="primary">${esc(submitLabel)}</button>`
    : `<button type="button" data-close>Close</button>`);
  modal.classList.toggle('wide', wide);
  applyReadOnly(modal);
  if (!modal.open) modal.showModal();
  if (onInput) onInput(modalForm);
  const first = modalForm.querySelector('.modal-body input:not([type=hidden]), .modal-body select');
  if (first) first.focus();
}
function closeModal() { modal.close(); currentModal = null; }

modalForm.addEventListener('submit', e => {
  e.preventDefault();
  if (!currentModal?.onSubmit) return closeModal();
  const fd = new FormData(modalForm);
  if (currentModal.onSubmit(Object.fromEntries(fd), fd) !== false) closeModal();
});
modalForm.addEventListener('input', () => currentModal?.onInput?.(modalForm));
modalForm.addEventListener('click', e => { if (e.target.closest('[data-close]')) closeModal(); });
modalForm.addEventListener('click', e => {
  const btn = e.target.closest('[data-modal-action]');
  if (!btn) return;
  e.preventDefault();
  if (EDIT_ACTIONS.has(btn.dataset.modalAction) && !canEdit()) return;
  modalActions[btn.dataset.modalAction]?.(btn.dataset);
});

function memberOptions(selected, placeholder = 'Select member…', all = false) {
  const opts = state.members.filter(m => all || isActive(m) || m.id === selected).sort((a, b) => a.name.localeCompare(b.name))
    .map(m => `<option value="${m.id}" ${m.id === selected ? 'selected' : ''}>${esc(m.name)} (${m.heads} head${m.heads == 1 ? '' : 's'})</option>`).join('');
  return `<option value="">${esc(placeholder)}</option>${opts}`;
}

function defaultDateInYear() {
  const t = todayISO();
  return t.slice(0, 4) === Y() ? t : `${Y()}-12-31` < t ? `${Y()}-12-31` : `${Y()}-01-01`;
}

function fail(msg) { alert(msg); return false; }
function parseAmount(v) { const n = round2(parseFloat(v)); return Number.isFinite(n) ? n : NaN; }

// Actions that change data; hidden and blocked for view-only visitors.
const EDIT_ACTIONS = new Set([
  'add-member', 'edit-member', 'delete-member', 'add-contribution', 'edit-contribution', 'delete-contribution',
  'bulk-contribution', 'add-loan', 'pay-loan', 'add-other', 'delete-other', 'close-year', 'import-json', 'load-sample', 'reset',
  'delete-payment', 'delete-loan', 'pay-from-details', 'add-viewer', 'remove-viewer', 'add-deduction', 'edit-deduction', 'delete-deduction',
  'add-topup', 'delete-topup', 'topup-from-statement',
]);

function applyReadOnly(root) {
  if (canEdit()) return;
  root.querySelectorAll('[data-action], [data-modal-action]').forEach(el => {
    if (EDIT_ACTIONS.has(el.dataset.action || el.dataset.modalAction)) el.hidden = true;
  });
}

function renderAuthBox() {
  const box = document.getElementById('auth-box');
  if (!cloud.enabled) {
    box.innerHTML = '<span class="badge warn" title="Data is saved in this browser only">Saved on this computer only</span>';
    return;
  }
  const status = cloud.error
    ? `<span class="badge bad" title="${esc(cloud.error)}">Connection problem</span>`
    : '<span class="badge good">● Live</span>';
  box.innerHTML = cloud.user
    ? `${status} ${cloud.canEdit ? '<span class="badge accent">Admin</span>' : '<span class="badge">View only</span>'}
       <span class="small muted auth-email">${esc(cloud.user.email)}</span> <button class="sm" data-auth="out">Sign out</button>`
    : `${status} <button class="sm" data-auth="in">Sign in</button>`;
}

// ---------- render ----------
let growthChart = null; // data for the hover layer of the fund-growth chart

function render() {
  const s = S();
  const gated = cloud.enabled && (!cloud.ready || cloud.needSignIn || cloud.denied);
  document.body.classList.toggle('readonly', !canEdit());
  document.body.classList.toggle('gated', gated);
  document.getElementById('fund-name').textContent = s.fundName;
  const updated = state.updatedAt ? ` · updated ${new Date(state.updatedAt).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' })}` : '';
  document.getElementById('fund-year').textContent = gated ? 'Private fund' : `Fund year ${s.year} · ${activeMembers().length} members · ${sum(activeMembers(), m => m.heads)} heads${upcomingMembers().length ? ` · ${upcomingMembers().length} joining later` : ''}${updated}`;
  document.title = `${s.fundName} · ${s.year}`;
  // Settings is for the admin only.
  const tab = ui.tab === 'settings' && !canEdit() ? 'dashboard' : ui.tab;
  document.querySelector('#tabs a[data-tab="settings"]').hidden = !canEdit();
  document.querySelectorAll('#tabs a').forEach(a => a.classList.toggle('active', a.dataset.tab === tab));
  renderAuthBox();
  if (cloud.enabled && !cloud.ready) {
    view.innerHTML = emptyState('Loading fund data…', '', '⏳');
    return;
  }
  if (cloud.enabled && cloud.needSignIn) {
    view.innerHTML = emptyState('<strong>This fund is private.</strong><br>Sign in with the Google account the fund admin added to see the numbers.',
      '<button class="primary" data-auth="in">Sign in with Google</button>', '🔒');
    return;
  }
  if (cloud.enabled && cloud.denied) {
    view.innerHTML = emptyState(`You're signed in as <strong>${esc(cloud.user?.email)}</strong>, but this account doesn't have access yet.<br>Ask the fund admin to add this Gmail address, then reload the page.`,
      '<button data-auth="out">Sign out</button>', '🙈');
    return;
  }
  growthChart = null;
  view.innerHTML = (cloud.error ? `<div class="notice bad" style="margin-bottom:16px">Could not reach the online database (${esc(cloud.error)}). Showing the last data this browser saw.</div>` : '')
    + (views[tab] || views.dashboard)();
  applyReadOnly(view);
  wireGrowthChart();
  updateCalc();
}

function kpi(label, value, hint = '', cls = '') {
  return `<div class="card kpi ${cls}"><div class="label">${label}</div><div class="value">${value}</div>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
}

function statusBadge(status) {
  return { paid: '<span class="badge good">Paid</span>', overdue: '<span class="badge bad">Overdue</span>', active: '<span class="badge accent">Active</span>' }[status];
}

function emptyState(msg, action = '', emoji = '') {
  return `<div class="card empty">${emoji ? `<span class="emoji" aria-hidden="true">${emoji}</span>` : ''}<p>${msg}</p>${action ? `<p style="margin-top:14px">${action}</p>` : ''}</div>`;
}

const compactPeso = n => {
  const a = Math.abs(n);
  if (a >= 1e6) return `₱${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `₱${+(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k`;
  return `₱${Math.round(n)}`;
};
const initials = name => name.trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();

/** Fund value (contributions + interest + carry-over + other) step-by-step through the active year. */
function growthSeries() {
  const infoById = new Map(state.loans.map(l => [l.id, loanInfo(l)]));
  const deltas = new Map();
  const add = (d, v) => deltas.set(d, (deltas.get(d) || 0) + v);
  state.contributions.filter(inYear).forEach(c => add(c.date, c.amount));
  state.payments.filter(inYear).forEach(p => { const li = infoById.get(p.loanId); if (li) add(p.date, p.amount * li.interestShare); });
  state.others.filter(inYear).forEach(o => add(o.date, o.type === 'in' ? o.amount : -o.amount));
  state.deductions.filter(inYear).forEach(x => add(x.date, -x.amount));
  state.topups.filter(inYear).forEach(t => add(t.date, t.amount));
  const start = `${Y()}-01-01`;
  let v = openingCarryOver();
  const pts = [{ date: start, value: v }];
  [...deltas.keys()].sort().forEach(d => { v = round2(v + deltas.get(d)); pts.push({ date: d, value: v }); });
  const end = todayISO() < `${Y()}-12-31` ? todayISO() : `${Y()}-12-31`;
  if (end > pts[pts.length - 1].date) pts.push({ date: end, value: v });
  return pts;
}

function growthChartSVG() {
  const pts = growthSeries();
  const W = 640, H = 230, L = 52, R = 78, T = 14, B = 28;
  const t0 = parseISO(`${Y()}-01-01`).getTime(), t1 = parseISO(`${Y()}-12-31`).getTime();
  const x = d => L + (parseISO(d).getTime() - t0) / (t1 - t0) * (W - L - R);
  const maxV = Math.max(...pts.map(p => p.value), 1);
  const raw = maxV / 4, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(k => k * mag).find(s => s >= raw);
  const top = step * 4;
  const y = v => T + (1 - Math.max(v, 0) / top) * (H - T - B);
  // Step line: the value holds until the next event.
  let d = `M${x(pts[0].date)},${y(pts[0].value)}`;
  for (let i = 1; i < pts.length; i++) d += `H${x(pts[i].date)}V${y(pts[i].value)}`;
  const last = pts[pts.length - 1];
  const area = `${d}V${y(0)}H${x(pts[0].date)}Z`;
  const grid = [0, 1, 2, 3, 4].map(i => {
    const gy = y(step * i);
    return `<line class="gridline" x1="${L}" x2="${W - R}" y1="${gy}" y2="${gy}"/><text class="axis-label" x="${L - 8}" y="${gy + 4}" text-anchor="end">${compactPeso(step * i)}</text>`;
  }).join('');
  const months = MONTHS.map((m, i) => i % 2 === 0
    ? `<text class="axis-label" x="${x(`${Y()}-${pad(i + 1)}-01`)}" y="${H - 8}" text-anchor="start">${m}</text>` : '').join('');
  growthChart = { pts, W, H, x, y, L, R, t0, t1 };
  return `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Fund value over ${Y()}, now ${fmt(last.value)}">
      ${grid}${months}
      <path class="area" d="${area}"/>
      <path class="line" d="${d}"/>
      <circle class="end-dot" cx="${x(last.date)}" cy="${y(last.value)}" r="5"/>
      <text class="end-label" x="${x(last.date) + 10}" y="${y(last.value) + 4}">${compactPeso(last.value)}</text>
      <line class="crosshair" id="g-cross" y1="${T}" y2="${H - B}" visibility="hidden"/>
      <circle class="hover-dot" id="g-dot" r="5" visibility="hidden"/>
      <rect id="g-hit" x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent"/>
    </svg>
    <div class="chart-tip" id="g-tip" hidden></div>`;
}

function wireGrowthChart() {
  const hit = document.getElementById('g-hit');
  if (!hit || !growthChart) return;
  const { pts, W, H, x, y, L, R, t0, t1 } = growthChart;
  const svg = hit.ownerSVGElement, cross = document.getElementById('g-cross'), dot = document.getElementById('g-dot'), tip = document.getElementById('g-tip');
  const hide = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; };
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('pointermove', e => {
    const r = svg.getBoundingClientRect();
    const vx = (e.clientX - r.left) * W / r.width;
    const t = t0 + (vx - L) / (W - L - R) * (t1 - t0);
    const date = toISO(new Date(t));
    if (vx < L || date > pts[pts.length - 1].date) return hide();
    const p = [...pts].reverse().find(q => q.date <= date) || pts[0];
    const cx = x(date), cy = y(p.value);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', cx); dot.setAttribute('cy', cy); dot.setAttribute('visibility', 'visible');
    tip.innerHTML = `<b>${fmt(p.value)}</b>${fmtDate(date)}`;
    tip.style.left = `${cx / W * r.width}px`;
    tip.style.top = `${cy / H * r.height}px`;
    tip.hidden = false;
  });
}

function updateCalc() {
  const box = document.getElementById('calc-result');
  if (!box) return;
  const amtEl = document.getElementById('calc-amount');
  const amount = parseAmount(amtEl.value) || 0;
  const term = Number(document.getElementById('calc-term').value);
  const loanable = Number(amtEl.dataset.loanable);
  if (!(amount > 0)) { box.innerHTML = '<p class="small muted">Enter an amount to see the interest and schedule.</p>'; return; }
  const li = loanInfo({ id: '__calc__', principal: amount, term, rate: rateFor(term), date: todayISO() });
  const fits = amount <= loanable + EPS;
  const problem = loanTermProblem(todayISO(), term);
  box.innerHTML = `
    <div class="preview">
      <span>Interest (${rateFor(term)}% × ${term} mo)</span><span class="num">${fmt(li.interest)}</span>
      <span class="total">Total to repay</span><span class="num total">${fmt(li.totalDue)}</span>
      ${li.schedule.map(x => `<span class="muted">Installment ${x.no} · due ${fmtDate(x.date)}</span><span class="num muted">${fmt(x.amount)}</span>`).join('')}
    </div>
    <p style="margin-top:10px">${fits
      ? `<span class="alert-chip good">✅ Within the loanable amount · ${fmt(round2(loanable - amount))} left after this</span>`
      : `<span class="alert-chip bad">⛔ ${fmt(round2(amount - loanable))} over the loanable amount</span>`}</p>
    ${problem ? `<p style="margin-top:6px"><span class="alert-chip bad">⛔ ${problem}</span></p>` : ''}`;
}

const ACTIVITY_ICON = { 'Contribution': '🪙', 'Loan released': '💸', 'Loan payment': '↩️', 'Other income': '➕', 'Expense': '🧾', 'Deduction': '➖', 'Top-up': '🩹' };

const views = {
  dashboard() {
    const c = compute();
    if (!state.members.length) {
      if (!canEdit()) return emptyState('No fund data has been added yet.', '', '🫙');
      return emptyState('<strong>Your fund jar is empty!</strong><br>Check <a href="#settings">Settings</a> (minimum per head, schedule, loan rates), then add your members.',
        '<button class="primary" data-action="add-member">Add first member</button>', '🫙');
    }
    const overdue = c.openLoans.filter(li => li.status === 'overdue');
    const behind = c.rows.filter(r => r.arrears > EPS);
    const owing = c.rows.filter(r => r.owed > EPS);
    const recent = ledgerRows().slice(-7).reverse();
    const year = Number(Y());
    const today = parseISO(c.today);
    const daysLeft = Math.ceil((new Date(year, 11, 1) - today) / 86400000);
    const yearPct = Math.min(100, Math.max(0, (today - new Date(year, 0, 1)) / (new Date(year + 1, 0, 1) - new Date(year, 0, 1)) * 100));
    const cashPos = Math.max(0, c.cash);
    const pool = cashPos + c.principalOutstanding;
    const pctCash = pool ? cashPos / pool * 100 : 0;
    const countdown = c.today.slice(0, 4) !== Y()
      ? (c.today.slice(0, 4) > Y() ? `<div class="days">🎉</div><p>Fund year ${Y()} has ended.</p>` : `<div class="days">${Y()}</div><p>This fund year hasn't started yet.</p>`)
      : daysLeft > 0
        ? `<div class="days">${daysLeft}<small>day${daysLeft === 1 ? '' : 's'}</small></div><p>until the December share-out 🎁</p>`
        : `<div class="days">🎉</div><p>It's share-out month! See <a href="#yearend" style="color:#ffe3a6">Year-End</a>.</p>`;

    return `
      <section class="section hero">
        <div>
          <div class="eyebrow">Total fund value · ${Y()}</div>
          <div class="figure">${fmt(c.fundValue)}</div>
          <p class="tagline">The jar has earned <strong>${fmt(c.interestCollected)}</strong> in loan interest so far this year${c.interestReceivable > EPS ? `, with ${fmt(c.interestReceivable)} more on the way` : ''}.${c.totalDeducted > EPS ? ` ${fmt(c.totalDeducted)} has been deducted for group expenses.` : ''}</p>
          <div class="hero-stats">
            <div><span>Cash on hand</span><b>${fmt(c.cash)}</b></div>
            <div><span>Out on loans</span><b>${fmt(c.principalOutstanding)}</b></div>
            <div><span>Loanable now</span><b>${fmt(loanableOf(c).amount)}</b></div>
            <div><span>Members</span><b>${c.rows.length} · ${c.totalHeads} heads</b></div>
          </div>
        </div>
        <div class="countdown">
          ${countdown}
          <div class="year-track"><i style="width:${yearPct.toFixed(1)}%"></i></div>
          <div class="track-label"><span>Jan</span><span>${Math.round(yearPct)}% of the year</span><span>Dec</span></div>
        </div>
      </section>

      <section class="section stat-strip">
        <div class="card stat"><div class="ico">🪙</div><div><div class="label">Contributions ${Y()}</div><div class="value">${fmt(c.totalContrib)}</div><div class="hint">${fmt(sum(activeMembers(), duesOf))} due every ${perPayday()}</div></div></div>
        <div class="card stat"><div class="ico gold">📈</div><div><div class="label">Interest earned</div><div class="value">${fmt(c.interestCollected)}</div><div class="hint">${fmt(c.interestTotal)} incl. open loans</div></div></div>
        <div class="card stat"><div class="ico">🤝</div><div><div class="label">Earnings per head (proj.)</div><div class="value">${fmt(c.earningsPerHead)}</div><div class="hint">shared equally by ${c.totalHeads} heads</div></div></div>
        <div class="card stat"><div class="ico gold">🌱</div><div><div class="label">Carry-over to ${year + 1}</div><div class="value">${fmt(c.retained)}</div><div class="hint">${S().retentionPct}% kept for next year</div></div></div>
      </section>

      <section class="section alerts">
        ${overdue.map(li => `<span class="alert-chip bad">⏰ ${esc(memberName(li.loan.memberId))}'s loan payment is overdue · ${fmt(li.dueNow)}</span>`).join('')}
        ${behind.map(r => `<span class="alert-chip warn">⚠️ ${esc(r.member.name)} is behind by ${fmt(r.arrears)}</span>`).join('')}
        ${owing.map(r => `<span class="alert-chip bad">💸 ${esc(r.member.name)} owes the fund ${fmt(r.owed)} after deductions</span>`).join('')}
        ${!overdue.length && !behind.length && !owing.length ? '<span class="alert-chip good">✅ Everyone is up to date — nice!</span>' : ''}
      </section>

      <section class="section grid-2">
        <div class="card chart-card">
          <h3>Fund growth</h3>
          <p class="sub">Contributions + interest added to the jar in ${Y()}</p>
          <div class="chart-wrap">${growthChartSVG()}</div>
        </div>
        <div class="card chart-card">
          <h3>Where the money is</h3>
          <p class="sub">Every peso is either in the jar or lent to a member</p>
          <div class="split-bar" role="img" aria-label="Cash on hand ${Math.round(pctCash)}%, out on loans ${Math.round(100 - pctCash)}%">
            ${cashPos > EPS ? `<i class="s1" style="flex:${cashPos}" title="Cash on hand: ${fmt(cashPos)}"></i>` : ''}
            ${c.principalOutstanding > EPS ? `<i class="s2" style="flex:${c.principalOutstanding}" title="Out on loans: ${fmt(c.principalOutstanding)}"></i>` : ''}
          </div>
          <div class="legend">
            <div class="legend-row"><span class="sw s1"></span><span>Cash on hand <span class="muted small">· ${Math.round(pctCash)}%</span></span><b>${fmt(c.cash)}</b></div>
            <div class="legend-row"><span class="sw s2"></span><span>Out on loans <span class="muted small">· ${c.openLoans.length} loan${c.openLoans.length === 1 ? '' : 's'} · ${Math.round(100 - pctCash)}%</span></span><b>${fmt(c.principalOutstanding)}</b></div>
          </div>
          <div class="callout"><span style="font-size:22px">💰</span><div><div class="big">${fmt(c.earningsPerHead)} per head</div><div class="small muted">projected earnings from interest${c.opening ? ' and carry-over' : ''}, before the ${S().retentionPct}% carry-over</div></div></div>
        </div>
      </section>
      ${canEdit() ? fundBreakdown(c) : ''}

      <section class="section">
        <div class="section-head"><h2>Members</h2>
          <div class="actions">
            <button data-action="bulk-contribution">Record dues for many</button>
            <button data-action="add-contribution">+ Contribution</button>
            <button data-action="add-loan">+ Loan</button>
            <button class="primary" data-action="add-member">+ Member</button>
          </div>
        </div>
        <div class="member-grid">
          ${c.rows.map(r => {
            const pct = r.expectedFull > EPS ? Math.min(100, r.contrib / r.expectedFull * 100) : 0;
            const status = r.owed > EPS ? '<span class="badge bad">Needs top-up</span>'
              : r.arrears > EPS ? `<span class="badge warn">Behind ${fmt(r.arrears)}</span>` : '<span class="badge good">On track</span>';
            return `<button type="button" class="card member-card" data-action="statement" data-id="${r.member.id}">
              <div class="member-top">
                <span class="avatar" aria-hidden="true">${esc(initials(r.member.name))}</span>
                <div><div class="name">${esc(r.member.name)}</div>
                  <div class="chips"><span class="chip">${r.heads} head${r.heads === 1 ? '' : 's'}</span><span class="chip">${fmt(duesOf(r.member))}/${perPayday()}</span>
                  ${r.loanBalance > EPS ? `<span class="chip" style="color:var(--${r.overdue ? 'bad' : 'warn'})">Loan ${fmt(r.loanBalance)}</span>` : ''}</div></div>
              </div>
              <div class="meter"><i style="width:${pct.toFixed(1)}%"></i></div>
              <div class="meter-label"><span>${fmt(r.contrib)} saved</span><span>${Math.round(pct)}% of ${fmt(r.expectedFull)}</span></div>
              <div class="member-foot">
                ${r.owed > EPS
                  ? `<div><div class="label">Owes the fund</div><div class="payout bad">${fmt(r.owed)}</div></div>`
                  : `<div><div class="label">Projected Dec share</div><div class="payout">${fmt(r.payout)}</div></div>`}
                ${status}
              </div>
            </button>`;
          }).join('')}
        </div>
        ${upcomingMembers().length ? `<p class="small muted" style="margin-top:8px">🗓️ Joining a later cycle: ${upcomingMembers().map(m => `<strong>${esc(m.name)}</strong> (${startYear(m)})`).join(', ')}. They're not part of ${Y()}'s numbers.</p>` : ''}
        <p class="small muted" style="margin-top:8px">Tap a member to see their full statement. Shares include contributions + interest per head, minus their share of fund deductions, the ${S().retentionPct}% carry-over and any unpaid loan. A member whose deductions are more than their share owes the fund a top-up.</p>
      </section>

      <section class="section">
        <div class="section-head"><h2>Recent activity</h2><a href="#ledger">View full ledger →</a></div>
        ${recent.length ? `<div class="card timeline">${recent.map(r => {
          const dir = r.inAmt ? 'in' : 'out';
          return `<div class="tl-row">
            <span class="tl-ico ${dir}" aria-hidden="true">${ACTIVITY_ICON[r.kind] || '•'}</span>
            <div><div class="tl-title">${esc(r.who || r.desc || r.kind)}</div><div class="small muted">${r.kind} · ${fmtDate(r.date)}</div></div>
            <div class="tl-amt ${dir}">${dir === 'in' ? '+' : '−'}${fmt(r.inAmt || r.outAmt)}</div>
          </div>`;
        }).join('')}</div>` : emptyState('No transactions yet this year.', '', '🗒️')}
      </section>`;
  },

  members() {
    const c = compute();
    return `
      <section class="section">
        <div class="section-head"><h2>Members</h2>
          <div class="actions"><button class="primary" data-action="add-member">+ Add member</button></div>
        </div>
        ${state.members.length ? `<div class="card table-wrap"><table>
          <thead><tr><th>Name</th><th class="num">Heads</th><th class="num">Amount per ${perPayday()}</th><th>Joined</th>
            <th class="num">Contributed ${Y()}</th><th class="num">Loan balance</th><th>Notes</th><th></th></tr></thead>
          <tbody>${[...c.rows, ...upcomingMembers().map(m => ({ member: m, heads: m.heads, contrib: 0, loanBalance: 0, upcoming: true }))].map(r => `<tr>
            <td><strong>${esc(r.member.name)}</strong>${r.upcoming ? ` <span class="badge accent">Joins ${startYear(r.member)}</span>` : ''}</td>
            <td class="num">${r.heads}</td>
            <td class="num">${fmt(duesOf(r.member))}</td>
            <td>${r.member.joined ? fmtDate(r.member.joined) : '<span class="muted">—</span>'}</td>
            <td class="num">${r.upcoming ? '<span class="muted">—</span>' : fmt(r.contrib)}</td>
            <td class="num">${r.loanBalance > EPS ? fmt(r.loanBalance) : '<span class="muted">—</span>'}</td>
            <td class="muted">${esc(r.member.notes || '')}</td>
            <td><div class="row-actions">
              ${r.upcoming ? '' : `<button class="sm" data-action="statement" data-id="${r.member.id}">Statement</button>`}
              <button class="sm" data-action="edit-member" data-id="${r.member.id}">Edit</button>
              <button class="sm danger" data-action="delete-member" data-id="${r.member.id}">Delete</button>
            </div></td></tr>`).join('')}</tbody>
          <tfoot><tr><td>${c.rows.length} active${upcomingMembers().length ? ` · ${upcomingMembers().length} joining later` : ''}</td><td class="num">${c.totalHeads}</td><td class="num">${fmt(sum(activeMembers(), duesOf))}</td><td colspan="5"></td></tr></tfoot>
        </table></div>` : emptyState('No members yet.', '<button class="primary" data-action="add-member">Add first member</button>')}
        <p class="small muted" style="margin-top:6px">Each member chooses a fixed amount per ${perPayday()} (minimum ${fmt(S().perHead)} per head). Interest is shared equally per head, whatever the amount.</p>
      </section>`;
  },

  contributions() {
    const list = state.contributions.filter(inYear)
      .filter(x => !ui.contribFilter || x.memberId === ui.contribFilter)
      .sort(byDate).reverse();
    const startM = Number(S().startMonth) || 1;
    const months = MONTHS.map((n, i) => i + 1).filter(m => m >= startM && m <= endMonth());
    const contribsY = state.contributions.filter(inYear);
    const grid = activeMembers().map(m => {
      const cells = months.map(mo => round2(sum(contribsY.filter(x => x.memberId === m.id && Number(periodOf(x).slice(5, 7)) === mo), x => x.amount)));
      return { m, cells, total: round2(sum(cells, x => x)) };
    });
    const monthlyDue = m => duesOf(m) * (S().frequency === 'monthly' ? 1 : 2);

    return `
      <section class="section">
        <div class="section-head"><h2>Contributions ${Y()}</h2>
          <div class="actions">
            <button data-action="bulk-contribution" ${state.members.length ? '' : 'disabled'}>Record dues for many</button>
            <button class="primary" data-action="add-contribution" ${state.members.length ? '' : 'disabled'}>+ Add contribution</button>
          </div>
        </div>
        ${state.members.length ? `
        <div class="card table-wrap">
          <table>
            <thead><tr><th>Member</th>${months.map(m => `<th class="num">${MONTHS[m - 1]}</th>`).join('')}<th class="num">Total</th></tr></thead>
            <tbody>${grid.map(g => `<tr><td>${esc(g.m.name)} <span class="muted small">×${g.m.heads}</span></td>
              ${g.cells.map(v => {
                const due = monthlyDue(g.m);
                const cls = v <= EPS ? 'muted' : v + EPS < due ? 'warn' : 'good';
                return `<td class="num ${cls}">${v > EPS ? fmt(v) : '—'}</td>`;
              }).join('')}
              <td class="num"><strong>${fmt(g.total)}</strong></td></tr>`).join('')}</tbody>
            <tfoot><tr><td>Total</td>${months.map((m, i) => `<td class="num">${fmt(sum(grid, g => g.cells[i]))}</td>`).join('')}<td class="num">${fmt(sum(grid, g => g.total))}</td></tr></tfoot>
          </table>
        </div>
        <p class="small muted" style="margin-top:6px">Grouped by the payday each contribution is <em>for</em>, so late payments count toward the month they cover. Green = full monthly dues, orange = partial.</p>` : emptyState('Add members first.')}
      </section>

      <section class="section">
        <div class="section-head"><h3>All entries</h3>
          <select class="filter" data-action="contrib-filter">${memberOptions(ui.contribFilter, 'All members', true)}</select>
        </div>
        ${list.length ? `<div class="card table-wrap"><table>
          <thead><tr><th>Date paid</th><th>Member</th><th>For payday</th><th class="num">Amount</th><th>Note</th><th></th></tr></thead>
          <tbody>${list.map(x => `<tr>
            <td>${fmtDate(x.date)}</td><td>${esc(memberName(x.memberId))}</td>
            <td>${paydayLabel(periodOf(x))}${periodOf(x).slice(0, 7) < x.date.slice(0, 7) ? ' <span class="badge warn">paid late</span>' : ''}</td>
            <td class="num">${fmt(x.amount)}</td>
            <td class="muted">${esc(x.note || '')}</td>
            <td><div class="row-actions">
              <button class="sm" data-action="edit-contribution" data-id="${x.id}">Edit</button>
              <button class="sm danger" data-action="delete-contribution" data-id="${x.id}">Delete</button>
            </div></td></tr>`).join('')}</tbody>
          <tfoot><tr><td colspan="3">${list.length} entries</td><td class="num">${fmt(sum(list, x => x.amount))}</td><td colspan="2"></td></tr></tfoot>
        </table></div>` : emptyState('No contributions recorded.')}
      </section>`;
  },

  loans() {
    const c = compute();
    const r = S().rates;
    const list = c.loanInfos
      .filter(li => ui.showPaidLoans ? (inYear(li.loan) || li.balance > EPS) : li.balance > EPS)
      .sort((a, b) => byDate(a.loan, b.loan)).reverse();
    const lo = loanableOf(c);
    return `
      <section class="section kpis">
        ${kpi('Loanable now', fmt(lo.amount), `Cash ${fmt(lo.cash)} − ${reservePct()}% reserve ${fmt(lo.reserve)}`, 'primary')}
        ${kpi('Loans receivable', fmt(c.principalOutstanding), `${c.openLoans.length} open`)}
        ${kpi('Interest collected', fmt(c.interestCollected), `${fmt(c.interestReceivable)} still to collect`)}
        ${kpi('Interest rates', `${r[1]}% · ${r[2]}% · ${r[3]}%`, '1 · 2 · 3 months, per month, flat on principal')}
      </section>
      <section class="section card pad" id="calc">
        <h3>Loan calculator</h3>
        <p class="sub">See how much can be lent and what a loan will cost. Nothing is saved.</p>
        <div class="calc-grid">
          <div class="summary-list calc-box">
            <span>Cash on hand</span><span class="num">${fmt(lo.cash)}</span>
            <span>Less ${reservePct()}% reserve (kept in the jar)</span><span class="num">− ${fmt(lo.reserve)}</span>
            <div class="sep"></div>
            <span class="big">Loanable now</span><span class="num big">${fmt(lo.amount)}</span>
          </div>
          <div>
            <div class="fields">
              <div class="field"><label for="calc-amount">Amount to borrow (₱)</label>
                <input id="calc-amount" type="number" min="0" step="0.01" placeholder="e.g. 3000" data-loanable="${lo.amount}">
                <div class="help"><a href="#" data-action="calc-max">Use the maximum (${fmt(lo.amount)})</a></div></div>
              <div class="field"><label for="calc-term">Term</label>
                <select id="calc-term">${[1, 2, 3].map(t => `<option value="${t}">${t} month${t > 1 ? 's' : ''} · ${rateFor(t)}% per month</option>`).join('')}</select></div>
            </div>
            <div id="calc-result"></div>
          </div>
        </div>
      </section>
      <section class="section">
        <div class="section-head"><h2>Loans</h2>
          <div class="actions">
            <label class="inline"><input type="checkbox" data-action="toggle-paid" ${ui.showPaidLoans ? 'checked' : ''}> Show paid loans</label>
            <button class="primary" data-action="add-loan" ${state.members.length ? '' : 'disabled'}>+ New loan</button>
          </div>
        </div>
        ${list.length ? `<div class="card table-wrap"><table>
          <thead><tr><th>Released</th><th>Borrower</th><th class="num">Principal</th><th class="num">Term</th><th class="num">Interest</th>
            <th class="num">Total due</th><th class="num">Paid</th><th class="num">Balance</th><th>Next due</th><th>Status</th><th></th></tr></thead>
          <tbody>${list.map(li => `<tr>
            <td>${fmtDate(li.loan.date)}</td>
            <td>${esc(memberName(li.loan.memberId))}</td>
            <td class="num">${fmt(li.principal)}</td>
            <td class="num">${li.loan.term} mo @ ${li.loan.rate}%</td>
            <td class="num">${fmt(li.interest)}</td>
            <td class="num">${fmt(li.totalDue)}</td>
            <td class="num">${fmt(li.paid)}</td>
            <td class="num"><strong>${fmt(li.balance)}</strong></td>
            <td>${li.nextDue ? `${fmtDate(li.nextDue.date)}<div class="small muted">${fmt(Math.min(li.nextDue.cum - li.paid, li.balance))}</div>` : '<span class="muted">—</span>'}</td>
            <td>${statusBadge(li.status)}</td>
            <td><div class="row-actions">
              ${li.balance > EPS ? `<button class="sm primary" data-action="pay-loan" data-id="${li.loan.id}">Pay</button>` : ''}
              <button class="sm" data-action="view-loan" data-id="${li.loan.id}">Details</button>
            </div></td></tr>`).join('')}</tbody>
        </table></div>` : emptyState(ui.showPaidLoans ? 'No loans this year.' : 'No open loans.')}
      </section>`;
  },

  ledger() {
    const rows = ledgerRows();
    const c = compute();
    return `
      <section class="section">
        <div class="section-head"><h2>Ledger ${Y()}</h2>
          <div class="actions">
            <button data-action="export-csv">Export CSV</button>
            <button data-action="add-other" data-type="out">+ Expense</button>
            <button data-action="add-other" data-type="in">+ Other income</button>
          </div>
        </div>
        <p class="muted small" style="margin-bottom:10px">Every peso in and out of the fund. Expenses (e.g. bank fees) and other income are shared per head together with interest. Fund deductions (Settings) come out of members' contributions.</p>
        <div class="card table-wrap"><table>
          <thead><tr><th>Date</th><th>Type</th><th>Member</th><th>Details</th><th class="num">In</th><th class="num">Out</th><th class="num">Cash balance</th></tr></thead>
          <tbody>
            <tr><td>${fmtDate(`${Y()}-01-01`)}</td><td>Opening carry-over</td><td></td><td class="muted">From ${Number(Y()) - 1}</td><td class="num good">${c.opening ? fmt(c.opening) : ''}</td><td></td><td class="num">${fmt(c.opening)}</td></tr>
            ${rows.map(r => `<tr>
              <td>${fmtDate(r.date)}</td><td>${r.kind}</td><td>${esc(r.who)}</td><td class="muted small">${esc(r.desc)}</td>
              <td class="num good">${r.inAmt ? fmt(r.inAmt) : ''}</td><td class="num bad">${r.outAmt ? fmt(r.outAmt) : ''}</td>
              <td class="num">${fmt(r.balance)}</td></tr>`).join('')}
          </tbody>
          <tfoot><tr><td colspan="4">Totals</td><td class="num">${fmt(c.opening + sum(rows, r => r.inAmt))}</td><td class="num">${fmt(sum(rows, r => r.outAmt))}</td><td class="num">${fmt(c.cash)}</td></tr></tfoot>
        </table></div>
      </section>
      ${state.others.filter(inYear).length ? `
      <section class="section">
        <h3 style="margin-bottom:10px">Other income & expenses</h3>
        <div class="card table-wrap"><table>
          <thead><tr><th>Date</th><th>Type</th><th>Description</th><th class="num">Amount</th><th></th></tr></thead>
          <tbody>${state.others.filter(inYear).sort(byDate).map(o => `<tr>
            <td>${fmtDate(o.date)}</td><td>${o.type === 'in' ? '<span class="badge good">Income</span>' : '<span class="badge warn">Expense</span>'}</td>
            <td>${esc(o.description)}</td><td class="num">${fmt(o.amount)}</td>
            <td><div class="row-actions"><button class="sm danger" data-action="delete-other" data-id="${o.id}">Delete</button></div></td></tr>`).join('')}</tbody>
        </table></div>
      </section>` : ''}`;
  },

  yearend() {
    const c = compute({ includeRemainingDues: ui.includeRemainingDues });
    const pct = S().retentionPct;
    const next = Number(Y()) + 1;
    const closed = state.history.find(h => String(h.year) === Y());
    return `
      <div class="print-only"><h2>${esc(S().fundName)} — Year-End Distribution ${Y()}</h2><p class="muted">Prepared ${fmtDate(todayISO())}</p><br></div>
      ${closed ? `<div class="notice" style="margin-bottom:16px">Year ${Y()} was closed on ${fmtDate(closed.closedOn)}. Carry-over of ${fmt(closed.retained)} was moved to ${next}.</div>` : ''}
      <section class="section grid-2">
        <div class="card pad">
          <h3 style="margin-bottom:12px">Fund balance for distribution</h3>
          <div class="summary-list">
            <span>Carry-over from ${Number(Y()) - 1}</span><span class="num">${fmt(c.opening)}</span>
            <span>Member contributions${ui.includeRemainingDues ? ' (incl. remaining dues)' : ''}</span><span class="num">${fmt(c.projectedContrib)}</span>
            <span>Loan interest (collected ${fmt(c.interestCollected)} + to collect ${fmt(c.interestReceivable)})</span><span class="num">${fmt(c.interestTotal)}</span>
            ${c.otherNet ? `<span>Other income − expenses</span><span class="num">${fmt(c.otherNet)}</span>` : ''}
            ${c.totalTopups > EPS ? `<span>Member top-ups</span><span class="num">${fmt(c.totalTopups)}</span>` : ''}
            ${c.totalDeducted > EPS ? `<span>Fund deductions</span><span class="num bad">− ${fmt(c.totalDeducted)}</span>` : ''}
            <div class="sep"></div>
            <span class="big">Total fund balance</span><span class="num big">${fmt(c.totalBalance)}</span>
            <span>Retained for ${next} (${pct}%)</span><span class="num warn">− ${fmt(c.retained)}</span>
            <div class="sep"></div>
            <span class="big">To distribute (${100 - pct}%)</span><span class="num big good">${fmt(c.distributable)}</span>
          </div>
        </div>
        <div class="card pad">
          <h3 style="margin-bottom:12px">Shared earnings per head</h3>
          <div class="summary-list">
            <span>Interest + carry-over + other (net)</span><span class="num">${fmt(c.earningsPool)}</span>
            <span>Registered heads</span><span class="num">÷ ${c.totalHeads}</span>
            <div class="sep"></div>
            <span class="big">Per head (before ${pct}% retention)</span><span class="num big">${fmt(c.earningsPerHead)}</span>
          </div>
          <ul class="formula" style="margin:14px 0 0;padding-left:18px">
            <li><strong>Gross share</strong> = own contributions${c.totalDeducted > EPS ? ' − their share of fund deductions' : ''} + (per-head earnings × heads)</li>
            <li><strong>Net share</strong> = gross share − ${pct}% of own contributions, retained for ${next} (every member leaves one)</li>
            <li><strong>Payout</strong> = net share − any unpaid loan balance (deducted)</li>
            ${c.totalDeducted > EPS ? `<li>If deductions are more than a member's share, they <strong>owe the fund</strong> the difference, including their own ${pct}% carry-over, and pay a top-up before the year is closed. Every member leaves their own carry-over; nobody covers someone else's.</li>` : ''}
          </ul>
        </div>
      </section>

      <section class="section">
        <div class="section-head"><h2>Distribution per member</h2>
          <div class="actions">
            <label class="inline"><input type="checkbox" data-action="toggle-remaining" ${ui.includeRemainingDues ? 'checked' : ''}> Project full-year dues (assume everyone pays through ${MONTHS[endMonth() - 1]})</label>
            <button data-action="print">Print</button>
            ${closed ? '' : `<button class="danger solid" data-action="close-year" ${state.members.length ? '' : 'disabled'}>Close year ${Y()}…</button>`}
          </div>
        </div>
        <div class="card table-wrap"><table>
          <thead><tr><th>Member</th><th class="num">Heads</th><th class="num">Contributions${c.totalDeducted > EPS ? '<div class="small muted">less deductions</div>' : ''}</th><th class="num">Earnings share</th>
            <th class="num">Gross share</th><th class="num">Less ${pct}% retained</th><th class="num">Net share</th><th class="num">Less loan balance</th><th class="num">Payout</th></tr></thead>
          <tbody>${c.rows.map(r => `<tr>
            <td>${esc(r.member.name)}</td><td class="num">${r.heads}</td>
            <td class="num">${fmt(r.contribForShare)}${r.deductionShare > EPS ? `<div class="small muted">− ${fmt(r.deductionShare)} deducted</div>` : ''}</td><td class="num">${fmt(r.earningsShare)}</td>
            <td class="num">${fmt(r.grossShare)}</td><td class="num warn">− ${fmt(r.retainedShare)}</td>
            <td class="num">${fmt(r.netShare)}</td>
            <td class="num ${r.loanBalance > EPS ? 'bad' : 'muted'}">${r.loanBalance > EPS ? '− ' + fmt(r.loanBalance) : '—'}</td>
            <td class="num">${r.owed > EPS
              ? `<strong class="bad">Owes ${fmt(r.owed)}</strong>${closed ? '' : `<div><button class="sm" data-action="add-topup" data-id="${r.member.id}">Record top-up</button></div>`}`
              : `<strong>${fmt(Math.max(0, r.payout))}</strong>`}${r.topup > EPS ? `<div class="small muted">incl. ${fmt(r.topup)} top-up</div>` : ''}</td></tr>`).join('')}</tbody>
          <tfoot><tr><td>Total</td><td class="num">${c.totalHeads}</td><td class="num">${fmt(sum(c.rows, r => r.contribForShare))}</td>
            <td class="num">${fmt(sum(c.rows, r => r.earningsShare))}</td><td class="num">${fmt(sum(c.rows, r => r.grossShare))}</td>
            <td class="num">− ${fmt(sum(c.rows, r => r.retainedShare))}</td><td class="num">${fmt(sum(c.rows, r => r.netShare))}</td>
            <td class="num">− ${fmt(sum(c.rows, r => r.loanBalance))}</td><td class="num">${fmt(sum(c.rows, r => Math.max(0, r.payout)))}</td></tr></tfoot>
        </table></div>
        <p class="small muted" style="margin-top:6px">
          ${c.rows.some(r => r.owed > EPS) ? `<span class="bad"><strong>${c.rows.filter(r => r.owed > EPS).length} member(s) owe the fund ${fmt(sum(c.rows, r => r.owed))} in total.</strong> Record their top-ups before closing the year.</span><br>` : ''}
          Cash needed for payouts: <strong>${fmt(sum(c.rows, r => Math.max(0, r.payout)))}</strong>.
          ${ui.includeRemainingDues ? '' : `Cash on hand now: <strong>${fmt(c.cash)}</strong>.`}
          Open loans are assumed settled by December — unpaid balances are deducted from the borrower's payout.
        </p>
      </section>

      ${state.history.length ? `
      <section class="section">
        <h3 style="margin-bottom:10px">Closed years</h3>
        <div class="card table-wrap"><table>
          <thead><tr><th>Year</th><th>Closed on</th><th class="num">Total balance</th><th class="num">Interest earned</th><th class="num">Distributed</th><th class="num">Carried over</th><th></th></tr></thead>
          <tbody>${state.history.map((h, i) => `<tr><td>${h.year}</td><td>${fmtDate(h.closedOn)}</td><td class="num">${fmt(h.totalBalance)}</td>
            <td class="num">${fmt(h.interestTotal)}</td><td class="num">${fmt(h.distributable)}</td><td class="num">${fmt(h.retained)}</td>
            <td><div class="row-actions"><button class="sm" data-action="view-history" data-index="${i}">Payouts</button></div></td></tr>`).join('')}</tbody>
        </table></div>
      </section>` : ''}`;
  },

  settings() {
    const s = S();
    const years = new Set([Y(), String(new Date().getFullYear()), ...state.history.map(h => String(h.year)), ...state.history.map(h => String(h.year + 1))]);
    for (const k of ['contributions', 'loans', 'payments', 'others', 'deductions', 'topups']) state[k].forEach(r => r.date && years.add(r.date.slice(0, 4)));
    return `
      <section class="section grid-2">
        <form class="card pad" id="settings-form">
          <h2 style="margin-bottom:14px">Fund settings</h2>
          ${canEdit() ? '' : '<p class="notice" style="margin-bottom:14px">View only. Only the fund admin can change settings.</p>'}
          <fieldset class="plain" ${canEdit() ? '' : 'disabled'}>
          <div class="field"><label for="fundName">Fund name</label><input id="fundName" name="fundName" value="${esc(s.fundName)}" required></div>
          <div class="fields">
            <div class="field"><label for="year">Active fund year</label>
              <select id="year" name="year">${[...years].sort().map(y => `<option ${y === Y() ? 'selected' : ''}>${y}</option>`).join('')}</select></div>
            <div class="field"><label for="startMonth">First contribution month</label>
              <select id="startMonth" name="startMonth">${MONTHS.map((m, i) => `<option value="${i + 1}" ${s.startMonth == i + 1 ? 'selected' : ''}>${m}</option>`).join('')}</select></div>
            <div class="field"><label for="endMonth">Last contribution month</label>
              <select id="endMonth" name="endMonth">${MONTHS.map((m, i) => `<option value="${i + 1}" ${endMonth() === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}</select></div>
            <div class="field"><label for="perHead">Minimum per head per payday (₱)</label><input id="perHead" name="perHead" type="number" min="0" step="0.01" value="${s.perHead}"></div>
            <div class="field"><label for="frequency">Schedule</label>
              <select id="frequency" name="frequency">
                <option value="semimonthly" ${s.frequency === 'semimonthly' ? 'selected' : ''}>Twice a month (15th & 30th)</option>
                <option value="monthly" ${s.frequency === 'monthly' ? 'selected' : ''}>Monthly</option>
              </select></div>
          </div>
          <h3 style="margin:8px 0 10px">Loan interest (% per month, flat)</h3>
          <div class="fields">
            ${[1, 2, 3].map(t => `<div class="field"><label for="rate${t}">${t}-month term</label><input id="rate${t}" name="rate${t}" type="number" min="0" step="0.01" value="${s.rates[t]}"></div>`).join('')}
          </div>
          <h3 style="margin:8px 0 10px">Year-end</h3>
          <div class="fields">
            <div class="field"><label for="reservePct">Cash reserve, not lendable (%)</label><input id="reservePct" name="reservePct" type="number" min="0" max="100" step="1" value="${reservePct()}"></div>
            <div class="field"><label for="retentionPct">Retained carry-over (%)</label><input id="retentionPct" name="retentionPct" type="number" min="0" max="100" step="0.1" value="${s.retentionPct}"></div>
            <div class="field"><label for="opening">Carry-over brought into ${Y()} (₱)</label><input id="opening" name="opening" type="number" min="0" step="0.01" value="${openingCarryOver()}">
              <div class="help">Filled in automatically when you close the previous year.</div></div>
          </div>
          ${canEdit() ? '<button type="submit" class="primary">Save settings</button>' : ''}
          </fieldset>
        </form>

        <div>
          <div class="card pad">
            <h2 style="margin-bottom:8px">Backup & restore</h2>
            <p class="muted" style="margin-bottom:12px">${cloud.enabled
              ? 'Data is saved online and everyone with the link sees the same numbers. Still export a backup now and then (e.g. monthly) and keep it somewhere safe.'
              : 'Your data is saved only in this browser on this computer. Export a backup after each session and keep it somewhere safe (Google Drive, email to yourself).'}
              Last saved: ${state.updatedAt ? new Date(state.updatedAt).toLocaleString('en-PH') : 'never'}.</p>
            <div class="actions">
              <button class="primary" data-action="export-json">Export backup (.json)</button>
              <button data-action="import-json">Import backup…</button>
              <input type="file" id="import-file" accept="application/json,.json" hidden>
            </div>
          </div>
          ${deductionsCard()}
          ${cloud.enabled && cloud.canEdit ? viewersCard() : ''}
          <div class="card pad edit-only" style="margin-top:16px">
            <h2 style="margin-bottom:8px">Sample & reset</h2>
            <p class="muted" style="margin-bottom:12px">Load demo data to try things out, or wipe everything to start over. Both replace your current data, so export a backup first.</p>
            <div class="actions">
              <button data-action="load-sample">Load sample data</button>
              <button class="danger" data-action="reset">Erase all data</button>
            </div>
          </div>
        </div>
      </section>`;
  },
};

/** Admin-only overview of every peso in the fund: where it came from, where it is now, and how it splits in December. */
function fundBreakdown(c) {
  const principalRepaid = round2(c.paymentsIn - c.interestCollected);
  const sumRows = f => round2(sum(c.rows, f));
  const payouts = sumRows(r => r.payout);
  const loansToDeduct = sumRows(r => r.loanBalance);
  const owed = sumRows(r => r.owed);
  const line = (label, amount, { sign = '', cls = '', hint = '' } = {}) =>
    `<span>${label}${hint ? `<div class="small muted">${hint}</div>` : ''}</span><span class="num ${cls}">${sign}${fmt(amount)}</span>`;
  const opt = (amount, ...a) => (Math.abs(amount) > EPS ? line(...a) : '');
  return `
      <section class="section">
        <div class="section-head"><h2>Fund breakdown</h2><span class="badge accent">Admin only</span></div>
        <div class="grid-2">
          <div class="card pad">
            <h3 style="margin-bottom:4px">Where the money is now</h3>
            <p class="small muted" style="margin-bottom:12px">Everything that came in and went out in ${Y()}, as of ${fmtDate(c.today)}.</p>
            <div class="summary-list">
              ${opt(c.opening, `Carry-over from ${Number(Y()) - 1}`, c.opening, { sign: '+ ' })}
              ${line('Member contributions', c.totalContrib, { sign: '+ ' })}
              ${opt(c.totalTopups, 'Member top-ups', c.totalTopups, { sign: '+ ' })}
              ${opt(c.paymentsIn, 'Loan payments received', c.paymentsIn, { sign: '+ ', hint: `${fmt(principalRepaid)} principal + ${fmt(c.interestCollected)} interest` })}
              ${opt(c.otherIn, 'Other income', c.otherIn, { sign: '+ ' })}
              ${opt(c.loansReleased, 'Loans released', c.loansReleased, { sign: '− ', cls: 'bad' })}
              ${opt(c.totalDeducted, 'Fund deductions', c.totalDeducted, { sign: '− ', cls: 'bad', hint: 'e.g. year-end gathering' })}
              ${opt(c.otherOut, 'Expenses', c.otherOut, { sign: '− ', cls: 'bad' })}
              <div class="sep"></div>
              ${line('<strong>Cash on hand</strong>', c.cash, { cls: 'big' })}
              ${line('Out on loans (unpaid principal)', c.principalOutstanding, { sign: '+ ', hint: `${c.openLoans.length} open loan${c.openLoans.length === 1 ? '' : 's'}` })}
              <div class="sep"></div>
              ${line('<strong>Total fund value now</strong>', c.fundValue, { cls: 'big good' })}
              ${opt(c.interestReceivable, 'Interest still to collect', c.interestReceivable, { sign: '+ ' })}
              ${opt(c.interestReceivable, '<strong>Expected by year-end</strong>', round2(c.fundValue + c.interestReceivable), { cls: 'big' })}
            </div>
          </div>
          <div class="card pad">
            <h3 style="margin-bottom:4px">How it splits in December</h3>
            <p class="small muted" style="margin-bottom:12px">Based on contributions so far. See <a href="#yearend">Year-End</a> for each member.</p>
            <div class="summary-list">
              ${line('Payouts to members', payouts, { hint: `${c.rows.filter(r => r.payout > EPS).length} of ${c.rows.length} members get a payout` })}
              ${line(`Carry-over to ${Number(Y()) + 1} (${S().retentionPct}% of contributions)`, c.retained, { sign: '+ ' })}
              ${opt(loansToDeduct, 'Unpaid loans', loansToDeduct, { sign: '+ ', hint: "stays in the fund, taken from the borrower's payout" })}
              ${opt(owed, 'Top-ups still owed', owed, { sign: '− ', cls: 'bad', hint: c.rows.filter(r => r.owed > EPS).map(r => `${esc(r.member.name)} ${fmt(r.owed)}`).join(' · ') })}
              <div class="sep"></div>
              ${line('<strong>Total fund balance</strong>', c.totalBalance, { cls: 'big' })}
            </div>
            ${owed > EPS ? `<p class="notice bad small" style="margin-top:12px">${fmt(owed)} in top-ups is still owed. Once it's paid, the fund balance goes up by that amount and those members end the year at ₱0.</p>` : ''}
          </div>
        </div>
      </section>`;
}

function deductionsCard() {
  const list = state.deductions.filter(inYear).sort(byDate);
  return `
    <div class="card pad" style="margin-top:16px">
      <h2 style="margin-bottom:8px">Fund deductions</h2>
      <p class="muted" style="margin-bottom:12px">Money taken out of the fund for a group purpose (e.g. a party downpayment). It lowers cash on hand and the total fund, and is split equally among the members sharing it (not by heads), taken from their contributions. Interest earnings are not affected.</p>
      ${list.length ? `<div class="table-wrap" style="margin-bottom:12px"><table>
        <thead><tr><th>Date</th><th>Purpose</th><th>Shared by</th><th class="num">Amount</th><th></th></tr></thead>
        <tbody>${list.map(x => {
          const sharers = deductionSharers(x);
          const all = sharers.length === activeMembers().length;
          return `<tr><td>${fmtDate(x.date)}</td><td>${esc(x.description)}</td>
          <td class="small">${all ? 'Everyone' : esc(sharers.map(m => m.name).join(', '))}</td><td class="num">${fmt(x.amount)}</td>
          <td><div class="row-actions"><button class="sm" data-action="edit-deduction" data-id="${x.id}">Edit</button>
            <button class="sm danger" data-action="delete-deduction" data-id="${x.id}">Delete</button></div></td></tr>`;
        }).join('')}</tbody>
        <tfoot><tr><td colspan="3">Total deducted ${Y()}</td><td class="num">${fmt(sum(list, x => x.amount))}</td><td></td></tr></tfoot>
      </table></div>` : `<p class="muted small" style="margin-bottom:12px">No deductions in ${Y()}.</p>`}
      <div class="actions"><button data-action="add-deduction">+ Add deduction</button></div>
      ${topupsSection()}
    </div>`;
}

function topupsSection() {
  const list = state.topups.filter(inYear).sort(byDate);
  const owing = compute().rows.filter(r => r.owed > EPS);
  if (!list.length && !owing.length) return '';
  return `
      <h3 style="margin:20px 0 8px">Member top-ups</h3>
      <p class="muted small" style="margin-bottom:10px">When a member's share of the deductions is more than their share of the fund, they owe the difference. They pay it in as a top-up so they close the year with no debt. Every member must leave their own ${S().retentionPct}% carry-over, so if their share can't cover it, it's added to their top-up.</p>
      ${owing.length ? `<div class="alerts" style="margin-bottom:10px">${owing.map(r => `<span class="alert-chip bad">💸 ${esc(r.member.name)} owes ${fmt(r.owed)}</span>`).join('')}</div>` : ''}
      ${list.length ? `<div class="table-wrap" style="margin-bottom:12px"><table>
        <thead><tr><th>Date</th><th>Member</th><th>Note</th><th class="num">Amount</th><th></th></tr></thead>
        <tbody>${list.map(t => `<tr><td>${fmtDate(t.date)}</td><td>${esc(memberName(t.memberId))}</td><td class="small muted">${esc(t.note || '')}</td><td class="num">${fmt(t.amount)}</td>
          <td><div class="row-actions"><button class="sm danger" data-action="delete-topup" data-id="${t.id}">Delete</button></div></td></tr>`).join('')}</tbody>
        <tfoot><tr><td colspan="3">Total top-ups ${Y()}</td><td class="num">${fmt(sum(list, t => t.amount))}</td><td></td></tr></tfoot>
      </table></div>` : ''}
      <div class="actions"><button data-action="add-topup">+ Record top-up</button></div>`;
}

function openTopup(memberId) {
  const owedOf = id => compute().rows.find(r => r.member.id === id)?.owed || 0;
  const owed = memberId ? owedOf(memberId) : 0;
  openModal({
    title: 'Record top-up', submitLabel: 'Record',
    body: `
      <p class="small muted" style="margin-bottom:12px">Money a member pays into the fund to cover what they owe after the deductions.</p>
      <div class="field"><label for="f-member">Member</label><select id="f-member" name="memberId" required>${memberOptions(memberId)}</select>
        <div class="help" id="topup-owed"></div></div>
      <div class="fields">
        <div class="field"><label for="f-date">Date paid</label><input id="f-date" name="date" type="date" value="${defaultDateInYear()}" required></div>
        <div class="field"><label for="f-amount">Amount (₱)</label><input id="f-amount" name="amount" type="number" min="0.01" step="0.01" value="${owed > EPS ? owed : ''}" required></div>
      </div>
      <div class="field"><label for="f-note">Note</label><input id="f-note" name="note" placeholder="optional, e.g. paid via GCash"></div>`,
    onInput: form => {
      const id = form.memberId.value;
      const o = id ? owedOf(id) : 0;
      const help = form.querySelector('#topup-owed');
      help.className = `help${o > EPS ? ' bad' : ''}`;
      help.textContent = !id ? '' : o > EPS ? `Owes the fund ${fmt(o)}` : 'Owes nothing right now.';
      if (form.dataset.member !== id) { form.dataset.member = id; if (o > EPS) form.amount.value = o; }
    },
    onSubmit: d => {
      const amount = parseAmount(d.amount);
      if (!d.memberId) return fail('Please pick the member.');
      if (!d.date) return fail('Please enter a date.');
      if (!(amount > 0)) return fail('Amount must be more than zero.');
      if (d.date.slice(0, 4) !== Y() && !confirm(`This date is outside the active fund year (${Y()}). It will not count toward ${Y()}. Save anyway?`)) return false;
      const o = owedOf(d.memberId);
      if (amount > o + EPS && !confirm(`${memberName(d.memberId)} only owes ${fmt(o)}. Record ${fmt(amount)} anyway? The extra adds to their payout.`)) return false;
      state.topups.push({ id: uid(), ts: Date.now(), memberId: d.memberId, date: d.date, amount, note: (d.note || '').trim() });
      commit(`${fmt(amount)} top-up recorded for ${memberName(d.memberId)}`);
    },
  });
}

function viewersCard() {
  const list = [...cloud.viewers].sort();
  return `
    <div class="card pad" style="margin-top:16px">
      <h2 style="margin-bottom:8px">Who can view</h2>
      <p class="muted" style="margin-bottom:12px">Only these Google accounts (plus you) can open the fund. They sign in with the <strong>Sign in</strong> button and see everything in view-only mode.</p>
      ${list.length ? `<div class="table-wrap" style="margin-bottom:12px"><table><tbody>${list.map(e => `<tr><td>${esc(e)}</td>
        <td><div class="row-actions"><button class="sm danger" data-action="remove-viewer" data-email="${esc(e)}">Remove</button></div></td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted small" style="margin-bottom:12px">No one added yet.</p>'}
      <div class="actions"><input id="viewer-email" type="email" placeholder="friend@gmail.com" style="flex:1;min-width:180px"><button data-action="add-viewer">Add</button></div>
    </div>`;
}

// ---------- forms ----------
function memberForm(m = {}) {
  return `
    <div class="field"><label for="f-name">Name</label><input id="f-name" name="name" value="${esc(m.name || '')}" required></div>
    <div class="fields">
      <div class="field"><label for="f-heads">Number of heads</label><input id="f-heads" name="heads" type="number" min="1" step="1" value="${m.heads || 1}">
        <div class="help">Each head gets an equal share of interest</div></div>
      <div class="field"><label for="f-amount">Amount per ${perPayday()} (₱)</label><input id="f-amount" name="amount" type="number" min="0" step="0.01" value="${m.id ? duesOf(m) : S().perHead}">
        <div class="help" id="f-min-help"></div></div>
      <div class="field"><label for="f-joined">Start date (optional)</label><input id="f-joined" name="joined" type="date" value="${m.joined || ''}">
        <div class="help">Dues count from this month. For someone joining next cycle, pick a date in ${Number(Y()) + 1} (e.g. Jan 1).</div></div>
    </div>
    <div class="field"><label for="f-notes">Notes</label><input id="f-notes" name="notes" value="${esc(m.notes || '')}"></div>`;
}

function memberInput(form) {
  const heads = parseInt(form.heads.value, 10) || 1;
  const min = round2(heads * S().perHead);
  const amt = parseAmount(form.amount.value);
  const help = form.querySelector('#f-min-help');
  help.textContent = `Minimum ${fmt(min)} (${fmt(S().perHead)} × ${heads} head${heads > 1 ? 's' : ''})`;
  help.classList.toggle('bad', amt < min);
}

function saveMember(existing) {
  return d => {
    const name = d.name.trim();
    const heads = parseInt(d.heads, 10);
    const amount = parseAmount(d.amount);
    if (!name) return fail('Please enter a name.');
    if (!(heads >= 1)) return fail('Heads must be at least 1.');
    const min = round2(heads * S().perHead);
    if (!(amount >= min)) return fail(`The minimum for ${heads} head${heads > 1 ? 's' : ''} is ${fmt(min)} per ${perPayday()}.`);
    if (state.members.some(m => m.name.toLowerCase() === name.toLowerCase() && m.id !== existing?.id)) return fail('A member with this name already exists.');
    const rec = { name, heads, amount, joined: d.joined || '', notes: d.notes.trim() };
    if (existing) Object.assign(existing, rec);
    else state.members.push({ id: uid(), ts: Date.now(), ...rec });
    commit(existing ? 'Member updated' : 'Member added');
  };
}

function contributionForm(x = {}) {
  const m = x.memberId ? memberById(x.memberId) : null;
  return `
    <div class="field"><label for="f-member">Member</label><select id="f-member" name="memberId" required>${memberOptions(x.memberId)}</select></div>
    <div class="fields">
      <div class="field"><label for="f-date">Date</label><input id="f-date" name="date" type="date" value="${x.date || defaultDateInYear()}" required></div>
      <div class="field"><label for="f-period">For payday</label><select id="f-period" name="period">${paydayOptions(x.date ? periodOf(x) : paydayFromDate(defaultDateInYear()))}</select>
        <div class="help">Change this for late payments</div></div>
      <div class="field"><label for="f-amount">Amount (₱)</label><input id="f-amount" name="amount" type="number" min="0.01" step="0.01" value="${x.amount ?? (m ? duesOf(m) : '')}" required>
        <div class="help" id="f-due-help"></div></div>
    </div>
    <div class="field"><label for="f-note">Note</label><input id="f-note" name="note" value="${esc(x.note || '')}" placeholder="e.g. Oct 15 dues, GCash"></div>`;
}

/** Keeps "For payday" following the date until the user picks a different payday. */
function syncPeriod(form, ps) {
  if (!form.date.value) return;
  const auto = paydayFromDate(form.date.value);
  if (ps.lastAuto === undefined) ps.lastAuto = form.period.value;
  if (form.period.value === ps.lastAuto && [...form.period.options].some(o => o.value === auto)) form.period.value = auto;
  ps.lastAuto = auto;
}

function contributionInput(isEdit) {
  let lastMember = null;
  const ps = {};
  return form => {
    syncPeriod(form, ps);
    const m = memberById(form.memberId.value);
    form.querySelector('#f-due-help').textContent = m ? `Their amount per ${perPayday()}: ${fmt(duesOf(m))}` : '';
    if (!isEdit && m && m.id !== lastMember) form.amount.value = duesOf(m);
    lastMember = m?.id || null;
  };
}

function saveContribution(existing) {
  return d => {
    const amount = parseAmount(d.amount);
    if (!d.memberId) return fail('Please choose a member.');
    if (!d.date) return fail('Please enter a date.');
    if (!(amount > 0)) return fail('Amount must be more than zero.');
    if (d.date.slice(0, 4) !== Y() && !confirm(`This date is outside the active fund year (${Y()}). It will not count toward ${Y()}. Save anyway?`)) return false;
    const rec = { memberId: d.memberId, date: d.date, period: d.period || paydayFromDate(d.date), amount, note: d.note.trim() };
    if (existing) Object.assign(existing, rec);
    else state.contributions.push({ id: uid(), ts: Date.now(), ...rec });
    commit(existing ? 'Contribution updated' : `Contribution of ${fmt(amount)} recorded`);
  };
}

function loanForm(cash) {
  return `
    <div class="field"><label for="f-member">Borrower</label><select id="f-member" name="memberId" required>${memberOptions('')}</select></div>
    <div class="fields">
      <div class="field"><label for="f-date">Release date</label><input id="f-date" name="date" type="date" value="${defaultDateInYear()}" required></div>
      <div class="field"><label for="f-principal">Amount borrowed (₱)</label><input id="f-principal" name="principal" type="number" min="1" step="0.01" required>
        <div class="help">Loanable now: ${fmt(loanableOf({ cash }).amount)} (cash ${fmt(cash)} − ${reservePct()}% reserve)</div></div>
      <div class="field"><label for="f-term">Term</label>
        <select id="f-term" name="term">${[1, 2, 3].map(t => `<option value="${t}">${t} month${t > 1 ? 's' : ''} — ${rateFor(t)}% per month</option>`).join('')}</select>
        <div class="help">Must be paid by ${fmtDate(loanDeadline(defaultDateInYear()))}. Last release ${fmtDate(lastLoanDate(defaultDateInYear()))}.</div></div>
    </div>
    <div class="field"><label for="f-note">Note</label><input id="f-note" name="note" placeholder="optional"></div>
    <div class="preview" id="loan-preview"></div>`;
}

function loanPreview(form) {
  const principal = parseAmount(form.principal.value) || 0;
  const term = Number(form.term.value);
  const date = form.date.value || todayISO();
  const max = maxTermFor(date);
  [...form.term.options].forEach(o => { o.disabled = Number(o.value) > max; });
  const problem = loanTermProblem(date, term);
  const li = loanInfo({ id: '__preview__', principal, term, rate: rateFor(term), date });
  form.querySelector('#loan-preview').innerHTML = `
    ${problem ? `<span class="bad" style="grid-column:1/-1">⛔ ${problem}</span>` : ''}
    <span>Interest (${rateFor(term)}% × ${term} mo)</span><span class="num">${fmt(li.interest)}</span>
    <span class="total">Total to repay</span><span class="num total">${fmt(li.totalDue)}</span>
    ${li.schedule.map(s => `<span class="muted">Installment ${s.no} — due ${fmtDate(s.date)}</span><span class="num muted">${fmt(s.amount)}</span>`).join('')}`;
}

function paymentForm(li) {
  const suggested = li.dueNow > EPS ? li.dueNow : (li.nextDue ? Math.min(round2(li.nextDue.cum - li.paid), li.balance) : li.balance);
  return `
    <div class="preview" style="margin-bottom:14px">
      <span>Borrower</span><span>${esc(memberName(li.loan.memberId))}</span>
      <span>Total due</span><span class="num">${fmt(li.totalDue)}</span>
      <span>Paid so far</span><span class="num">${fmt(li.paid)}</span>
      <span class="total">Remaining balance</span><span class="num total">${fmt(li.balance)}</span>
      ${li.dueNow > EPS ? `<span class="bad">Past due now</span><span class="num bad">${fmt(li.dueNow)}</span>` : ''}
    </div>
    <div class="fields">
      <div class="field"><label for="f-date">Payment date</label><input id="f-date" name="date" type="date" value="${defaultDateInYear()}" required></div>
      <div class="field"><label for="f-amount">Amount (₱)</label><input id="f-amount" name="amount" type="number" min="0.01" step="0.01" max="${li.balance}" value="${round2(suggested)}" required>
        <div class="help"><a href="#" data-modal-action="pay-full" data-amount="${li.balance}">Pay full balance</a></div></div>
    </div>
    <div class="field"><label for="f-note">Note</label><input id="f-note" name="note" placeholder="optional"></div>`;
}

function loanDetails(li) {
  let cum = 0;
  return `
    <div class="fields" style="margin-bottom:14px">
      <div><div class="small muted">Borrower</div><strong>${esc(memberName(li.loan.memberId))}</strong></div>
      <div><div class="small muted">Released</div>${fmtDate(li.loan.date)}</div>
      <div><div class="small muted">Terms</div>${fmt(li.principal)} · ${li.loan.term} mo @ ${li.loan.rate}%/mo</div>
      <div><div class="small muted">Status</div>${statusBadge(li.status)}</div>
    </div>
    <div class="preview" style="margin-bottom:16px">
      <span>Principal</span><span class="num">${fmt(li.principal)}</span>
      <span>Interest</span><span class="num">${fmt(li.interest)}</span>
      <span class="total">Total due</span><span class="num total">${fmt(li.totalDue)}</span>
      <span>Paid (principal ${fmt(li.principalPaid)} + interest ${fmt(li.interestPaid)})</span><span class="num">${fmt(li.paid)}</span>
      <span class="total">Balance</span><span class="num total">${fmt(li.balance)}</span>
    </div>
    <h3 style="margin-bottom:8px">Schedule</h3>
    <div class="table-wrap" style="margin-bottom:16px"><table>
      <thead><tr><th>#</th><th>Due date</th><th class="num">Amount</th><th>Status</th></tr></thead>
      <tbody>${li.schedule.map(s => {
        const covered = li.paid >= s.cum - EPS;
        const st = covered ? '<span class="badge good">Paid</span>' : s.date < todayISO() ? '<span class="badge bad">Overdue</span>' : '<span class="badge">Upcoming</span>';
        return `<tr><td>${s.no}</td><td>${fmtDate(s.date)}</td><td class="num">${fmt(s.amount)}</td><td>${st}</td></tr>`;
      }).join('')}</tbody>
    </table></div>
    <h3 style="margin-bottom:8px">Payments</h3>
    ${li.pays.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Date</th><th class="num">Amount</th><th class="num">Interest part</th><th>Note</th><th></th></tr></thead>
      <tbody>${li.pays.map(p => `<tr><td>${fmtDate(p.date)}</td><td class="num">${fmt(p.amount)}</td><td class="num muted">${fmt(p.amount * li.interestShare)}</td>
        <td class="muted">${esc(p.note || '')}</td><td><div class="row-actions"><button type="button" class="sm danger" data-modal-action="delete-payment" data-id="${p.id}" data-loan="${li.loan.id}">Delete</button></div></td></tr>`).join('')}</tbody>
    </table></div>` : '<p class="muted">No payments yet.</p>'}`;
}

function statement(m) {
  const c = compute();
  const r = c.rows.find(x => x.member.id === m.id);
  if (!r) return `<p>${esc(m.name)} joins in ${startYear(m)}, so there's nothing for ${Y()} yet.</p>`;
  const contribs = state.contributions.filter(x => inYear(x) && x.memberId === m.id).sort(byDate);
  const unpaid = unpaidPaydays(m);
  const loans = c.loanInfos.filter(li => li.loan.memberId === m.id && (inYear(li.loan) || li.balance > EPS)).sort((a, b) => byDate(a.loan, b.loan));
  return `
    <p class="muted" style="margin-bottom:12px">${esc(S().fundName)} · Fund year ${Y()} · as of ${fmtDate(todayISO())}</p>
    <div class="preview" style="margin-bottom:16px">
      <span>Heads</span><span class="num">${r.heads}</span>
      <span>Contributed</span><span class="num">${fmt(r.contrib)}</span>
      <span>Expected to date</span><span class="num">${fmt(r.expected)}</span>
      ${r.arrears > EPS ? `<span class="warn">Arrears</span><span class="num warn">${fmt(r.arrears)}</span>` : ''}
      ${r.deductionShare > EPS ? `<span>Less share of fund deductions</span><span class="num">− ${fmt(r.deductionShare)}</span>` : ''}
      ${r.topup > EPS ? `<span>Top-ups paid</span><span class="num">${fmt(r.topup)}</span>` : ''}
      <span>Unpaid loan balance</span><span class="num">${fmt(r.loanBalance)}</span>
      <span class="total">Net contribution</span><span class="num total">${fmt(r.netContribution)}</span>
      <span>Earnings share (${r.heads} × ${fmt(c.earningsPerHead)})</span><span class="num">${fmt(r.earningsShare)}</span>
      <span>Less ${S().retentionPct}% carry-over</span><span class="num">− ${fmt(r.retainedShare)}</span>
      ${r.owed > EPS
        ? `<span class="total bad">Owes the fund</span><span class="num total bad">${fmt(r.owed)}</span>`
        : `<span class="total">Projected December payout</span><span class="num total">${fmt(r.payout)}</span>`}
    </div>
    ${r.owed > EPS ? `<p class="notice bad" style="margin-bottom:16px">${esc(m.name)}'s share of the fund deductions is more than their share of the fund. They need to pay ${fmt(r.owed)} into the fund (a top-up, which includes their own ${fmt(r.retainedShare)} carry-over) so they end the year with no debt.</p>` : ''}
    <h3 style="margin-bottom:8px">Unpaid paydays</h3>
    <div class="alerts" style="margin-bottom:16px">${unpaid.length
      ? unpaid.map(u => `<span class="alert-chip warn">${paydayLabel(u.p)} · ${u.short + EPS < duesOf(m) ? 'short ' : ''}${fmt(u.short)}</span>`).join('')
      : '<span class="alert-chip good">✅ All paydays so far are paid</span>'}</div>
    <h3 style="margin-bottom:8px">Contributions</h3>
    ${contribs.length ? `<div class="table-wrap" style="margin-bottom:16px"><table>
      <thead><tr><th>Date paid</th><th>For payday</th><th class="num">Amount</th><th>Note</th></tr></thead>
      <tbody>${contribs.map(x => `<tr><td>${fmtDate(x.date)}</td><td>${paydayLabel(periodOf(x))}</td><td class="num">${fmt(x.amount)}</td><td class="muted">${esc(x.note || '')}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="2">Total</td><td class="num">${fmt(r.contrib)}</td><td></td></tr></tfoot>
    </table></div>` : '<p class="muted" style="margin-bottom:16px">None yet.</p>'}
    <h3 style="margin-bottom:8px">Loans</h3>
    ${loans.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Released</th><th class="num">Principal</th><th class="num">Term</th><th class="num">Total due</th><th class="num">Paid</th><th class="num">Balance</th><th>Status</th></tr></thead>
      <tbody>${loans.map(li => `<tr><td>${fmtDate(li.loan.date)}</td><td class="num">${fmt(li.principal)}</td><td class="num">${li.loan.term} mo @ ${li.loan.rate}%</td>
        <td class="num">${fmt(li.totalDue)}</td><td class="num">${fmt(li.paid)}</td><td class="num">${fmt(li.balance)}</td><td>${statusBadge(li.status)}</td></tr>`).join('')}</tbody>
    </table></div>` : '<p class="muted">No loans.</p>'}`;
}

function bulkForm() {
  return `
    <div class="fields">
      <div class="field"><label for="f-date">Date paid</label><input id="f-date" name="date" type="date" value="${defaultDateInYear()}" required></div>
      <div class="field"><label for="f-period">For payday</label><select id="f-period" name="period">${paydayOptions(paydayFromDate(defaultDateInYear()))}</select></div>
    </div>
    <div class="field"><label for="f-note">Note</label><input id="f-note" name="note" placeholder="optional"></div>
    <p class="small muted" style="margin-bottom:8px">Each checked member is recorded for their own amount per ${perPayday()}.</p>
    <div class="checklist">
      ${activeMembers().sort((a, b) => a.name.localeCompare(b.name)).map(m => `
        <label><input type="checkbox" name="ids" value="${m.id}" checked> ${esc(m.name)} <span class="amt num muted">${fmt(duesOf(m))}</span></label>`).join('')}
    </div>`;
}

function openDeduction(existing) {
  const x = existing || {};
  const lo = loanableOf(compute());
  // While editing, the cash shown should not already have this deduction taken out.
  const cash = round2(lo.cash + (existing && inYear(existing) ? existing.amount : 0));
  const sharerIds = new Set(deductionSharers(x).map(m => m.id));
  openModal({
    title: existing ? 'Edit deduction' : 'Deduct from the fund', submitLabel: existing ? 'Save' : 'Deduct',
    body: `
      <div class="fields">
        <div class="field"><label for="f-date">Date</label><input id="f-date" name="date" type="date" value="${x.date || defaultDateInYear()}" required></div>
        <div class="field"><label for="f-amount">Amount (₱)</label><input id="f-amount" name="amount" type="number" min="0.01" step="0.01" value="${x.amount ?? ''}" required>
          <div class="help">Cash on hand ${fmt(cash)} · loanable ${fmt(loanableOf({ cash }).amount)}</div></div>
      </div>
      <div class="field"><label for="f-desc">Purpose</label><input id="f-desc" name="description" value="${esc(x.description || '')}" placeholder="e.g. YEP resort downpayment" required></div>
      <p class="small muted" style="margin-bottom:8px">Who shares this deduction? It's split equally among the checked members (not by heads) and taken from their contributions.</p>
      <div class="checklist">
        ${activeMembers().sort((a, b) => a.name.localeCompare(b.name)).map(m => `
          <label><input type="checkbox" name="ids" value="${m.id}" ${sharerIds.has(m.id) ? 'checked' : ''}> ${esc(m.name)} <span class="amt num muted" data-share="${m.id}"></span></label>`).join('')}
      </div>`,
    onInput: form => {
      const amount = parseAmount(form.amount.value) || 0;
      const picked = activeMembers().filter(m => form.querySelector(`input[name=ids][value="${m.id}"]`)?.checked);
      form.querySelectorAll('[data-share]').forEach(el => {
        el.textContent = picked.some(p => p.id === el.dataset.share) ? fmt(amount / picked.length) : '—';
      });
    },
    onSubmit: (d, fd) => {
      const amount = parseAmount(d.amount);
      const ids = fd.getAll('ids');
      if (!d.date) return fail('Please enter a date.');
      if (!(amount > 0)) return fail('Amount must be more than zero.');
      if (!d.description.trim()) return fail('Please add the purpose.');
      if (!ids.length) return fail('Check at least one member to share this deduction.');
      if (d.date.slice(0, 4) !== Y() && !confirm(`This date is outside the active fund year (${Y()}). It will not count toward ${Y()}. Save anyway?`)) return false;
      if (amount > cash + EPS && !confirm(`This is more than the cash on hand (${fmt(cash)}). Deduct anyway?`)) return false;
      const rec = { date: d.date, amount, description: d.description.trim(), memberIds: ids.length === activeMembers().length ? [] : ids };
      if (existing) Object.assign(existing, rec);
      else state.deductions.push({ id: uid(), ts: Date.now(), ...rec });
      commit(existing ? 'Deduction updated' : `${fmt(amount)} deducted from the fund`);
    },
  });
}

// ---------- actions ----------
const actions = {
  'add-member': () => openModal({ title: 'Add member', body: memberForm(), onSubmit: saveMember(null), onInput: memberInput }),
  'edit-member': ({ id }) => { const m = memberById(id); openModal({ title: 'Edit member', body: memberForm(m), onSubmit: saveMember(m), onInput: memberInput }); },
  'delete-member': ({ id }) => {
    const m = memberById(id);
    const has = state.contributions.some(x => x.memberId === id) || state.loans.some(x => x.memberId === id);
    if (has) return alert(`${m.name} has contributions or loans recorded, so they can't be deleted. Remove those records first.`);
    if (!confirm(`Delete ${m.name}?`)) return;
    state.members = state.members.filter(x => x.id !== id);
    commit('Member deleted');
  },
  statement: ({ id }) => {
    const m = memberById(id);
    openModal({
      title: `Statement — ${m.name}`, body: statement(m), wide: true,
      footer: `${compute().rows.find(r => r.member.id === m.id)?.owed > EPS ? `<button type="button" data-modal-action="topup-from-statement" data-id="${m.id}">Record top-up</button>` : ''}<button type="button" data-modal-action="print-modal">Print</button><button type="button" class="primary" data-close>Close</button>`,
    });
  },

  'add-contribution': () => openModal({ title: 'Add contribution', body: contributionForm(), onSubmit: saveContribution(null), onInput: contributionInput(false) }),
  'edit-contribution': ({ id }) => {
    const x = state.contributions.find(c => c.id === id);
    openModal({ title: 'Edit contribution', body: contributionForm(x), onSubmit: saveContribution(x), onInput: contributionInput(true) });
  },
  'delete-contribution': ({ id }) => {
    const x = state.contributions.find(c => c.id === id);
    if (!confirm(`Delete ${fmt(x.amount)} from ${memberName(x.memberId)} on ${fmtDate(x.date)}?`)) return;
    state.contributions = state.contributions.filter(c => c.id !== id);
    commit('Contribution deleted');
  },
  'bulk-contribution': () => openModal({
    title: 'Record dues for many members', body: bulkForm(), submitLabel: 'Record', onInput: (ps => form => syncPeriod(form, ps))({}),
    onSubmit: (d, fd) => {
      const ids = fd.getAll('ids');
      if (!d.date) return fail('Please enter a date.');
      if (!ids.length) return fail('Select at least one member.');
      const ts = Date.now();
      ids.forEach((id, i) => {
        const m = memberById(id);
        state.contributions.push({ id: uid(), ts: ts + i, memberId: id, date: d.date, period: d.period || paydayFromDate(d.date), amount: duesOf(m), note: d.note.trim() });
      });
      commit(`Recorded dues for ${ids.length} member${ids.length > 1 ? 's' : ''}`);
    },
  }),

  'add-loan': () => {
    const c = compute();
    openModal({
      title: 'New loan', body: loanForm(c.cash), submitLabel: 'Release loan', onInput: loanPreview,
      onSubmit: d => {
        const principal = parseAmount(d.principal);
        const term = Number(d.term);
        if (!d.memberId) return fail('Please choose the borrower.');
        if (!d.date) return fail('Please enter the release date.');
        if (!(principal > 0)) return fail('Amount must be more than zero.');
        const problem = loanTermProblem(d.date, term);
        if (problem) return fail(problem);
        const lo = loanableOf(c);
        if (principal > lo.amount + EPS && !confirm(`This is more than the loanable amount (${fmt(lo.amount)}, keeping ${reservePct()}% of cash in reserve). Release anyway?`)) return false;
        state.loans.push({ id: uid(), ts: Date.now(), memberId: d.memberId, date: d.date, principal, term, rate: rateFor(term), note: d.note.trim() });
        commit(`Loan of ${fmt(principal)} released`);
      },
    });
  },
  'pay-loan': ({ id }) => {
    const li = loanInfo(state.loans.find(l => l.id === id));
    openModal({
      title: 'Record loan payment', body: paymentForm(li), submitLabel: 'Record payment',
      onSubmit: d => {
        const amount = parseAmount(d.amount);
        if (!d.date) return fail('Please enter the payment date.');
        if (!(amount > 0)) return fail('Amount must be more than zero.');
        if (amount > li.balance + EPS) return fail(`Amount is more than the remaining balance (${fmt(li.balance)}).`);
        state.payments.push({ id: uid(), ts: Date.now(), loanId: id, date: d.date, amount, note: d.note.trim() });
        commit(`Payment of ${fmt(amount)} recorded`);
      },
    });
  },
  'view-loan': ({ id }) => {
    const loan = state.loans.find(l => l.id === id);
    const li = loanInfo(loan);
    openModal({
      title: 'Loan details', body: loanDetails(li), wide: true,
      footer: `<button type="button" class="danger" data-modal-action="delete-loan" data-id="${id}">Delete loan</button>
        <span style="flex:1"></span>
        ${li.balance > EPS ? `<button type="button" data-modal-action="pay-from-details" data-id="${id}">Record payment</button>` : ''}
        <button type="button" class="primary" data-close>Close</button>`,
    });
  },

  'add-other': ({ type }) => openModal({
    title: type === 'in' ? 'Add other income' : 'Add expense',
    body: `
      <div class="fields">
        <div class="field"><label for="f-date">Date</label><input id="f-date" name="date" type="date" value="${defaultDateInYear()}" required></div>
        <div class="field"><label for="f-amount">Amount (₱)</label><input id="f-amount" name="amount" type="number" min="0.01" step="0.01" required></div>
      </div>
      <div class="field"><label for="f-desc">Description</label><input id="f-desc" name="description" placeholder="${type === 'in' ? 'e.g. bank interest, penalty fee' : 'e.g. bank fee, GCash transfer fee'}" required></div>`,
    onSubmit: d => {
      const amount = parseAmount(d.amount);
      if (!d.date) return fail('Please enter a date.');
      if (!(amount > 0)) return fail('Amount must be more than zero.');
      if (!d.description.trim()) return fail('Please add a description.');
      state.others.push({ id: uid(), ts: Date.now(), type, date: d.date, amount, description: d.description.trim() });
      commit(type === 'in' ? 'Income recorded' : 'Expense recorded');
    },
  }),
  'delete-other': ({ id }) => {
    if (!confirm('Delete this entry?')) return;
    state.others = state.others.filter(o => o.id !== id);
    commit('Entry deleted');
  },

  'add-topup': ({ id }) => openTopup(id),
  'delete-topup': ({ id }) => {
    const t = state.topups.find(o => o.id === id);
    if (!confirm(`Delete ${memberName(t.memberId)}'s ${fmt(t.amount)} top-up?`)) return;
    state.topups = state.topups.filter(o => o.id !== id);
    commit('Top-up deleted');
  },
  'add-deduction': () => openDeduction(null),
  'edit-deduction': ({ id }) => openDeduction(state.deductions.find(o => o.id === id)),
  'delete-deduction': ({ id }) => {
    const x = state.deductions.find(o => o.id === id);
    if (!confirm(`Delete the ${fmt(x.amount)} deduction for "${x.description}"? The money goes back into the fund totals.`)) return;
    state.deductions = state.deductions.filter(o => o.id !== id);
    commit('Deduction deleted');
  },
  'add-viewer': () => {
    const input = document.getElementById('viewer-email');
    const emails = input.value.split(/[\s,;]+/).map(e => e.trim().toLowerCase()).filter(Boolean);
    if (!emails.length) return;
    const bad = emails.find(e => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
    if (bad) return alert(`"${bad}" doesn't look like an email address.`);
    const next = [...new Set([...cloud.viewers, ...emails])];
    window.cloudSetViewers(next).then(() => toast(`Added ${emails.join(', ')}`)).catch(err => alert('Could not save: ' + err.message));
  },
  'remove-viewer': ({ email }) => {
    if (!confirm(`Remove ${email}? They won't be able to open the fund anymore.`)) return;
    window.cloudSetViewers(cloud.viewers.filter(e => e !== email)).then(() => toast('Removed')).catch(err => alert('Could not save: ' + err.message));
  },
  'calc-max': () => {
    const el = document.getElementById('calc-amount');
    el.value = el.dataset.loanable;
    updateCalc();
  },
  'toggle-paid': () => { ui.showPaidLoans = !ui.showPaidLoans; render(); },
  'toggle-remaining': () => { ui.includeRemainingDues = !ui.includeRemainingDues; render(); },
  print: () => window.print(),

  'close-year': () => {
    const year = Number(Y());
    const c = compute();
    const open = c.openLoans;
    const unpaidDues = c.rows.filter(r => r.remainingDues > EPS);
    const owing = c.rows.filter(r => r.owed > EPS);
    if (owing.length) {
      return alert([
        `Year ${year} can't be closed yet: ${owing.length} member(s) still owe the fund after deductions.`,
        '',
        ...owing.map(r => `• ${r.member.name}: ${fmt(r.owed)}`),
        '',
        'Record their top-ups (Year-End → Record top-up) so everyone closes with no debt and the carry-over stays whole.',
      ].join('\n'));
    }
    const msg = [
      `Close fund year ${year}?`,
      '',
      `• Total fund balance: ${fmt(c.totalBalance)}`,
      `• Payouts to members: ${fmt(sum(c.rows, r => Math.max(0, r.payout)))}`,
      c.totalTopups > EPS ? `• Member top-ups included: ${fmt(c.totalTopups)}` : '',
      `• Carry-over to ${year + 1}: ${fmt(c.retained)}`,
      open.length ? `• ${open.length} open loan(s) totalling ${fmt(sum(open, li => li.balance))} will be marked paid via payout deduction (dated Dec 31).` : '',
      unpaidDues.length ? `• Note: ${unpaidDues.length} member(s) have not completed their dues — payouts use actual contributions.` : '',
      '',
      `A backup file will be downloaded first. The active year will then switch to ${year + 1}, with contributions from Jan to ${MONTHS[endMonth() - 1]}.`,
    ].filter(x => x !== '').join('\n');
    if (!confirm(msg)) return;

    exportJSON(`sinking-fund-backup-before-closing-${year}`);
    const closeDate = `${year}-12-31`;
    open.forEach((li, i) => state.payments.push({
      id: uid(), ts: Date.now() + i, loanId: li.loan.id, date: closeDate, amount: li.balance, note: 'Deducted from year-end payout',
    }));
    const f = compute(); // recompute with loans settled
    state.history.push({
      year, closedOn: todayISO(),
      totalBalance: f.totalBalance, interestTotal: f.interestTotal, deducted: f.totalDeducted, topups: f.totalTopups, retained: f.retained, distributable: f.distributable,
      earningsPerHead: f.earningsPerHead, totalHeads: f.totalHeads,
      payouts: c.rows.map(r => ({ memberId: r.member.id, name: r.member.name, heads: r.heads, contrib: r.contrib, deductionShare: r.deductionShare, topup: r.topup, earningsShare: r.earningsShare, netShare: r.netShare, loanDeducted: r.loanBalance, payout: Math.max(0, r.payout) })),
    });
    S().openingByYear[String(year + 1)] = f.retained;
    S().year = year + 1;
    S().startMonth = 1; // a late start only applies to the first year; every later year runs from January
    commit(`Year ${year} closed. ${fmt(f.retained)} carried over to ${year + 1}.`);
  },
  'view-history': ({ index }) => {
    const h = state.history[Number(index)];
    openModal({
      title: `Payouts — ${h.year}`, wide: true,
      body: `
        <p class="muted" style="margin-bottom:12px">Closed ${fmtDate(h.closedOn)} · Total balance ${fmt(h.totalBalance)} · Earnings per head ${fmt(h.earningsPerHead)} · Carry-over ${fmt(h.retained)}</p>
        <div class="table-wrap"><table>
          <thead><tr><th>Member</th><th class="num">Heads</th><th class="num">Contributions</th><th class="num">Earnings</th><th class="num">Net share</th><th class="num">Loan deducted</th><th class="num">Payout</th></tr></thead>
          <tbody>${h.payouts.map(p => `<tr><td>${esc(p.name)}</td><td class="num">${p.heads}</td><td class="num">${fmt(p.contrib)}</td><td class="num">${fmt(p.earningsShare)}</td>
            <td class="num">${fmt(p.netShare)}</td><td class="num">${p.loanDeducted ? fmt(p.loanDeducted) : '—'}</td><td class="num"><strong>${fmt(p.payout)}</strong></td></tr>`).join('')}</tbody>
          <tfoot><tr><td>Total</td><td class="num">${sum(h.payouts, p => p.heads)}</td><td class="num">${fmt(sum(h.payouts, p => p.contrib))}</td><td class="num">${fmt(sum(h.payouts, p => p.earningsShare))}</td>
            <td class="num">${fmt(sum(h.payouts, p => p.netShare))}</td><td class="num">${fmt(sum(h.payouts, p => p.loanDeducted))}</td><td class="num">${fmt(sum(h.payouts, p => p.payout))}</td></tr></tfoot>
        </table></div>`,
      footer: '<button type="button" data-modal-action="print-modal">Print</button><button type="button" class="primary" data-close>Close</button>',
    });
  },

  'export-csv': () => {
    const rows = ledgerRows();
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['Date', 'Type', 'Member', 'Details', 'In', 'Out', 'Cash balance'].map(q).join(',')];
    lines.push([`${Y()}-01-01`, 'Opening carry-over', '', '', openingCarryOver(), '', openingCarryOver()].map(q).join(','));
    rows.forEach(r => lines.push([r.date, r.kind, r.who, r.desc, r.inAmt || '', r.outAmt || '', r.balance].map(q).join(',')));
    download(`sinking-fund-ledger-${Y()}.csv`, '﻿' + lines.join('\r\n'), 'text/csv');
  },
  'export-json': () => exportJSON(),
  'import-json': () => document.getElementById('import-file').click(),
  'load-sample': () => {
    if (!confirm('Replace ALL current data with sample data?')) return;
    state = sampleData();
    commit('Sample data loaded');
  },
  reset: () => {
    if (!confirm('Erase ALL data? This cannot be undone unless you have a backup.')) return;
    if (prompt('Type ERASE to confirm') !== 'ERASE') return;
    state = defaultState();
    commit('All data erased');
  },
};

const modalActions = {
  'pay-full': ({ amount }) => { modalForm.amount.value = amount; },
  'print-modal': () => {
    document.body.classList.add('print-modal');
    window.print();
    document.body.classList.remove('print-modal');
  },
  'delete-payment': ({ id, loan }) => {
    if (!confirm('Delete this payment?')) return;
    state.payments = state.payments.filter(p => p.id !== id);
    save(); render();
    actions['view-loan']({ id: loan });
    toast('Payment deleted');
  },
  'delete-loan': ({ id }) => {
    const pays = state.payments.filter(p => p.loanId === id).length;
    if (!confirm(`Delete this loan${pays ? ` and its ${pays} payment(s)` : ''}?`)) return;
    state.loans = state.loans.filter(l => l.id !== id);
    state.payments = state.payments.filter(p => p.loanId !== id);
    closeModal();
    commit('Loan deleted');
  },
  'pay-from-details': ({ id }) => { closeModal(); actions['pay-loan']({ id }); },
  'topup-from-statement': ({ id }) => { closeModal(); openTopup(id); },
};

function download(name, content, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

function exportJSON(base) {
  save();
  download(`${base || `sinking-fund-backup-${todayISO()}`}.json`, JSON.stringify(state, null, 2), 'application/json');
}

// ---------- event wiring ----------
view.addEventListener('click', e => {
  const el = e.target.closest('[data-action]');
  if (!el || el.tagName === 'SELECT' || el.type === 'checkbox') return;
  e.preventDefault();
  if (EDIT_ACTIONS.has(el.dataset.action) && !canEdit()) return toast('View only');
  actions[el.dataset.action]?.(el.dataset);
});
document.addEventListener('click', e => {
  const btn = e.target.closest('[data-auth]');
  if (!btn) return;
  const fn = btn.dataset.auth === 'in' ? window.cloudSignIn : window.cloudSignOut;
  fn?.().catch(err => { if (err?.code !== 'auth/popup-closed-by-user') alert('Sign-in failed: ' + err.message); });
});
view.addEventListener('input', e => { if (e.target.closest('#calc')) updateCalc(); });
view.addEventListener('change', e => {
  const el = e.target;
  if (el.dataset.action === 'contrib-filter') { ui.contribFilter = el.value; render(); }
  else if (el.type === 'checkbox' && el.dataset.action) actions[el.dataset.action]?.(el.dataset);
  else if (el.id === 'import-file' && el.files[0]) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!data.settings || !Array.isArray(data.members)) throw new Error('Not a sinking fund backup');
        if (!confirm(`Import backup with ${data.members.length} members? This replaces your current data.`)) return;
        state = normalize(data);
        commit('Backup imported');
      } catch (err) { alert('Could not import: ' + err.message); }
    };
    reader.readAsText(el.files[0]);
    el.value = '';
  }
});
view.addEventListener('submit', e => {
  if (e.target.id !== 'settings-form') return;
  e.preventDefault();
  if (!canEdit()) return;
  const f = Object.fromEntries(new FormData(e.target));
  const s = S();
  const perHead = parseAmount(f.perHead);
  const retention = parseFloat(f.retentionPct);
  const reserve = parseFloat(f.reservePct);
  const rates = [1, 2, 3].map(t => parseFloat(f['rate' + t]));
  if (!f.fundName.trim()) return alert('Please enter a fund name.');
  if (!(perHead >= 0)) return alert('Minimum contribution must be a number.');
  if (!(retention >= 0 && retention <= 100)) return alert('Retention must be between 0 and 100%.');
  if (!(reserve >= 0 && reserve <= 100)) return alert('Cash reserve must be between 0 and 100%.');
  if (rates.some(r => !(r >= 0))) return alert('Interest rates must be numbers.');
  if (Number(f.endMonth) < Number(f.startMonth)) return alert('The last contribution month can\'t be before the first.');
  s.fundName = f.fundName.trim();
  s.perHead = perHead;
  s.frequency = f.frequency;
  s.startMonth = Number(f.startMonth);
  s.endMonth = Number(f.endMonth);
  s.retentionPct = retention;
  s.reservePct = reserve;
  rates.forEach((r, i) => { s.rates[i + 1] = r; });
  const yearChanged = String(f.year) !== Y();
  // Opening carry-over belongs to the year shown in the form before any year switch.
  s.openingByYear[Y()] = parseAmount(f.opening) || 0;
  s.year = Number(f.year);
  commit(yearChanged ? `Switched to fund year ${s.year}` : 'Settings saved');
});

function route() {
  const tab = location.hash.slice(1);
  ui.tab = views[tab] ? tab : 'dashboard';
  render();
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);
window.addEventListener('storage', e => { if (e.key === STORAGE_KEY) { state = load(); render(); } });

// ---------- sample data ----------
function sampleData() {
  const s = defaultState();
  const year = Number(s.settings.year);
  const names = [['Faith', 2, 1000], ['Ana', 1, 300], ['Ben', 3, 1500], ['Carla', 1, 500], ['Dan', 2, 600]];
  s.members = names.map(([name, heads, amount], i) => ({ id: uid(), name, heads, amount, joined: '', notes: '', ts: i }));
  const today = todayISO();
  let ts = 1;
  for (let m = 1; m <= s.settings.endMonth; m++) {
    for (const day of [15, new Date(year, m, 0).getDate()]) {
      const date = `${year}-${pad(m)}-${pad(day)}`;
      if (date > today) continue;
      s.members.forEach((mem, i) => {
        if (mem.name === 'Carla' && m >= 8 && day !== 15) return; // someone falling behind
        s.contributions.push({ id: uid(), ts: ts++, memberId: mem.id, date, amount: mem.amount, note: '' });
      });
    }
  }
  const mk = (who, date, principal, term) => {
    if (date > today) return null;
    const loan = { id: uid(), ts: ts++, memberId: s.members[who].id, date, principal, term, rate: s.settings.rates[term], note: '' };
    s.loans.push(loan);
    return loan;
  };
  const pay = (loan, date, amount) => { if (loan && date <= today) s.payments.push({ id: uid(), ts: ts++, loanId: loan.id, date, amount, note: '' }); };
  const l1 = mk(1, `${year}-02-20`, 5000, 2);
  pay(l1, `${year}-03-20`, 2700); pay(l1, `${year}-04-20`, 2700);
  const l2 = mk(2, `${year}-04-05`, 10000, 3);
  pay(l2, `${year}-05-05`, 3633.33); pay(l2, `${year}-06-05`, 3633.33); pay(l2, `${year}-07-05`, 3633.34);
  const l3 = mk(4, `${year}-06-10`, 3000, 1);
  pay(l3, `${year}-07-10`, 3150);
  const l4 = mk(0, `${year}-08-01`, 8000, 3);
  pay(l4, `${year}-09-01`, 2906.67);
  mk(3, `${year}-08-25`, 4000, 2);
  s.others.push({ id: uid(), ts: ts++, type: 'out', date: `${year}-03-01`, amount: 50, description: 'Bank transfer fee' });
  return s;
}

route();
