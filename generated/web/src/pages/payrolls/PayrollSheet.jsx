import { useState } from 'react';
import { Alert, Badge, Button, Group, Loader, Menu, Modal, NumberInput, Paper, Select, Stack, Table, Text, Textarea } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconCalendarDollar, IconPrinter } from '@tabler/icons-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiDelete, apiGet, apiPost, apiPut } from '../../api/client.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import DateField from '../../components/DateField.jsx';
import PageHeader, { PageActionsMenu, useBackNavigation } from '../../components/PageHeader.jsx';
import { formatValue } from '../../format.js';
import { useT } from '../../i18n.jsx';

const amount = (value) => `${formatValue(value, 'decimal')} AFN`;
const gross = (row) => Math.round(Number(row.days) * Number(row.rate) / (row.period_days ?? 1) * 100) / 100;
const total = (row) => gross(row) + Number(row.commission) + Number(row.bonus) - Number(row.deduction) - Number(row.advance_recovered);
const statusColors = { draft: 'gray', approved: 'green', cancelled: 'red' };

function refreshPayment(client, id) {
  return Promise.all([
    ['payroll-sheet', id], ['payrolls'], ['employees'], ['cash_accounts'], ['cash_book'], ['salary_payments'],
  ].map((queryKey) => client.invalidateQueries({ queryKey })));
}

export default function PayrollSheet() {
  const { id } = useParams();
  const isNew = !id || id === 'new';
  return <Editor key={id ?? 'new'} id={id} isNew={isNew} />;
}

function Editor({ id, isNew }) {
  const t = useT();
  const { user } = useAuth();
  const client = useQueryClient();
  const navigate = useNavigate();
  const goBack = useBackNavigation('/payrolls');
  const phone = useMediaQuery('(max-width: 48em)');
  const [basis, setBasis] = useState('monthly');
  const [period, setPeriod] = useState({});
  const [sheetDate, setSheetDate] = useState(null);
  const [note, setNote] = useState(null);
  const [edits, setEdits] = useState({});
  const [payment, setPayment] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const incomplete = (period.from_date && !period.to_date) || (!period.from_date && period.to_date);
  const query = useQuery({
    queryKey: ['payroll-sheet', id, isNew ? { basis, ...period } : null],
    queryFn: () => isNew
      ? apiGet(`/payroll-sheets/preview?${new URLSearchParams({ pay_basis: basis, ...period })}`)
      : apiGet(`/payroll-sheets/${id}`),
    enabled: !isNew || !incomplete,
    retry: false,
  });
  const result = query.data;
  const from = period.from_date ?? result?.from_date ?? null;
  const through = period.to_date ?? result?.to_date ?? null;
  const rows = (result?.rows ?? []).map((row) => ({ ...row, ...edits[row.employee_id] }));
  const canEdit = isNew
    ? user?.permissions?.payrolls?.create === 'true'
    : result?.status === 'draft' && user?.permissions?.payrolls?.update === 'true';
  const canTransition = !isNew && user?.permissions?.payrolls?.update === 'true' && !result?.carried;
  const canDelete = !isNew && Boolean(result) && !result.carried && user?.permissions?.payrolls?.delete === 'true';
  const hasPayments = rows.some((row) => Number(row.paid_amount) > 0);

  function changeRange(field, value) {
    setPeriod({ from_date: from ?? '', to_date: through ?? '', [field]: value ?? '' });
    setError('');
  }

  function adjust(row, key, value) {
    setEdits((old) => ({ ...old, [row.employee_id]: { ...old[row.employee_id], [key]: value } }));
  }

  async function run(action) {
    setError('');
    setBusy(true);
    try {
      if (action === 'delete') {
        await apiDelete(`/payrolls/${id}`);
        await Promise.all(['payrolls', 'employees', 'worker_commissions', 'salary_advances']
          .map((key) => client.invalidateQueries({ queryKey: [key] })));
        navigate('/payrolls', { replace: true });
        return;
      }
      const payroll_lines = rows.map((row) => ({
        id: row.id, employee_id: row.employee_id, days: Number(row.days),
        bonus: Number(row.bonus), deduction: Number(row.deduction), advance_recovered: Number(row.advance_recovered),
      }));
      if (isNew) {
        const created = await apiPost('/payrolls', {
          pay_basis: basis, from_date: from, to_date: through,
          period: `${formatValue(from, 'date')} – ${formatValue(through, 'date')}`,
          sheet_date: sheetDate, note, payroll_lines,
        });
        await client.invalidateQueries({ queryKey: ['payrolls'] });
        navigate(`/payrolls/${created.id}`, { replace: true });
        return;
      }
      if (action === 'save' || (action === 'approved' && (Object.keys(edits).length || note !== null))) {
        await apiPut(`/payrolls/${id}`, { note: note ?? result?.note, payroll_lines });
      }
      if (action !== 'save') await apiPost(`/payrolls/${id}/transition`, { to: action });
      setNote(null);
      setEdits({});
      await Promise.all([
        client.invalidateQueries({ queryKey: ['payrolls'] }),
        client.invalidateQueries({ queryKey: ['payroll-sheet', id] }),
        client.invalidateQueries({ queryKey: ['employees'] }),
      ]);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function removePayment(entry) {
    if (!window.confirm(t('payroll.delete_payment_confirm', 'Delete this payment and reverse its accounting entries?'))) return;
    setError('');
    setBusy(true);
    try {
      await apiDelete(`/salary_payments/${entry.id}`);
      await refreshPayment(client, id);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  const title = isNew ? t('payroll.sheet_create', 'New payroll sheet') :
    result?.carried ? t('payroll.previous_balances', 'Previous payroll balances') : result?.payroll_no ?? t('payrolls', 'Payroll Sheets');
  const columns = [
    ['employee', t('payroll.employee', 'Employee')],
    ['days', t('payroll.sheet_days', 'Paid days')],
    ['base', t('payroll_lines.gross_pay', 'Base salary')],
    ['work', t('payroll.work_done', 'Work done')],
    ['bonus', t('payroll_lines.bonus', 'Bonus')],
    ['deduction', t('payroll_lines.deduction', 'Deduction')],
    ['advance_recovered', t('payroll_lines.advance_recovered', 'Advance recovered')],
    ['net', t('payroll_lines.net_pay', 'Net pay')],
  ];
  const showPayments = result?.status === 'approved';

  return (
    <Stack gap="md">
      <PageHeader title={title} icon={<IconCalendarDollar size={24} />} color="grape"
        subtitle={result?.status ? t(`payrolls.status.${result.status}`, result.status) : undefined}
        actions={(
          <Group gap="xs">
            {!isNew && result && (
              <PageActionsMenu>
                <Menu.Item component={Link} to={`/payrolls/${id}/print`} target="_blank" leftSection={<IconPrinter size={16} />}>
                  {t('ui.print', 'Print')}
                </Menu.Item>
                {canTransition && result?.status === 'draft' && (
                  <Menu.Item color="red" onClick={() => {
                    if (window.confirm(t('payroll.cancel_confirm', 'Cancel this draft payroll sheet?'))) run('cancelled');
                  }}>{t('payroll.cancel_sheet', 'Cancel sheet')}</Menu.Item>
                )}
                {canTransition && showPayments && !hasPayments && (
                  <Menu.Item disabled={busy} onClick={() => run('draft')}>{t('payroll.reopen_sheet', 'Undo approval')}</Menu.Item>
                )}
                {canDelete && (
                  <Menu.Item color="red" disabled={busy || hasPayments}
                    title={hasPayments ? t('payroll.delete_paid', 'Correct recorded payments before deleting this sheet.') : undefined}
                    onClick={() => {
                      if (window.confirm(t('payroll.delete_confirm', 'Delete this payroll sheet? Its approval entries will be reversed.'))) run('delete');
                    }}>
                    {t('payroll.delete_sheet', 'Delete sheet')}
                  </Menu.Item>
                )}
              </PageActionsMenu>
            )}
            {canEdit && (
              <Button variant={isNew ? 'filled' : 'default'} disabled={!rows.length || busy || query.isFetching || (isNew && (!from || !through))} onClick={() => run('save')}>
                {t('ui.save', 'Save')}
              </Button>
            )}
            {canTransition && result?.status === 'draft' && (
              <Button loading={busy} disabled={!rows.length} onClick={() => run('approved')}>
                {t('payroll.approve_sheet', 'Approve sheet')}
              </Button>
            )}
          </Group>
        )}
      />
      {query.isPending && !query.data && !incomplete && <Loader size="sm" />}
      {(error || query.error?.message || result?.error) && <Alert color="red">{error || query.error?.message || result?.error}</Alert>}
      {(isNew || result) && !result?.carried && (
        <Paper withBorder p="md">
          <Stack gap="sm">
            <Group align="end" grow>
              <Select label={t('payroll.cycle', 'Salary cycle')} value={isNew ? basis : result?.pay_basis}
                data={['daily', 'weekly', 'monthly'].map((value) => ({ value, label: t(`payrolls.pay_basis.${value}`, value) }))}
                disabled={!isNew || busy} allowDeselect={false}
                onChange={(value) => { setBasis(value); setPeriod({}); setEdits({}); setError(''); }} />
              <DateField label={t('payroll.from', 'From')} value={from || null}
                disabled={!isNew || busy} onChange={(value) => changeRange('from_date', value)} />
              <DateField label={t('payroll.through', 'Through')} value={through || null}
                disabled={!isNew || busy} onChange={(value) => changeRange('to_date', value)} />
              {(isNew || result?.sheet_date) && <DateField label={t('payrolls.sheet_date', 'Sheet date')}
                value={isNew ? sheetDate ?? result?.sheet_date : result.sheet_date} disabled={!isNew || busy} onChange={setSheetDate} />}
            </Group>
            {(canEdit || (note ?? result?.note)) && <Textarea label={t('payrolls.note', 'Note')}
              value={note ?? result?.note ?? ''} readOnly={!canEdit} onChange={(event) => setNote(event.currentTarget.value)} />}
          </Stack>
        </Paper>
      )}
      {result && !result.error && !rows.length && <Text>{t('payroll.no_staff', 'No active employees on this salary cycle for the selected period.')}</Text>}
      {rows.length > 0 && (
        <>
          <Group gap="md">
            {result?.status && <Badge color={statusColors[result.status]} variant="light">{t(`payrolls.status.${result.status}`, result.status)}</Badge>}
            <Text size="sm">{t('payroll_lines.net_pay', 'Net pay')} <Text span fw={700}>{amount(rows.reduce((sum, row) => sum + total(row), 0))}</Text></Text>
          </Group>
          {showPayments && result.can_pay && result.accounts.length === 0 && (
            <Alert>{t('payroll.accounts_empty', 'Set up an AFN cash account to record a payment.')}</Alert>
          )}
          <Paper withBorder>
            <Table.ScrollContainer minWidth={phone ? 0 : 980}>
              <Table className="stack-table" striped verticalSpacing="sm">
                <Table.Thead>
                  <Table.Tr>
                    {columns.map(([key, title]) => <Table.Th key={key}>{title}</Table.Th>)}
                    {showPayments && <Table.Th>{t('payroll_lines.owed', 'Still owed')}</Table.Th>}
                    {showPayments && result.can_pay && <Table.Th />}
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {rows.map((row) => {
                    const owed = Math.max(0, Math.round((total(row) - Number(row.paid_amount ?? 0)) * 100) / 100);
                    const entries = (result?.payments ?? []).filter((entry) => entry.payroll_line_id === row.id);
                    return (
                      <Table.Tr key={row.employee_id}>
                        <Table.Td data-title fw={600}>{row.employee_label}</Table.Td>
                        <Table.Td data-label={columns[1][1]}>
                          {canEdit ? <NumberInput aria-label={`${columns[1][1]} · ${row.employee_label}`} min={0}
                            max={row.eligible_days ?? row.period_days ?? row.days} decimalScale={2} w={84} size="xs" value={row.days}
                            onChange={(value) => adjust(row, 'days', value)} /> : row.days}
                        </Table.Td>
                        <Table.Td data-label={columns[2][1]}>{amount(gross(row))}</Table.Td>
                        <Table.Td data-label={columns[3][1]}>
                          <Text size="sm">{amount(row.commission)}</Text>
                          {row.work?.length > 0 && (
                            <details>
                              <summary>{t('payroll.work_count', '{count} jobs', { count: row.work.length })}</summary>
                              {row.work.map((job, index) => (
                                <Text key={`${job.factor}-${index}`} size="xs" my={4}>
                                  {job.product ?? job.factor} · {formatValue(job.quantity, 'decimal')} · {job.factor} · {formatValue(job.date, 'date')}
                                  {' · '}{job.accounted ? t('payroll.work_accounted', 'Already accounted for') : amount(job.commission)}
                                </Text>
                              ))}
                            </details>
                          )}
                        </Table.Td>
                        {columns.slice(4, 7).map(([field, label]) => (
                          <Table.Td key={field} data-label={label}>
                            {canEdit ? (
                              <NumberInput aria-label={`${label} · ${row.employee_label}`} min={0} decimalScale={2} w={100} size="xs"
                                description={field === 'advance_recovered' && row.advance_balance > 0 ? amount(row.advance_balance) : undefined}
                                value={row[field]} onChange={(value) => adjust(row, field, value)} />
                            ) : amount(row[field])}
                          </Table.Td>
                        ))}
                        <Table.Td data-label={columns[7][1]} fw={600}>{amount(total(row))}</Table.Td>
                        {showPayments && (
                          <Table.Td data-label={t('payroll_lines.owed', 'Still owed')}>
                            <Text size="sm" fw={700}>{amount(owed)}</Text>
                            <Text size="xs" c="dimmed">{t('payroll_lines.paid_amount', 'Paid')} {amount(row.paid_amount)}</Text>
                            {entries.length > 0 && (
                              <details>
                                <summary>{t('payroll.payment_history', 'Payment history')}</summary>
                                <Stack gap="xs" my="xs">
                                  {entries.map((entry) => (
                                    <div key={entry.id}>
                                      <Text size="xs" fw={600}>{entry.payment_no} · {amount(entry.amount)}</Text>
                                      <Text size="xs">{formatValue(entry.payment_date, 'date')} · {entry.cash_account_name}</Text>
                                      {entry.note && <Text size="xs">{entry.note}</Text>}
                                      <Group gap={4}>
                                        {result.can_edit_payment && (
                                          <Button variant="subtle" size="compact-xs" disabled={busy}
                                            onClick={() => setPayment({ row, entry, owed: Math.round((owed + Number(entry.amount)) * 100) / 100, key: entry.id })}>
                                            {t('payroll.edit_payment', 'Edit payment')}
                                          </Button>
                                        )}
                                        {result.can_delete_payment && (
                                          <Button color="red" variant="subtle" size="compact-xs" disabled={busy}
                                            onClick={() => removePayment(entry)}>{t('payroll.delete_payment', 'Delete payment')}</Button>
                                        )}
                                      </Group>
                                    </div>
                                  ))}
                                </Stack>
                              </details>
                            )}
                          </Table.Td>
                        )}
                        {showPayments && result.can_pay && (
                          <Table.Td data-actions>
                            {owed > 0 && (
                              <Button size="compact-sm" disabled={!result.accounts.length}
                                onClick={() => setPayment({ row, owed, key: crypto.randomUUID() })}>
                                {t('payroll.pay_employee', 'Pay')}
                              </Button>
                            )}
                          </Table.Td>
                        )}
                      </Table.Tr>
                    );
                  })}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          </Paper>
        </>
      )}
      <Group>
        <Button onClick={goBack} variant="subtle">{t('ui.back', 'Back')}</Button>
      </Group>
      {payment && <Payment key={payment.key} id={id} payment={payment} accounts={result.accounts} close={() => setPayment(null)} />}
    </Stack>
  );
}

function Payment({ id, payment, accounts, close }) {
  const t = useT();
  const client = useQueryClient();
  const existing = payment.entry;
  const [paid, setPaid] = useState(existing?.amount ?? payment.owed);
  const [account, setAccount] = useState(String(existing?.cash_account_id ?? accounts[0]?.id ?? '') || null);
  const [date, setDate] = useState(existing?.payment_date ?? null);
  const [note, setNote] = useState(existing?.note ?? '');
  const options = accounts.map((entry) => ({ value: String(entry.id), label: entry.name }));
  if (existing?.cash_account_id && !options.some((entry) => entry.value === String(existing.cash_account_id))) {
    options.push({ value: String(existing.cash_account_id), label: existing.cash_account_name ?? String(existing.cash_account_id) });
  }
  const enabled = account && Number(paid) > 0 && Number(paid) <= payment.owed && (!existing || date);
  const save = useMutation({
    mutationFn: () => {
      const fields = { cash_account_id: Number(account), amount: Number(paid), note, payment_date: date || undefined };
      return existing
        ? apiPut(`/salary_payments/${existing.id}`, fields)
        : apiPost('/salary_payments', { ...fields, payroll_line_id: payment.row.id, request_key: payment.key });
    },
    onSuccess: async () => {
      await refreshPayment(client, id);
      close();
    },
  });
  return (
    <Modal opened onClose={save.isPending ? () => {} : close}
      title={existing ? t('payroll.edit_payment', 'Edit payment') : t('payroll.record_payment', 'Record payment')} size="sm">
      <form onSubmit={(event) => { event.preventDefault(); if (!save.isPending && enabled) save.mutate(); }}>
        <Stack>
          <Text fw={700}>{payment.row.employee_label}</Text>
          <NumberInput label={t('ui.amount', 'Amount') + ' (AFN)'} required value={paid} min={0.01} max={payment.owed} decimalScale={2} onChange={setPaid} />
          <Select label={t('payroll.choose_account', 'Cash account')} required value={account} onChange={setAccount} data={options} />
          {existing && <DateField label={t('salary_payments.payment_date', 'Payment date')} value={date} onChange={setDate} />}
          <Textarea label={t('salary_payments.note', 'Note')} value={note} maxLength={2000}
            onChange={(event) => setNote(event.currentTarget.value)} />
          {save.isError && <Alert color="red">{save.error.message}</Alert>}
          <Button type="submit" loading={save.isPending} disabled={!enabled}>
            {existing ? t('ui.save', 'Save') : t('payroll.pay_employee', 'Pay')}
          </Button>
        </Stack>
      </form>
    </Modal>
  );
}
