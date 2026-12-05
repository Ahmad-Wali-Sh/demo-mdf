const express = require('express');
const { db } = require('./db.js');
const { post } = require('./ledger.js');
const { levelFor } = require('./permissions.js');

const router = express.Router();
const dayMs = 86_400_000;
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kabul', year: 'numeric', month: '2-digit', day: '2-digit' });
const payrollCalendar = new Intl.DateTimeFormat('en-u-ca-persian', { timeZone: 'UTC', day: 'numeric' });
const cents = (value) => Math.round(Number(value) * 100);
const money = (value) => value / 100;
const dateAt = (iso) => new Date(`${iso}T00:00:00Z`);
const addDay = (iso, count = 1) => new Date(+dateAt(iso) + count * dayMs).toISOString().slice(0, 10);
const today = () => {
  const values = Object.fromEntries(dayFormat.formatToParts(new Date()).map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month.padStart(2, '0')}-${values.day.padStart(2, '0')}`;
};

function dateIsValid(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(+dateAt(date)) && dateAt(date).toISOString().slice(0, 10) === date;
}

function persianDay(date) {
  return Number(payrollCalendar.formatToParts(date).find(({ type }) => type === 'day').value);
}

function dailyEarned(rate, basis, date) {
  if (basis === 'daily') return rate;
  const weekday = dateAt(date).getUTCDay();
  let day = (weekday + 1) % 7 + 1; // Saturday starts the business week.
  let length = 7;
  if (basis === 'monthly') {
    day = persianDay(dateAt(date));
    length = day;
    while (persianDay(dateAt(addDay(date, length - day + 1))) !== 1) length++;
  }
  return Math.round(rate * day / length) - Math.round(rate * (day - 1) / length);
}

// The historical amounts participate in the balance and period totals. The
// advances already applied to old sheets change the account split only.
const activitySQL = `
  SELECT l.employee_id, p.to_date AS day, 'earned' AS kind,
    l.days * l.rate + l.commission + l.bonus - l.deduction AS amount, l.paid_advance AS applied
  FROM payroll_lines l JOIN payrolls p ON p.id = l.payroll_id AND p.company_id = l.company_id
  WHERE l.company_id = ? AND p.status = 'approved'
  UNION ALL
  SELECT COALESCE(s.employee_id, l.employee_id), s.payment_date, 'paid', s.amount, s.amount
  FROM salary_payments s LEFT JOIN payroll_lines l ON l.id = s.payroll_line_id AND l.company_id = s.company_id
  WHERE s.company_id = ?
  UNION ALL
  SELECT employee_id, advance_date, 'paid', amount, 0 FROM salary_advances WHERE company_id = ?
  UNION ALL
  SELECT employee_id, event_date, CASE WHEN kind = 'payment' THEN 'paid' ELSE 'earned' END, amount, applied
  FROM payroll_events WHERE company_id = ?`;

function accumulate(balance, row, from) {
  const amount = cents(row.amount);
  const applied = cents(row.applied);
  if (row.kind === 'earned') {
    balance.owed += amount - applied;
    balance.advance -= applied;
    if (row.day >= from) balance.earnedInPeriod += amount;
  } else {
    balance.owed -= applied;
    balance.advance += amount - applied;
    if (row.day >= from) balance.paidInPeriod += amount;
  }
}

const blank = () => ({ owed: 0, advance: 0, earnedInPeriod: 0, paidInPeriod: 0 });

async function readBalances(company, through, from = through) {
  const rows = await db.all(`SELECT * FROM (${activitySQL}) activity WHERE day <= ?`, [company, company, company, company, through]);
  const balances = new Map();
  for (const row of rows) {
    if (!balances.has(row.employee_id)) balances.set(row.employee_id, blank());
    accumulate(balances.get(row.employee_id), row, from);
  }
  return balances;
}

async function event({ company, employee, key, date, kind, amount, applied, cash, note, user, lines, memo }) {
  const inserted = await db.run(
    'INSERT INTO payroll_events (company_id, employee_id, event_key, event_date, kind, amount, applied, cash_account_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [company, employee, key, date, kind, money(amount), money(applied), cash ?? null, note ?? null]
  );
  const id = inserted.lastInsertRowid;
  await post({ date, memo, lines, sourceTable: 'payroll_events', sourceId: id, sourceLabel: `PAY-${id}`, user: user ?? null, company });
  return id;
}

async function earn({ company, employee, key, date, kind, amount, balance }) {
  const applied = Math.max(0, Math.min(balance.advance, balance.owed + amount));
  const recoveryFromOwed = Math.max(0, applied - amount);
  await event({
    company, employee, key, date, kind, amount, applied,
    memo: kind === 'commission' ? 'Service commission transferred to payroll' : 'Salary accrued',
    lines: [
      { account: kind === 'commission' ? '2150' : '6200', debit: money(amount) },
      { account: '2100', debit: money(recoveryFromOwed) },
      { account: '2100', credit: money(Math.max(0, amount - applied)) },
      { account: '1250', credit: money(applied) },
    ],
  });
  balance.owed += amount - applied;
  balance.advance -= applied;
}

// The generic employee routes write salary terms in the same transaction.
// Staff from before this release start accruing at cutover or after the last
// approved sheet, whichever is later, so old salaries aren't booked twice.
async function seedExistingTerms(company, date) {
  await db.run(`
    INSERT INTO payroll_terms (company_id, employee_id, effective_date, pay_basis, rate)
    SELECT e.company_id, e.id,
      CASE WHEN e.hire_date > ? THEN e.hire_date ELSE ? END,
      e.pay_basis, CASE WHEN e.active = 1 THEN e.pay_rate ELSE 0 END
    FROM employees e
    WHERE e.company_id = ? AND NOT EXISTS (
      SELECT 1 FROM payroll_terms t WHERE t.company_id = e.company_id AND t.employee_id = e.id
    )`, [date, date, company]);
}

async function accrue(company, date, includeTodaysCommission = false) {
  const closed = addDay(date, -1);
  await seedExistingTerms(company, date);
  const terms = await db.all(`
    SELECT t.*, (SELECT MAX(a.event_date) FROM payroll_events a
      WHERE a.company_id = t.company_id AND a.employee_id = t.employee_id AND a.kind = 'accrual') AS last_accrual,
      (SELECT MAX(p.to_date) FROM payroll_lines l JOIN payrolls p ON p.id = l.payroll_id
        WHERE l.company_id = t.company_id AND l.employee_id = t.employee_id AND p.company_id = l.company_id AND p.status = 'approved') AS last_sheet
    FROM payroll_terms t WHERE t.company_id = ? ORDER BY t.employee_id, t.effective_date`, [company]);
  const balances = await readBalances(company, date);
  function forEmployee(id) {
    if (!balances.has(id)) balances.set(id, blank());
    return balances.get(id);
  }

  for (const [index, term] of terms.entries()) {
    if (term.pay_basis === 'hourly' || cents(term.rate) <= 0) continue;
    const next = terms[index + 1];
    const end = next?.employee_id === term.employee_id && next.effective_date <= closed
      ? addDay(next.effective_date, -1) : closed;
    const start = [term.effective_date, term.last_accrual && addDay(term.last_accrual), term.last_sheet && addDay(term.last_sheet)]
      .filter(Boolean).sort().at(-1);
    for (let day = start; day <= end; day = addDay(day)) {
      const amount = dailyEarned(cents(term.rate), term.pay_basis, day);
      if (amount > 0) await earn({
        company, employee: term.employee_id, key: `accrual:${term.employee_id}:${day}`,
        date: day, kind: 'accrual', amount, balance: forEmployee(term.employee_id),
      });
    }
  }

  const commissions = await db.all(`
    SELECT c.id, c.employee_id, c.entry_date, c.commission FROM worker_commissions c
    LEFT JOIN payroll_lines l ON l.id = c.payroll_line_id AND l.company_id = c.company_id
    LEFT JOIN payrolls p ON p.id = l.payroll_id AND p.company_id = c.company_id
    WHERE c.company_id = ? AND COALESCE(c.transferred, 0) = 0 AND c.commission > 0
      AND c.employee_id IS NOT NULL AND COALESCE(p.status, '') != 'approved' AND c.entry_date <= ?
    ORDER BY c.entry_date, c.id`, [company, includeTodaysCommission ? date : closed]);
  for (const commission of commissions) {
    await earn({
      company, employee: commission.employee_id, key: `commission:${commission.id}`,
      date: commission.entry_date, kind: 'commission', amount: cents(commission.commission),
      balance: forEmployee(commission.employee_id),
    });
    await db.run('UPDATE worker_commissions SET transferred = 1 WHERE id = ? AND company_id = ?', [commission.id, company]);
  }
  return balances;
}

function canRead(req) {
  return ['employees', 'payroll_lines', 'salary_payments', 'salary_advances'].every((table) => levelFor(req.user.role, table, 'read') === 'true');
}
function canPay(req) {
  return canRead(req) && levelFor(req.user.role, 'salary_payments', 'create') === 'true' &&
    levelFor(req.user.role, 'cash_accounts', 'read') === 'true';
}

router.get('/', async (req, res) => {
  if (!canRead(req)) return res.status(403).json({ error: 'Access denied.' });
  const date = today();
  const from = req.query.from || addDay(date, 1 - persianDay(dateAt(date)));
  const through = req.query.through || date;
  if (!dateIsValid(from) || !dateIsValid(through) || from > through || through > date) {
    return res.status(400).json({ error: 'Choose a valid payroll period ending today or earlier.' });
  }
  const company = req.company.id;
  const result = await db.tx(async () => {
    await accrue(company, date);
    const balances = await readBalances(company, through, from);
    const employees = await db.all('SELECT id, name, pay_basis, pay_rate, active FROM employees WHERE company_id = ? ORDER BY name, id', [company]);
    const data = employees.map((employee) => {
      const balance = balances.get(employee.id) ?? blank();
      const net = balance.owed - balance.advance;
      return {
        ...employee, owed: money(Math.max(0, net)), advance: money(Math.max(0, -net)),
        earned: money(balance.earnedInPeriod), paid: money(balance.paidInPeriod),
      };
    });
    const accounts = canPay(req) ? await db.all(
      "SELECT id, name, is_default FROM cash_accounts WHERE company_id = ? AND currency = 'AFN' AND active = 1 ORDER BY is_default DESC, name",
      [company]
    ) : [];
    return { data, from, through, today: date, accounts, can_pay: canPay(req) };
  });
  return res.json(result);
});

router.post('/payments', async (req, res) => {
  if (!canPay(req)) return res.status(403).json({ error: 'Access denied.' });
  const { employee_id: employee, cash_account_id: cash, request_id: requestId, note = '' } = req.body;
  const amount = cents(req.body.amount);
  if (!Number.isSafeInteger(employee) || employee < 1 || !Number.isSafeInteger(cash) || cash < 1 ||
      !Number.isSafeInteger(amount) || amount <= 0 || amount > 99_999_999_999 ||
      typeof requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestId) ||
      typeof note !== 'string' || note.length > 2000) {
    return res.status(400).json({ error: 'Enter an employee, an AFN cash account and a positive amount.' });
  }
  const date = today();
  const company = req.company.id;
  const key = `payment:${requestId}`;
  const result = await db.tx(async () => {
    const saved = await db.get('SELECT id, employee_id, cash_account_id, amount FROM payroll_events WHERE company_id = ? AND event_key = ?', [company, key]);
    if (saved) {
      return saved.employee_id === employee && saved.cash_account_id === cash && cents(saved.amount) === amount
        ? { id: saved.id } : { status: 409, error: 'That payment request was already used.' };
    }
    const staff = await db.get('SELECT name FROM employees WHERE company_id = ? AND id = ?', [company, employee]);
    const account = await db.get("SELECT account_code FROM cash_accounts WHERE company_id = ? AND id = ? AND currency = 'AFN' AND active = 1", [company, cash]);
    if (!staff || !account) return { status: 400, error: 'Select an employee and an active AFN account.' };
    const balances = await accrue(company, date, true);
    const balance = balances.get(employee) ?? blank();
    const applied = Math.min(amount, Math.max(0, balance.owed - balance.advance));
    const id = await event({
      company, employee, key, date, kind: 'payment', amount, applied, cash, note, user: req.user.id,
      memo: `Payroll payment · ${staff.name}`,
      lines: [
        { account: '2100', debit: money(applied) },
        { account: '1250', debit: money(amount - applied) },
        { account: account.account_code, credit: money(amount) },
      ],
    });
    await db.run(`
      INSERT INTO cash_book (company_id, cash_account_id, entry_date, doc_type, doc_no, description, amount_out, base_out)
      VALUES (?, ?, ?, 'salary', ?, ?, ?, ?)`, [company, cash, date, `PAY-${id}`, `Payroll · ${staff.name}`, money(amount), money(amount)]);
    return { id };
  });
  if (result.error) return res.status(result.status).json({ error: result.error });
  return res.status(201).json(result);
});

const privateRecords = /^\/(?:payroll_terms|payroll_events|salary_payments|salary_advances|payrolls|payroll_lines|worker_commissions)(?:\/|$)/;
function protectRecords(req, res, next) {
  if (privateRecords.test(req.path) && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return res.status(405).json({ error: 'Record payroll payments from the Payroll page.' });
  }
  if (/^\/stock_items(?:\/|$)/.test(req.path) && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return res.status(405).json({ error: 'Stock cards are updated by purchases, stock entries and stock transfers.' });
  }
  next();
}

function start() {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const date = today();
      const companies = await db.all('SELECT id FROM companies ORDER BY id');
      for (const company of companies) {
        try {
          await db.tx(() => accrue(company.id, date));
        } catch (error) {
          console.error('Payroll accrual failed for company', company.id, error);
        }
      }
    } finally {
      running = false;
    }
  }
  const run = () => tick().catch((error) => console.error('Payroll scheduler failed', error));
  run();
  setInterval(run, 15 * 60 * 1000).unref();
}

module.exports = { router, start, protectRecords };
