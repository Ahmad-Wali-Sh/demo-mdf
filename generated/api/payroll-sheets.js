const express = require('express');
const { db, today } = require('./db.js');
const { post, reverseSource } = require('./ledger.js');
const { levelFor } = require('./permissions.js');

const router = express.Router();
const cycles = new Set(['daily', 'weekly', 'monthly']);
const openingNumber = 'PAYROLL-CARRY-FORWARD';
const dayMs = 86_400_000;
const dateAt = (value) => new Date(`${value}T00:00:00Z`);
const when = (value, days) => new Date(+dateAt(value) + days * dayMs).toISOString().slice(0, 10);
const cents = (value) => Math.round(Number(value) * 100);
const money = (value) => value / 100;
const calendar = new Intl.DateTimeFormat('en-u-ca-persian', { timeZone: 'UTC', day: 'numeric' });
const jalaliDay = (iso) => Number(calendar.formatToParts(dateAt(iso)).find((part) => part.type === 'day').value);

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(+dateAt(value)) && dateAt(value).toISOString().slice(0, 10) === value;
}

function defaultDates(cycle) {
  const now = today();
  if (cycle === 'daily') return { from_date: now, to_date: now };
  if (cycle === 'weekly') {
    const saturday = when(now, -((dateAt(now).getUTCDay() + 1) % 7));
    return { from_date: saturday, to_date: when(saturday, 6) };
  }
  const start = when(now, 1 - jalaliDay(now));
  let end = when(start, 27);
  while (jalaliDay(when(end, 1)) !== 1) end = when(end, 1);
  return { from_date: start, to_date: end };
}

function daysIn({ pay_basis: cycle, from_date: from, to_date: to }) {
  if (!cycles.has(cycle) || !validDate(from) || !validDate(to)) {
    throw new Error('Choose a daily, weekly or monthly cycle and a valid date range.');
  }
  const count = (+dateAt(to) - +dateAt(from)) / dayMs + 1;
  if ((cycle === 'daily' && count !== 1) || (cycle === 'weekly' && count !== 7) ||
      (cycle === 'monthly' && (count < 28 || count > 31))) {
    throw new Error('Choose one day, seven days, or a full month for this payroll cycle.');
  }
  return count;
}

function permits(req, table, verb) {
  return levelFor(req.user.role, table, verb) === 'true';
}

async function staffAdvances(company) {
  const rows = await db.all(`
    SELECT e.id, COALESCE(a.amount,0) + COALESCE(p.amount,0) - COALESCE(r.amount,0) AS balance
    FROM employees e
    LEFT JOIN (SELECT employee_id, SUM(amount) AS amount FROM salary_advances WHERE company_id = ? GROUP BY employee_id) a ON a.employee_id = e.id
    LEFT JOIN (SELECT employee_id, SUM(CASE WHEN kind = 'payment' THEN amount - applied ELSE -applied END) AS amount
      FROM payroll_events WHERE company_id = ? GROUP BY employee_id) p ON p.employee_id = e.id
    LEFT JOIN (SELECT employee_id, SUM(paid_advance) AS amount FROM payroll_lines WHERE company_id = ? GROUP BY employee_id) r ON r.employee_id = e.id
    WHERE e.company_id = ?`, [company, company, company, company]);
  return new Map(rows.map((row) => [row.id, money(cents(row.balance))]));
}

async function jobsFor(company, sheet) {
  if (!sheet.from_date || !sheet.to_date) return [];
  return db.all(`
    SELECT l.worker_id AS employee_id, wc.id AS commission_id, p.name AS product,
      s.sale_date AS date, s.sale_no AS factor, l.quantity,
      COALESCE(wc.commission,0) AS commission,
      CASE WHEN COALESCE(wc.transferred,0) = 1 OR (wc.payroll_line_id IS NOT NULL AND COALESCE(pl.payroll_id,0) <> ?) THEN 1 ELSE 0 END AS accounted
    FROM sale_lines l
    JOIN sales s ON s.id = l.sale_id AND s.company_id = l.company_id
    LEFT JOIN products p ON p.id = l.product_id AND p.company_id = l.company_id
    LEFT JOIN worker_commissions wc ON wc.sale_line_id = l.id AND wc.company_id = l.company_id
    LEFT JOIN payroll_lines pl ON pl.id = wc.payroll_line_id AND pl.company_id = wc.company_id
    WHERE l.company_id = ? AND s.status = 'posted' AND l.is_service = 1 AND l.worker_id IS NOT NULL
      AND s.sale_date BETWEEN ? AND ?
    ORDER BY s.sale_date, s.id, l.id`, [sheet.id ?? 0, company, sheet.from_date, sheet.to_date]);
}

function withJobs(row, jobs, advances) {
  const work = jobs.filter((job) => job.employee_id === row.employee_id);
  return {
    ...row, work, advance_balance: advances.get(row.employee_id) ?? 0,
    commission: money(work.reduce((sum, job) => sum + (job.accounted ? 0 : cents(job.commission)), 0)),
  };
}

async function coverageFor(company, sheet) {
  return db.all(`
    SELECT employee_id, event_date AS start_day, event_date AS end_day FROM payroll_events
      WHERE company_id = ? AND kind = 'accrual' AND event_date BETWEEN ? AND ?
    UNION ALL
    SELECT l.employee_id, p.from_date AS start_day, p.to_date AS end_day
      FROM payroll_lines l JOIN payrolls p ON p.id = l.payroll_id AND p.company_id = l.company_id
      WHERE p.company_id = ? AND p.status = 'approved' AND l.days > 0 AND p.from_date <= ? AND p.to_date >= ?`,
  [company, sheet.from_date, sheet.to_date, company, sheet.to_date, sheet.from_date]);
}

function uncoveredDays(sheet, hireDate, prior) {
  let days = 0;
  for (let date = sheet.from_date; date <= sheet.to_date; date = when(date, 1)) {
    if ((!hireDate || date >= hireDate) && !prior.some((item) => date >= item.start_day && date <= item.end_day)) days++;
  }
  return days;
}

async function roster(company, sheet) {
  const count = daysIn(sheet);
  const employees = await db.all(`
    SELECT id, name, hire_date, pay_rate FROM employees
    WHERE company_id = ? AND active = 1 AND pay_basis = ? AND (hire_date IS NULL OR hire_date <= ?)
    ORDER BY name,id`, [company, sheet.pay_basis, sheet.to_date]);
  const covered = await coverageFor(company, sheet);
  const jobs = await jobsFor(company, sheet);
  const advances = await staffAdvances(company);
  return employees.map((employee) => {
    const prior = covered.filter((item) => item.employee_id === employee.id);
    const payableDays = uncoveredDays(sheet, employee.hire_date, prior);
    return withJobs({
      employee_id: employee.id, employee_label: employee.name, days: payableDays,
      rate: employee.pay_rate, period_days: count, eligible_days: payableDays, bonus: 0, deduction: 0, advance_recovered: 0,
    }, jobs, advances);
  });
}

async function savedRows(company, id) {
  return db.all(`
    SELECT l.*, e.name AS employee_label, e.hire_date FROM payroll_lines l JOIN employees e ON e.id = l.employee_id AND e.company_id = l.company_id
    WHERE l.company_id = ? AND l.payroll_id = ? ORDER BY e.name,e.id`, [company, id]);
}

function adjustments(base, input, maxDays) {
  const row = { ...base };
  for (const key of ['days', 'bonus', 'deduction', 'advance_recovered']) {
    if (input?.[key] == null || input[key] === '') continue;
    const value = Number(input[key]);
    if (!Number.isFinite(value) || value < 0 || value > 999_999_999 || (key === 'days' && value > maxDays)) {
      throw new Error(`Enter a valid adjustment for ${base.employee_label}.`);
    }
    row[key] = money(cents(value));
  }
  const gross = cents(row.days * row.rate / (row.period_days ?? 1));
  if (cents(row.advance_recovered) > cents(row.advance_balance) ||
      gross + cents(row.commission) + cents(row.bonus) - cents(row.deduction) < cents(row.advance_recovered)) {
    throw new Error(`Review deductions and advance recovery for ${base.employee_label}.`);
  }
  return row;
}

async function prepareSheet(company, body, input, id = null) {
  if (id == null) {
    await validateNewPeriod(company, body);
    const rows = await roster(company, body);
    if (!rows.length) throw new Error('No active employees on this salary cycle for the selected period.');
    const edits = new Map((input ?? []).map((line) => [Number(line.employee_id), line]));
    // Rebuild the roster on the server so omitted or foreign employee IDs
    // cannot change who is included in a new sheet.
    return rows.map((row) => adjustments(row, edits.get(row.employee_id), row.days));
  }
  const sheet = await db.get('SELECT * FROM payrolls WHERE company_id = ? AND id = ?', [company, id]);
  if (sheet?.status !== 'draft') throw new Error('Only a draft payroll sheet can be changed.');
  for (const key of ['pay_basis', 'from_date', 'to_date']) {
    if (key in body && body[key] !== sheet[key]) throw new Error('The saved salary cycle and dates cannot change. Create a new sheet for a different period.');
  }
  const rows = await savedRows(company, id);
  const edits = new Map((input ?? []).map((line) => [Number(line.id), line]));
  const jobs = await jobsFor(company, sheet);
  const advances = await staffAdvances(company);
  return rows.map((row) => adjustments(withJobs(row, jobs, advances), edits.get(row.id), row.eligible_days ?? row.period_days ?? row.days));
}

async function validateNewPeriod(company, sheet) {
  daysIn(sheet);
  const conflict = await db.get(`
    SELECT payroll_no FROM payrolls WHERE company_id = ? AND pay_basis = ? AND status <> 'cancelled'
      AND from_date <= ? AND to_date >= ? LIMIT 1`, [company, sheet.pay_basis, sheet.to_date, sheet.from_date]);
  if (conflict) throw new Error(`This period overlaps payroll sheet ${conflict.payroll_no}.`);
}

async function applyTransition(company, id, from, to) {
  const sheet = await db.get('SELECT * FROM payrolls WHERE company_id = ? AND id = ?', [company, id]);
  if (!sheet || sheet.status !== from || sheet.payroll_no === openingNumber) {
    throw new Error('The sheet changed or was carried forward. Reload it to see its current status.');
  }
  if (to === 'draft') {
    const payment = await db.get('SELECT id FROM payroll_lines WHERE company_id = ? AND payroll_id = ? AND paid_amount > 0.005 LIMIT 1', [company, id]);
    if (payment) throw new Error('A paid sheet cannot be reopened.');
  }
  if (to !== 'approved') {
    await db.run(`
      UPDATE worker_commissions SET payroll_line_id = NULL WHERE company_id = ? AND payroll_line_id IN
      (SELECT id FROM payroll_lines WHERE company_id = ? AND payroll_id = ?)`, [company, company, id]);
    return;
  }
  const rows = await prepareSheet(company, {}, null, id);
  if (!rows.length) throw new Error('This sheet needs at least one employee.');
  const covered = await coverageFor(company, sheet);
  for (const row of rows) {
    const prior = covered.filter((item) => item.employee_id === row.employee_id);
    if (row.eligible_days != null && Number(row.days) > uncoveredDays(sheet, row.hire_date, prior)) {
      throw new Error(`Adjust paid days for ${row.employee_label}. Some days were already covered by another payroll sheet.`);
    }
    await db.run('UPDATE payroll_lines SET commission = ? WHERE company_id = ? AND id = ?', [row.commission, company, row.id]);
    for (const job of row.work) {
      if (job.accounted || !job.commission_id) continue;
      await db.run('UPDATE worker_commissions SET payroll_line_id = ? WHERE company_id = ? AND id = ?', [row.id, company, job.commission_id]);
    }
  }
}

async function deleteSheet(company, id, user, audit) {
  if (!company) throw Object.assign(new Error('Choose a company first.'), { status: 400 });
  return db.tx(async () => {
    const sheet = await db.get('SELECT * FROM payrolls WHERE company_id = ? AND id = ?', [company, id]);
    if (!sheet) return false;
    if (sheet.payroll_no === openingNumber) {
      throw Object.assign(new Error('The previous payroll balances are part of the opening books.'), { status: 409 });
    }
    const rows = await savedRows(company, id);
    const payment = await db.get(`
      SELECT s.id FROM salary_payments s JOIN payroll_lines l ON l.id = s.payroll_line_id AND l.company_id = s.company_id
      WHERE s.company_id = ? AND l.payroll_id = ? LIMIT 1`, [company, id]);
    if (payment || rows.some((row) => cents(row.paid_amount) > 0)) {
      throw Object.assign(new Error('This sheet has recorded payments. Correct its payments before deleting it.'), { status: 409 });
    }

    if (sheet.status === 'approved') {
      const expense = Number(sheet.posted_expense);
      const lines = [
        { account: '2100', debit: Number(sheet.posted_net) },
        { account: '1250', debit: Number(sheet.posted_advance) },
        { account: '6200', credit: Math.max(0, expense) },
        { account: '6200', debit: Math.max(0, -expense) },
        { account: '2150', credit: Number(sheet.posted_commission) },
      ].filter((line) => line.debit || line.credit);
      if (lines.length) {
        await post({ date: today(), memo: `Deleted payroll sheet · ${sheet.payroll_no}`,
          sourceTable: 'payrolls', sourceId: id, sourceLabel: sheet.payroll_no, user: user.id, company, lines });
      }
    }

    await db.run(`
      UPDATE worker_commissions SET payroll_line_id = NULL WHERE company_id = ? AND payroll_line_id IN
      (SELECT id FROM payroll_lines WHERE company_id = ? AND payroll_id = ?)`, [company, company, id]);
    await db.run('DELETE FROM payroll_lines WHERE company_id = ? AND payroll_id = ?', [company, id]);
    await db.run('DELETE FROM payrolls WHERE company_id = ? AND id = ?', [company, id]);
    if (audit) await audit('payrolls', id, 'delete', user, { ...sheet, payroll_lines: rows });
    return true;
  });
}

function netPay(row) {
  return cents(row.days * row.rate / (row.period_days ?? 1)) + cents(row.bonus) +
    cents(row.commission) - cents(row.deduction) - cents(row.advance_recovered);
}

async function paymentLine(company, lineId) {
  return db.get(`
    SELECT l.*, p.status FROM payroll_lines l JOIN payrolls p ON p.id = l.payroll_id AND p.company_id = l.company_id
    WHERE l.company_id = ? AND l.id = ?`, [company, lineId]);
}

function paymentAmount(value, limit) {
  const numeric = Number(value);
  const amount = cents(value);
  if (!Number.isFinite(numeric) || amount <= 0 ||
      Math.abs(amount / 100 - numeric) > 0.000001 || amount > limit) {
    throw new Error('The payment must be positive and cannot exceed what is still owed.');
  }
  return amount;
}

async function validatePayment(company, body) {
  const row = await paymentLine(company, body.payroll_line_id);
  const account = await db.get("SELECT id FROM cash_accounts WHERE id = ? AND company_id = ? AND active = 1 AND currency = 'AFN'", [body.cash_account_id, company]);
  if (!account || row?.status !== 'approved') throw new Error('Select an active AFN cash account and an approved salary.');
  paymentAmount(body.amount, netPay(row) - cents(row.paid_amount));
}

async function changePayment(company, id, patch, user, audit) {
  if (!company) throw Object.assign(new Error('Choose a company first.'), { status: 400 });
  return db.tx(async () => {
    const old = await db.get('SELECT * FROM salary_payments WHERE company_id = ? AND id = ?', [company, id]);
    if (!old) return null;
    const line = await paymentLine(company, old.payroll_line_id);
    if (line?.status !== 'approved') throw new Error('The salary payment must belong to an approved sheet.');
    const deleting = patch === null;
    const currentPaid = cents(line.paid_amount) - cents(old.amount);
    if (currentPaid < 0) throw new Error('This payment does not match the recorded payroll balance.');
    const total = netPay(line);
    const next = deleting ? null : {
      amount: money(paymentAmount(patch.amount ?? old.amount, total - currentPaid)),
      payment_date: patch.payment_date ?? old.payment_date,
      cash_account_id: Number(patch.cash_account_id ?? old.cash_account_id),
      note: patch.note === undefined ? old.note : patch.note,
    };
    if (next && (!validDate(next.payment_date) || !Number.isSafeInteger(next.cash_account_id) || next.cash_account_id < 1 ||
        (next.note !== null && (typeof next.note !== 'string' || next.note.length > 2000)))) {
      throw new Error('Enter a valid payment date, cash account and note.');
    }
    const cashChanged = deleting || next.amount !== Number(old.amount) || next.cash_account_id !== old.cash_account_id ||
      next.payment_date !== old.payment_date;
    if (cashChanged) {
      const account = next && await db.get(
        "SELECT account_code FROM cash_accounts WHERE company_id = ? AND id = ? AND currency = 'AFN' AND (active = 1 OR id = ?)",
        [company, next.cash_account_id, old.cash_account_id]);
      if (next && !account) throw new Error('Select an active AFN cash account.');
      const memo = `${deleting ? 'Deleted salary payment' : 'Corrected salary payment'} · ${old.payment_no}`;
      const source = { sourceTable: 'salary_payments', sourceId: id, user: user.id, company };
      const count = await reverseSource({ ...source, memo });
      if (count !== 1) throw new Error('The original journal entry could not be matched to this payment.');
      await db.run(`
        INSERT INTO cash_book (company_id, cash_account_id, entry_date, doc_type, doc_no, description, amount_in, base_in)
        VALUES (?, ?, ?, 'reversal', ?, ?, ?, ?)`, [company, old.cash_account_id, old.payment_date, old.payment_no, memo, old.amount, old.amount]);
      if (next) {
        const description = `Salary payment · ${old.payment_no}`;
        await db.run(`
          INSERT INTO cash_book (company_id, cash_account_id, entry_date, doc_type, doc_no, description, amount_out, base_out)
          VALUES (?, ?, ?, 'salary', ?, ?, ?, ?)`,
        [company, next.cash_account_id, next.payment_date, old.payment_no, description, next.amount, next.amount]);
        await post({ ...source, date: next.payment_date, memo: description, sourceLabel: old.payment_no,
          lines: [{ account: '2100', debit: next.amount }, { account: account.account_code, credit: next.amount }] });
      }
      const paid = currentPaid + (next ? cents(next.amount) : 0);
      const status = paid >= total ? 'paid' : paid > 0 ? 'partly_paid' : 'unpaid';
      await db.run('UPDATE payroll_lines SET paid_amount = ?, pay_status = ? WHERE company_id = ? AND id = ?',
        [money(paid), status, company, line.id]);
    }
    if (deleting) {
      await db.run('DELETE FROM salary_payments WHERE company_id = ? AND id = ?', [company, id]);
      if (audit) await audit('salary_payments', id, 'delete', user, old);
      return old;
    }
    await db.run(`
      UPDATE salary_payments SET amount = ?, cash_account_id = ?, payment_date = ?, note = ?
      WHERE company_id = ? AND id = ?`, [next.amount, next.cash_account_id, next.payment_date, next.note, company, id]);
    if (audit) {
      const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => old[key] !== value)
        .map(([key, value]) => [key, [old[key], value]]));
      if (Object.keys(changes).length) await audit('salary_payments', id, 'update', user, changes);
    }
    return { ...old, ...next };
  });
}

router.get('/preview', async (req, res) => {
  if (!permits(req, 'payrolls', 'create') || !permits(req, 'payroll_lines', 'read')) return res.sendStatus(403);
  if (!req.company.id) return res.status(400).json({ error: 'Choose a company first.' });
  const pay_basis = req.query.pay_basis || 'monthly';
  const sheet = { pay_basis, ...defaultDates(pay_basis), sheet_date: today() };
  if (req.query.from_date || req.query.to_date) {
    sheet.from_date = req.query.from_date;
    sheet.to_date = req.query.to_date;
  }
  try {
    await validateNewPeriod(req.company.id, sheet);
    return res.json({ ...sheet, rows: await roster(req.company.id, sheet) });
  } catch (error) {
    if (!req.query.from_date && !req.query.to_date) return res.json({ ...sheet, rows: [], error: error.message });
    return res.status(400).json({ error: error.message });
  }
});

router.get('/:id', async (req, res) => {
  if (!permits(req, 'payrolls', 'read') || !permits(req, 'payroll_lines', 'read')) return res.sendStatus(403);
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  const company = req.company.id;
  const sheet = await db.get('SELECT * FROM payrolls WHERE company_id = ? AND id = ?', [company, id]);
  if (!sheet) return res.sendStatus(404);
  const jobs = await jobsFor(company, sheet);
  const advances = await staffAdvances(company);
  const rows = (await savedRows(company, sheet.id)).map((row) => {
    const details = withJobs(row, jobs, advances);
    return { ...details, commission: sheet.status === 'draft' ? details.commission : row.commission };
  });
  const canReadPayments = permits(req, 'salary_payments', 'read');
  const canPay = permits(req, 'salary_payments', 'create') && permits(req, 'cash_accounts', 'read');
  const canEdit = canReadPayments && permits(req, 'salary_payments', 'update') && permits(req, 'cash_accounts', 'read');
  const canDelete = canReadPayments && permits(req, 'salary_payments', 'delete');
  const accounts = canPay || canEdit ? await db.all(
    "SELECT id, name FROM cash_accounts WHERE company_id = ? AND currency = 'AFN' AND active = 1 ORDER BY is_default DESC, name",
    [company]
  ) : [];
  const payments = canReadPayments ? await db.all(`
    SELECT s.id,s.payroll_line_id,s.payment_no,s.payment_date,s.amount,s.note,s.cash_account_id,c.name AS cash_account_name
    FROM salary_payments s JOIN payroll_lines l ON l.id = s.payroll_line_id AND l.company_id = s.company_id
    LEFT JOIN cash_accounts c ON c.id = s.cash_account_id AND c.company_id = s.company_id
    WHERE s.company_id = ? AND l.payroll_id = ? ORDER BY s.payment_date DESC,s.id DESC`, [company, sheet.id]) : [];
  return res.json({ ...sheet, rows, accounts, payments, carried: sheet.payroll_no === openingNumber,
    can_pay: canPay, can_edit_payment: canEdit, can_delete_payment: canDelete });
});

const systemTables = /^\/(?:stock_items|payroll_terms|payroll_events|payroll_lines|worker_commissions)(?:\/|$)/;
function protectRecords(req, res, next) {
  // Receiving can open a card. Its create guard requires zero quantity
  // and cost, with all subsequent stock changes coming from documents.
  if (req.method === 'POST' && /^\/stock_items\/?$/.test(req.path)) return next();
  if (systemTables.test(req.path) && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return res.status(405).json({ error: 'This record is managed through its source document.' });
  }
  next();
}

// The previous payroll screen already posted these amounts. Bridge them into
// payable sheet rows without touching cash or booking the expense again.
async function carryForward() {
  await db.tx(async () => {
    const companies = await db.all('SELECT DISTINCT company_id FROM payroll_events');
    for (const row of companies) {
      const company = row.company_id;
      if (await db.get('SELECT id FROM payrolls WHERE company_id = ? AND payroll_no = ?', [company, openingNumber])) continue;
      const events = await db.all(`
        SELECT employee_id, SUM(CASE WHEN kind = 'payment' THEN -applied ELSE amount - applied END) AS owed
        FROM payroll_events WHERE company_id = ? GROUP BY employee_id`, [company]);
      const deltas = events.filter((item) => cents(item.owed) !== 0);
      if (!deltas.length) continue;
      const { lastInsertRowid: sheetId } = await db.run(`
        INSERT INTO payrolls (company_id, payroll_no, pay_basis, period, sheet_date, status)
        VALUES (?, ?, 'monthly', 'Previous payroll balances', ?, 'approved')`, [company, openingNumber, today()]);
      for (const item of deltas) {
        const amount = cents(item.owed);
        if (amount > 0) {
          await db.run(`
            INSERT INTO payroll_lines (company_id, payroll_id, employee_id, days, rate, pay_status)
            VALUES (?, ?, ?, 1, ?, 'unpaid')`, [company, sheetId, item.employee_id, money(amount)]);
          continue;
        }
        let remaining = -amount;
        const prior = await db.all(`
          SELECT l.* FROM payroll_lines l JOIN payrolls p ON p.id = l.payroll_id AND p.company_id = l.company_id
          WHERE l.company_id = ? AND l.employee_id = ? AND p.status = 'approved' AND l.pay_status IN ('unpaid','partly_paid')
          ORDER BY p.sheet_date,p.id,l.id`, [company, item.employee_id]);
        for (const line of prior) {
          const net = cents(line.days * line.rate / (line.period_days ?? 1) + line.bonus + line.commission - line.deduction - line.advance_recovered);
          const paid = cents(line.paid_amount);
          const applied = Math.max(0, Math.min(remaining, net - paid));
          if (!applied) continue;
          await db.run('UPDATE payroll_lines SET paid_amount = ?, pay_status = ? WHERE company_id = ? AND id = ?',
            [money(paid + applied), paid + applied === net ? 'paid' : 'partly_paid', company, line.id]);
          remaining -= applied;
          if (!remaining) break;
        }
      }
    }
  });
}

module.exports = { router, protectRecords, prepareSheet, applyTransition, validatePayment, changePayment, deleteSheet, carryForward };
