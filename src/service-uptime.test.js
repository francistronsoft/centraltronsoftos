import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dockerUptime, trackServices } from './service-uptime.js';

const T = Date.parse('2026-12-31T12:00:00Z');
const min = n => T + n * 60_000;
const services = (detail, extra = {}) => ({ apps: [{ name: 'troncomanda', containers: [{ name: 'api', status: 'running', detail, imageId: 'a', ...extra }] }], containers: [] });
const run = steps => steps.reduce((previous, [now, value, options]) => trackServices(value, previous, { now, ...options }), {});

test('reads the Docker text', () => {
  assert.deepEqual(['Up 3 days (healthy)', 'Up About an hour', 'Up Less than a second', 'Up About a minute', 'Up 2 weeks'].map(text => dockerUptime(text).seconds), [259200, 3600, 0, 60, 1209600]);
  assert.equal(dockerUptime('Exited (1) 2 hours ago'), null);
  assert.equal(dockerUptime(''), null);
});

test('records a restart when the uptime shrinks, never while it only grows', () => {
  const growing = run([[min(0), services('Up 47 hours')], [min(60), services('Up 2 days')], [min(120), services('Up 13 days')], [min(180), services('Up 2 weeks')]]);
  assert.equal(growing.restarts.length, 0);
  const restarted = run([[min(0), services('Up 3 days')], [min(10), services('Up 2 minutes')], [min(11), services('Up 3 minutes')], [min(200), services('Up 3 hours')]]);
  assert.deepEqual(restarted.restarts, [{ name: 'api', kind: 'restarted', at: new Date(min(8)).toISOString() }]);
  // a leitura fina do reinicio continua valendo quando o texto passa a mostrar so horas
  assert.equal(restarted.seen.api.startedAt, new Date(min(8)).toISOString());
});

test('failed readings hide nothing and invent nothing', () => {
  const broken = { apps: [{ name: 'troncomanda', containers: [{ name: 'api', status: 'error', detail: 'timeout' }] }], containers: [] };
  assert.equal(run([[min(0), services('Up 3 days')], [min(1), broken], [min(2), services('Up 3 days')]]).restarts.length, 0);
  assert.equal(run([[min(0), services('Up 3 days')], [min(1), broken], [min(5), services('Up 2 minutes')]]).restarts.length, 1);
});

test('stop, start, image change and exact time from newer servers', () => {
  const stopped = services('Exited (0) 1 minute ago', { status: 'exited' });
  assert.deepEqual(run([[min(0), services('Up 3 days')], [min(5), stopped], [min(6), stopped], [min(9), services('Up 1 minutes')]]).restarts.map(event => event.kind), ['started', 'stopped']);
  assert.equal(run([[min(0), services('Up 3 days')], [min(5), services('Up 1 minutes', { imageId: 'b' })]]).restarts[0].kind, 'updated');
  const exact = at => services('Up 3 days', { startedAt: new Date(at).toISOString() });
  assert.equal(run([[min(0), services('Up 3 days')], [min(1), exact(min(-4000))], [min(2), exact(min(-4000))]]).restarts.length, 0);
  assert.equal(run([[min(0), exact(min(-4000))], [min(2), exact(min(1))]]).restarts[0].at, new Date(min(1)).toISOString());
});

test('Firebird restart is recorded and a missing uptime is not', () => {
  const none = { apps: [], containers: [] };
  assert.equal(run([[min(0), none, { firebirdUptimeSeconds: 90000 }], [min(1), none, { firebirdUptimeSeconds: null }], [min(5), none, { firebirdUptimeSeconds: '60' }]]).restarts[0].name, 'Firebird');
});

test('screen shows how long the service is running and when it restarted', () => {
  const app = readFileSync(new URL('../prototype/app.js', import.meta.url), 'utf8');
  const context = vm.createContext({ escapeHtml: String, formatDateTime: String });
  vm.runInContext(app.slice(app.indexOf('function serviceStatusTone('), app.indexOf('function cloudflareTunnelState(')), context);
  const up = (precision, minutes) => context.serviceUptime({ name: 'api', status: 'running' }, { api: { running: true, startedAt: new Date(T).toISOString(), precision } }, min(minutes));
  assert.equal(up(1, 1565).label, 'ha 1 dia 2 h');
  assert.equal(up(86400, 4320).label, 'ha cerca de 3 dias');
  assert.equal(up(86400, 4320).since, '');
  assert.deepEqual([up(60, 40).label, up(60, 40).recent], ['ha 40 min', true]);
  assert.equal(context.serviceUptime({ name: 'x', status: 'running', detail: 'Up 2 months' }).label, 'ha cerca de 2 meses');
  assert.equal(context.serviceUptime({ name: 'x', status: 'exited', detail: 'Exited (0)' }), null);
  assert.match(context.renderServiceInventory(run([[min(0), services('Up 3 days')], [min(10), services('Up 2 minutes')]])), /reiniciado/);
});
