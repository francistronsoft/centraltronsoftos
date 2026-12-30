import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../prototype/app.js', import.meta.url), 'utf8');
const transactionView = source.slice(source.indexOf('function transactionHealthForDatabase('), source.indexOf('function firebirdSessionsForDatabase('));
const haView = source.slice(source.indexOf('function detailPanel('), source.indexOf('function renderHaOperationalPanel('));

function context() {
  const helpers = {
    storageInfo: () => ({}), gaugeValue: () => null, quotaGaugeValue: () => null,
    metricSeriesValues: () => [], bytesLabel: String, escapeHtml: String,
    monitoredDatabases: database => database.databases || [],
    databaseDisplayName: database => database.name,
    databaseDisplayAlias: database => database.alias,
    integerLabel: String, formatDateTime: String
  };
  for (const name of ['detailGauge', 'quotaGaugeCaption', 'detailItem', 'serverTimeCaption',
    'databaseGrowthChart', 'metricHistoryPanel', 'renderDatabasesIndexAuditHistory', 'renderBackupFiles', 'backupPanelLabel', 'renderServiceInventory', 'environmentPlatform',
    'detailTemperaturePanel', 'renderDatabaseSummary', 'renderFirebirdSessions', 'firebirdMetricsPanel']) {
    helpers[name] = () => `<div data-existing-panel="${name}"></div>`;
  }
  const result = vm.createContext(helpers);
  vm.runInContext(transactionView + haView, result);
  return result;
}

test('HA primary and standby render their own transaction gap without losing existing panels', () => {
  const view = context();
  for (const [hostname, gap] of [['primary', 2], ['standby', 532100]]) {
    const html = view.renderNodePanels({
      host: { hostname },
      databaseInfo: { databases: [{ name: hostname, alias: 'erp_tronsoft',
        transactionHealth: { oldestTransaction: 4137437, oldestActive: 4137438, nextTransaction: 4137437 + gap },
        transactionGap: { gap }, indexHealth: { checkedAt: '2026-11-03T00:16:04Z' }
      }] }
    }, 'firebird');
    assert.match(html, /Transacoes Firebird/);
    assert.ok(html.includes(`<span>Gap de transacoes</span><strong>${gap}</strong>`));
    assert.ok(html.includes('<span>Mais antiga</span><strong>4137437</strong>'));
    assert.equal((html.match(/transaction-health-panel/g) || []).length, 1);
    for (const name of ['renderDatabaseSummary', 'renderFirebirdSessions', 'firebirdMetricsPanel']) {
      assert.ok(html.includes(`data-existing-panel="${name}"`));
    }
  }
});

test('HA nodes without database readings keep the empty state and other panels', () => {
  const html = context().renderNodePanels({}, 'firebird');
  assert.match(html, /Nenhuma leitura transacional recebida ainda/);
  assert.match(html, /data-existing-panel="renderFirebirdSessions"/);
});

test('missing readings are shown as missing, not as a healthy zero', () => {
  const view = context();
  const info = database => view.transactionGapInfo(database);
  assert.deepEqual([info({}).gap, info({}).tone, view.transactionStatusLabel(info({}))], [null, 'unknown', 'Sem leitura']);
  assert.equal(info({ transactionGap: { gap: null }, transactionHealth: { oldestTransaction: 1, nextTransaction: 900_001 } }).tone, 'warning');
  vm.runInContext(source.slice(source.indexOf('function gaugeValue('), source.indexOf('function quotaGaugeValue(')), view);
  assert.deepEqual([view.gaugeValue(null), view.gaugeValue(undefined), view.gaugeValue(0), view.gaugeValue(140)], [null, null, 0, 100]);
});

test('every tab shows its own panels, on a single server and on each HA node', () => {
  const view = context();
  const expected = { summary: 'renderServiceInventory', performance: 'detailTemperaturePanel', network: 'metricHistoryPanel',
    firebird: 'renderDatabasesIndexAuditHistory', backups: 'renderBackupFiles' };
  for (const [tab, panel] of Object.entries(expected)) assert.match(view.renderNodePanels({}, tab), new RegExp(`data-existing-panel="${panel}"`), tab);
  assert.doesNotMatch(view.renderNodePanels({}, 'summary'), /renderFirebirdSessions|renderBackupFiles/);
  assert.match(source, /renderNodePanels\(primaryClient, clientDetailTab\)/);
  assert.match(source, /renderNodePanels\(standbyClient, clientDetailTab\)/);
});
