import { useState } from 'react';
import { Alert, Badge, Button, Collapse, Group, Loader, Modal, NumberInput, Paper, Select, Stack, Table, Text, Textarea } from '@mantine/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMediaQuery } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { IconPlus, IconWallet, IconUsers } from '@tabler/icons-react';
import { apiGet, apiPost } from '../../api/client.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import DateField from '../../components/DateField.jsx';
import PageHeader, { FilterAction } from '../../components/PageHeader.jsx';
import { formatValue } from '../../format.js';
import { useT } from '../../i18n.jsx';
import EmployeesForm from './Form.jsx';

function amount(value) {
  return `${formatValue(value, 'decimal')} AFN`;
}

function status(row) {
  if (row.owed > 0) return ['due', 'orange', 'Owed'];
  if (row.advance > 0) return ['prepaid', 'blue', 'Paid ahead'];
  if (row.earned || row.paid) return ['settled', 'green', 'Paid'];
  if (!row.active) return ['inactive', 'gray', 'Inactive'];
  return ['no_activity', 'gray', 'No activity'];
}

export default function Payroll() {
  const t = useT();
  const { user } = useAuth();
  const client = useQueryClient();
  const phone = useMediaQuery('(max-width: 48em)');
  const [period, setPeriod] = useState({});
  const [filters, setFilters] = useState(false);
  const [employee, setEmployee] = useState(null);
  const [payment, setPayment] = useState(null);
  const query = useQuery({
    queryKey: ['payroll', period],
    queryFn: () => apiGet(`/payroll?${new URLSearchParams(period)}`),
    retry: false,
  });
  const result = query.data;
  const rows = result?.data ?? [];
  const columns = [
    ['employee', 'Employee'], ['cycle', 'Salary cycle'], ['earned', 'Earned in period'],
    ['paid', 'Paid in period'], ['owed', 'Owed through end date'], ['advance', 'Advance balance'], ['status', 'Status'],
  ];
  const total = (field) => amount(rows.reduce((sum, row) => sum + row[field], 0));
  const canCreate = user?.permissions?.employees?.create === 'true';
  const canEdit = user?.permissions?.employees?.update === 'true';

  function changePeriod(field, date) {
    setPeriod((current) => {
      const next = { ...current };
      if (date) next[field] = date;
      else delete next[field];
      return next;
    });
  }

  function employeeDone() {
    setEmployee(null);
    client.invalidateQueries({ queryKey: ['employees'] });
    client.invalidateQueries({ queryKey: ['payroll'] });
  }

  return (
    <Stack gap="md">
      <PageHeader
        title={t('employees', 'Payroll')}
        icon={<IconWallet size={24} />}
        color="grape"
        subtitle={result ? `${formatValue(result.from, 'date')} – ${formatValue(result.through, 'date')}` : undefined}
        actions={(
          <Group gap="xs">
            <FilterAction opened={filters} onClick={() => setFilters(!filters)} />
            {canCreate && (
              <Button leftSection={<IconPlus size={16} />} onClick={() => setEmployee('new')}>
                {t('payroll.add_employee', 'New employee')}
              </Button>
            )}
          </Group>
        )}
      />
      <Collapse in={filters}>
        <Group align="end" gap="sm">
          <DateField label={t('payroll.from', 'From')} value={period.from ?? result?.from ?? null} onChange={(v) => changePeriod('from', v)} />
          <DateField label={t('payroll.through', 'Through')} value={period.through ?? result?.through ?? null} onChange={(v) => changePeriod('through', v)} />
        </Group>
      </Collapse>
      {query.isPending && <Loader size="sm" />}
      {query.isError && <Alert color="red">{query.error.message || t('payroll.cannot_load', 'Could not load payroll.')}</Alert>}
      {result && (
        <>
          <Group gap="lg" wrap="wrap" aria-live="polite">
            <Text size="sm">{t('payroll.paid', 'Paid in period')} <Text span fw={700}>{total('paid')}</Text></Text>
            <Text size="sm">{t('payroll.owed', 'Owed through end date')} <Text span fw={700}>{total('owed')}</Text></Text>
          </Group>
          {rows.length === 0 ? (
            <Paper withBorder p="xl">
              <Group gap="sm"><IconUsers size={20} /><Text fw={600}>{t('payroll.empty', 'No employees yet')}</Text></Group>
            </Paper>
          ) : (
            <Paper withBorder>
              <Table.ScrollContainer minWidth={phone ? 0 : 720}>
                <Table className="stack-table" striped highlightOnHover verticalSpacing="sm">
                  <Table.Thead>
                    <Table.Tr>
                      {columns.map(([key, label]) => <Table.Th key={key}>{t(`payroll.${key}`, label)}</Table.Th>)}
                      {result.can_pay && <Table.Th />}
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {rows.map((row) => {
                      const [key, color, label] = status(row);
                      return (
                        <Table.Tr key={row.id}>
                          <Table.Td data-title>
                            {canEdit ? (
                              <Button variant="subtle" size="compact-sm" onClick={() => setEmployee(row.id)}>{row.name}</Button>
                            ) : <Text size="sm" fw={600}>{row.name}</Text>}
                          </Table.Td>
                          <Table.Td data-label={t('payroll.cycle', 'Salary cycle')}>
                            <Text size="sm" fw={500}>{amount(row.pay_rate)}</Text>
                            <Text size="xs">{t(`employees.pay_basis.${row.pay_basis}`, row.pay_basis)}</Text>
                          </Table.Td>
                          {columns.slice(2, 6).map(([field, heading]) => (
                            <Table.Td key={field} data-label={t(`payroll.${field}`, heading)} fw={field === 'owed' && row.owed ? 700 : 400}>{amount(row[field])}</Table.Td>
                          ))}
                          <Table.Td data-label={t('payroll.status', 'Status')}><Badge color={color} variant="light">{t(`payroll.${key}`, label)}</Badge></Table.Td>
                          {result.can_pay && (
                            <Table.Td data-actions>
                              <Button
                                size="compact-sm"
                                variant="light"
                                onClick={() => setPayment({ row, id: crypto.randomUUID() })}
                              >
                                {t('payroll.record_payment', 'Record payment')}
                              </Button>
                            </Table.Td>
                          )}
                        </Table.Tr>
                      );
                    })}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            </Paper>
          )}
        </>
      )}
      <Modal opened={employee != null} onClose={() => setEmployee(null)}
        title={employee === 'new' ? t('payroll.add_employee', 'New employee') : t('payroll.edit_employee', 'Edit employee')} size="lg">
        {employee != null && <EmployeesForm key={employee} id={employee} embedded onDone={employeeDone} />}
      </Modal>
      {payment && <Payment key={payment.id} payment={payment} accounts={result?.accounts ?? []} onClose={() => setPayment(null)} />}
    </Stack>
  );
}

function Payment({ payment, accounts, onClose }) {
  const t = useT();
  const client = useQueryClient();
  const [paid, setPaid] = useState('');
  const [account, setAccount] = useState(accounts[0] ? String(accounts[0].id) : null);
  const [note, setNote] = useState('');
  const save = useMutation({
    mutationFn: () => apiPost('/payroll/payments', {
      employee_id: payment.row.id, cash_account_id: Number(account), amount: Number(paid),
      request_id: payment.id, note,
    }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ['payroll'] });
      client.invalidateQueries({ queryKey: ['cash_accounts'] });
      client.invalidateQueries({ queryKey: ['cash_book'] });
      notifications.show({ message: t('payroll.payment_saved', 'Payment recorded'), color: 'green' });
      onClose();
    },
  });
  return (
    <Modal opened onClose={save.isPending ? () => {} : onClose}
      title={t('payroll.record_payment', 'Record payment')} size="sm">
      <form onSubmit={(event) => { event.preventDefault(); if (!save.isPending && Number(paid) > 0 && account) save.mutate(); }}>
        <Stack gap="sm">
          <Text fw={600}>{payment.row.name}</Text>
          {accounts.length === 0 && <Alert>{t('payroll.accounts_empty', 'Set up an AFN cash account to record a payment.')}</Alert>}
          <NumberInput required autoFocus label={t('ui.amount', 'Amount') + ' (AFN)'} min={0.01} decimalScale={2} value={paid} onChange={setPaid} />
          <Select required label={t('payroll.choose_account', 'Cash account')} value={account} onChange={setAccount}
            data={accounts.map((row) => ({ value: String(row.id), label: row.name }))} />
          <Textarea label={t('salary_payments.note', 'Note')} value={note} onChange={(event) => setNote(event.currentTarget.value)} />
          {save.isError && <Alert color="red">{save.error.message}</Alert>}
          <Button type="submit" loading={save.isPending} disabled={!account || Number(paid) <= 0}>
            {t('payroll.record_payment', 'Record payment')}
          </Button>
        </Stack>
      </form>
    </Modal>
  );
}
