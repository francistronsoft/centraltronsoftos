import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../prototype/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../prototype/index.html', import.meta.url), 'utf8');
const view = source.slice(source.indexOf('function tokenStateNotice('), source.indexOf('function renderEnvironmentPagination('));
const header = html.slice(html.lastIndexOf('<thead>', html.indexOf('id="environments-table"')), html.indexOf('id="environments-table"'));
const columns = [...header.matchAll(/<th>(.*?)<\/th>/g)].map(match => match[1]);

function render(clients, search = '', status = '') {
  const table = { innerHTML: '', querySelectorAll: () => [] };
  const context = vm.createContext({
    document: { querySelector: selector => selector === '#environments-table' ? table
      : { value: { '#environment-filter': search, '#environment-status-filter': status }[selector] || '' } },
    currentClients: clients, environmentPage: 1, environmentPageSize: 20, environmentQuickFilter: '',
    permissions: {}, can: () => false, statusLabels: {}, escapeHtml: String,
    environmentHaStatus: () => false, environmentPlatform: () => 'linux', haEnvironmentLabel: () => 'HA',
    indexHealthStatus: () => ({ tone: 'online' }), environmentStatus: item => item.rawClient.status || (item.installation ? item.status || 'online' : 'unknown'),
    databaseVersion: () => '147', formatDateTime: () => 'agora', renderTokenCopy: String,
    renderEnvironmentPagination: () => {}, attachTokenCopyButtons: () => {}
  });
  vm.runInContext(`${view}; renderEnvironments();`, context);
  return [...table.innerHTML.matchAll(/<tr[\s\S]*?<\/tr>/g)]
    .map(row => [...row[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(cell => cell[1]));
}

const client = (name, version) => ({
  name, detailId: name, rawClient: {}, environment: 'servidor-01',
  installation: version === undefined ? null : { installationId: name, tronsoftos: { version } }
});

test('environment list shows the TronSystem version under its own header', () => {
  const index = columns.indexOf('Versão');
  assert.notEqual(index, -1);
  const [paired] = render([client('A', '0.1.156')]);
  assert.equal(paired.length, columns.length);
  assert.equal(paired[index], '0.1.156');
  assert.equal(render([client('B', '')])[0][index], '-');
  assert.equal(render([client('C')])[0][index], '-');
});

test('environment search matches the version and the empty row spans every column', () => {
  assert.equal(render([client('A', '0.1.156'), client('B', '0.1.128')], '0.1.128').length, 1);
  const context = view.match(/<td colspan="(\d+)"/);
  assert.equal(Number(context[1]), columns.length);
});

test('a refused token shows a warning next to the paired status', () => {
  const refused = client('A', '0.1.156');
  refused.installation.tokenRejectedAt = '2026-12-30T12:00:00.000Z';
  const index = columns.findIndex(name => /pareamento/i.test(name));
  assert.match(render([refused])[0][index], /Token recusado/);
  assert.doesNotMatch(render([client('B', '0.1.156')])[0][index], /Token recusado/);
});

test('the status filter lists only paired environments in that status', () => {
  const list = [client('A', '1'), { ...client('B', '1'), status: 'offline' }, client('C')];
  const names = status => render(list, '', status).map(row => row[0]?.split('<')[0]);
  assert.deepEqual(names('online'), ['A']);
  assert.deepEqual(names('offline'), ['B']);
  assert.equal(names('').length, 3);
});

test('dashboard counts follow the same rule as the lists they open', () => {
  const start = source.indexOf('function environmentStatus(');
  const context = vm.createContext({
    monitorStatus: item => item.status, isVisibleAlert: alert => !alert.hidden,
    currentClients: [
      { installation: {}, status: 'online' }, { installation: {}, status: 'warning' },
      { installation: {}, status: 'offline' }, { installation: {}, status: 'offline', rawClient: { status: 'inactive' } }, { status: 'online' }
    ],
    currentAlerts: [
      { status: 'open', severity: 'critical' }, { status: 'open', severity: 'critical', hidden: true },
      { status: 'resolved', severity: 'critical' }, { status: 'open', severity: 'warning' }
    ]
  });
  vm.runInContext(source.slice(start, source.indexOf('function renderMetrics(')), context);
  assert.deepEqual({ ...context.healthCounts() }, { paired: 4, online: 1, warning: 1, offline: 1, critical: 1 });
});
