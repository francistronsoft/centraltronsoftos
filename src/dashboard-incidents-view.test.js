import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../prototype/app.js', import.meta.url), 'utf8');
const part = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
const context = vm.createContext({ isVisibleAlert: alert => !alert.hidden, alertContext: alert => ({ clientName: alert.clientId }) });
vm.runInContext(part('const incidentHours', 'function renderIncidentHistory(')
  + part('function recentAlertEvents(', 'function renderAuthEvents('), context);

const now = new Date(2026, 11, 30, 17, 20);
const at = hoursAgo => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();

test('incident chart covers 48 clock hours and separates severities', () => {
  const buckets = context.incidentBuckets([
    { clientId: 'A', severity: 'critical', openedAt: at(0) }, { clientId: 'B', severity: 'warning', openedAt: at(0) },
    { clientId: 'A', severity: 'info', openedAt: at(47) }, { clientId: 'A', severity: 'critical', openedAt: at(49) },
    { clientId: 'A', severity: 'critical', openedAt: at(1), hidden: true }, { clientId: 'A', severity: 'critical', openedAt: at(-2) },
    { clientId: 'A', severity: 'critical' }
  ], now);
  assert.equal(buckets.length, 48);
  assert.equal(buckets.reduce((sum, bucket) => sum + bucket.total, 0), 3);
  assert.deepEqual([buckets[47].critical, buckets[47].warning, buckets[0].info], [1, 1, 1]);
  assert.equal(context.incidentBucketLabel(buckets[47]), '30/12, 17h as 18h: 2 incidentes - A, B');
  assert.equal(context.incidentBucketLabel(buckets[46]), '30/12, 16h as 17h: nenhum incidente');
});

test('event log orders by time, shows recoveries and joins repetitions', () => {
  const events = context.recentAlertEvents([
    { installationId: 'i1', code: 'GAP', status: 'resolved', openedAt: at(5), resolvedAt: at(1) },
    { installationId: 'i1', code: 'GAP', status: 'resolved', openedAt: at(9), resolvedAt: at(8) },
    { installationId: 'i2', code: 'GAP', status: 'open', openedAt: at(3) },
    { installationId: 'i2', code: 'X', status: 'open', openedAt: at(0), hidden: true }
  ]);
  assert.deepEqual([...events].map(event => `${event.alert.installationId} ${event.kind} ${event.count}`),
    ['i1 resolved 2', 'i2 opened 1', 'i1 opened 2']);
});
