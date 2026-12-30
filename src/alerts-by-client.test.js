import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const server = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
const app = readFileSync(new URL('../prototype/app.js', import.meta.url), 'utf8');

function serverContext() {
  let id = 0;
  const context = vm.createContext({
    randomUUID: () => `id-${++id}`, nowIso: () => '2026-12-28T12:00:00.000Z',
    normalizeSeverity: String, toSlug: String, databaseIdentity: database => String(database.alias || '')
  });
  vm.runInContext(server.slice(server.indexOf('function hasNumber('), server.indexOf('const tokenRejectionInterval')), context);
  vm.runInContext(server.slice(server.indexOf('function heartbeatAlertCode('), server.indexOf('function publicPairingToken(')), context);
  return context;
}

test('a database problem stays as one open alert across heartbeats and closes when it recovers', () => {
  const context = serverContext();
  const db = { alerts: [] };
  const installation = { installationId: 'i1', clientId: 'c1', database: { alias: 'erp', ok: false } };
  const heartbeat = alerts => {
    context.syncDatabaseHealthAlerts(db, installation);
    context.upsertHeartbeatAlerts(db, installation, alerts);
  };
  for (let index = 0; index < 5; index += 1) heartbeat([]);
  assert.equal(db.alerts.length, 1);
  assert.equal(db.alerts[0].status, 'open');
  heartbeat([{ code: 'BACKUP', title: 'Backup', severity: 'warning' }]);
  assert.equal(db.alerts.length, 2);
  installation.database = { alias: 'erp', ok: true };
  heartbeat([]);
  assert.deepEqual(db.alerts.map(alert => alert.status), ['resolved', 'resolved']);
});

function render(alerts, filters = {}, expanded = new Map()) {
  const list = { innerHTML: '', querySelectorAll: () => [] };
  const values = { '#alert-filter': filters.severity, '#alert-status-filter': filters.status, '#alert-search': filters.search };
  const context = vm.createContext({
    document: { querySelector: selector => selector === '#alerts-list' ? list : { value: values[selector] || '' } },
    currentAlerts: alerts, alertGroupsExpanded: expanded, isVisibleAlert: () => true, escapeHtml: String,
    severityLabels: {}, formatRelativeTime: String, formatDateTime: String,
    alertContext: alert => ({ client: { id: alert.clientId }, clientName: `Loja ${alert.clientId}`, environment: alert.installationId })
  });
  vm.runInContext(`${app.slice(app.indexOf('function alertTime('), app.indexOf('function renderResellers('))}; renderAlerts();`, context);
  return list.innerHTML.split('<details').slice(1);
}

const alert = (clientId, code, hour, extra = {}) => ({
  clientId, installationId: `i-${clientId}`, code, title: code, message: `msg ${hour}`,
  severity: 'warning', status: 'resolved', openedAt: `2026-12-28T${hour}:00:00.000Z`, ...extra
});

test('groups by client and joins repeated alerts, keeping the open one', () => {
  const groups = render([
    alert('A', 'gap', '10', { status: 'open' }), alert('A', 'gap', '08'), alert('A', 'gap', '11'), alert('A', 'disco', '09'),
    alert('B', 'offline', '07', { status: 'open', severity: 'critical' })
  ]);
  assert.equal(groups.length, 2);
  assert.match(groups[0], /Loja B[\s\S]*1 aberto \(1 critico\)/);
  assert.equal(groups[1].match(/<article/g).length, 2);
  assert.match(groups[1], /msg 10[\s\S]*3 ocorrencias[\s\S]*Aberto/);
});

test('filters by current status and remembers what the user collapsed', () => {
  const alerts = [alert('A', 'gap', '10', { status: 'open' }), alert('A', 'gap', '08'), alert('B', 'disco', '09')];
  assert.match(render(alerts, { status: 'open' }).join(), /Loja A/);
  assert.doesNotMatch(render(alerts, { status: 'resolved' }).join(), /Loja A/);
  assert.equal(render(alerts, { search: 'loja b' }).length, 1);
  assert.match(render(alerts)[0], /" open>/);
  assert.doesNotMatch(render(alerts, {}, new Map([['A', false]]))[0], /" open>/);
});

test('shows when the problem began on the client, even if the delivery was late', () => {
  const context = serverContext();
  const db = { alerts: [] };
  const installation = { installationId: 'i1', clientId: 'c1' };
  const send = startedAt => context.upsertHeartbeatAlerts(db, installation, [{ code: 'MEM', title: 'Memoria', severity: 'warning', startedAt }]);
  send(undefined);
  assert.equal(db.alerts[0].openedAt, '2026-12-28T12:00:00.000Z');
  send('2026-12-28T05:05:04.550Z');
  send('2026-12-28T09:00:00.000Z');
  assert.equal(db.alerts.length, 1);
  assert.equal(db.alerts[0].openedAt, '2026-12-28T05:05:04.550Z');
  for (const invalid of ['2027-01-01T00:00:00.000Z', 'x', null]) assert.equal(context.alertStartedAt({ startedAt: invalid }), '2026-12-28T12:00:00.000Z');
  assert.equal(context.alertStartedAt({ details: { alert: { createdAt: '2026-12-28T05:05:04.550Z' } } }), '2026-12-28T05:05:04.550Z');
});

test('a missing gap reading is not zero: it neither hides nor closes a gap alert', () => {
  const context = serverContext();
  const db = { alerts: [] };
  const installation = { installationId: 'i1', clientId: 'c1', database: { alias: 'erp', transactionGap: { gap: null },
    transactionHealth: { oldestTransaction: 100, nextTransaction: 2_000_100 } } };
  const sync = () => context.syncDatabaseHealthAlerts(db, installation);
  sync();
  assert.equal(db.alerts[0].severity, 'critical');
  installation.database.transactionHealth = { oldestTransaction: null, nextTransaction: null };
  sync();
  assert.equal(db.alerts[0].status, 'open');
  installation.database.transactionGap = { gap: 20 };
  sync();
  assert.equal(db.alerts[0].status, 'resolved');
});
