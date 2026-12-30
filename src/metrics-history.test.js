import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createMetricsHistory, historyView, networkValues, peerMetrics } from './metrics-history.js';

const minute = 60_000;
const start = Date.parse('2026-12-30T12:00:00-03:00');
const metrics = (time, temp, extra = {}) => ({
  systemMetrics: { latest: { collectedAt: new Date(time).toISOString(), cpuPercent: 10, memoryPercent: 40, diskUsedPercent: 30, temperatureCelsius: temp } },
  network: { latest: { collectedAt: new Date(time).toISOString(), rxBytesPerSecond: 1000, txBytesPerSecond: 500, latencyMs: 20, packetLossPercent: 0, sampleSeconds: 120, ...extra } }
});

async function withHistory(run) {
  const dataDir = mkdtempSync(join(tmpdir(), 'central-history-'));
  try { await run(createMetricsHistory({ dataDir, pool: null }), dataDir); } finally { rmSync(dataDir, { recursive: true, force: true }); }
}

test('keeps the average, the peak and when it happened in every range', async () => {
  await withHistory(async (history) => {
    for (let index = 0; index < 60; index += 1) await history.record('i1', metrics(start + index * 2 * minute, index === 20 ? 88 : 50), start + index * 2 * minute);
    const now = start + 120 * minute;
    for (const range of ['24h', '7d', '30d']) {
      const view = await history.view('i1', range, now);
      assert.deepEqual(view.summary.temp, [50.63, 88, start + 40 * minute]);
      assert.equal(view.totals.n, 60);
      assert.equal(view.totals.hot, 2);
      assert.equal(view.totals.cov, 120);
    }
    assert.equal((await history.view('i1', '24h', now)).points.length, 12);
    assert.equal((await history.view('i1', '7d', now)).points.length, 2);
  });
});

test('survives a restart, drops old data and starts from the readings already known', async () => {
  await withHistory(async (history, dataDir) => {
    const known = metrics(start, 60);
    known.systemMetrics.series = [1, 2, 3].map((index) => ({ collectedAt: new Date(start - index * 10 * minute).toISOString(), temperatureCelsius: 60 + index }));
    await history.record('i1', known, start);
    assert.equal((await history.view('i1', '24h', start)).summary.temp[1], 63);
    const restarted = createMetricsHistory({ dataDir, pool: null });
    await restarted.record('i1', known, start + 2 * minute);
    assert.equal((await restarted.view('i1', '24h', start + 2 * minute)).totals.n, 5);
    await restarted.record('i1', metrics(start + 40 * 1440 * minute, 50), start + 40 * 1440 * minute);
    assert.equal((await restarted.view('i1', '30d', start + 40 * 1440 * minute)).totals.n, 1);
  });
});

test('ignores network readings that do not mean what they say', () => {
  const silent = networkValues({ gatewayReachable: false, internetReachable: true, gatewayPacketLossPercent: 100, latencyMs: 20, packetLossPercent: 0 });
  assert.equal(silent.values.gwLoss, undefined);
  assert.equal(silent.flags.gwSilent, 1);
  const dns = networkValues({ dnsLatencyMs: 5001 });
  assert.equal(dns.values.dns, undefined);
  assert.equal(dns.flags.dnsFail, 1);
  const outage = networkValues({ internetReachable: false, latencyMs: 9, centralLatencyMs: 9, packetLossPercent: 100 });
  assert.equal(outage.values.lat, undefined);
  assert.equal(outage.values.loss, 100);
  const link = networkValues({ rxBytesPerSecond: 6_250_000, txBytesPerSecond: 6_250_000, linkSpeedMbps: 100 });
  assert.equal(link.values.link, 50);
  assert.equal(link.flags.instant, 1);
  assert.equal(networkValues({ latencyMs: null }).values.lat, undefined);
});

test('does not repeat a frozen reading and finds the other HA server', async () => {
  await withHistory(async (history) => {
    const frozen = metrics(start + 60 * minute, 50);
    frozen.systemMetrics.latest.collectedAt = new Date(start).toISOString();
    await history.record('i1', frozen, start + 60 * minute);
    const { summary } = await history.view('i1', '24h', start + 60 * minute);
    assert.equal(summary.temp, undefined);
    assert.equal(summary.lat[0], 20);
  });
  assert.equal(peerMetrics({ peerDashboard: { metrics: { a: 1 } } }).a, 1);
  assert.equal(peerMetrics(undefined), null);
});

const source = readFileSync(new URL('../prototype/app.js', import.meta.url), 'utf8');
function render(kind, data, network = {}) {
  const context = vm.createContext({ escapeHtml: String, Date: class extends Date { static now() { return data.now; } } });
  vm.runInContext(source.slice(source.indexOf('const metricHistoryRanges'), source.indexOf('function metricHistoryPanel(')), context);
  context.data = data; context.network = network;
  return vm.runInContext(`metricHistoryContent(${JSON.stringify(kind)}, data, network)`, context);
}
const row = (time, v, extra = {}) => ({ time, data: { n: 30, cov: 60, hot: 0, dnsFail: 0, gwSilent: 0, instant: 0, ...extra, v } });

test('the chart names the peak time, breaks on missing data and explains the network card', () => {
  const now = start + 6 * 60 * minute;
  const view = { ...historyView([
    row(start, { temp: [1500, 30, 55, start], rx: [30, 30, 9, start], loss: [0, 30, 0, start] }, { instant: 30 }),
    row(start + 60 * minute, { temp: [1500, 30, 69, start + 97 * minute] }, { hot: 0 }),
    row(start + 5 * 60 * minute, { temp: [1500, 30, 52, start + 5 * 60 * minute] })
  ], '7d', now), now };
  const temperature = render('temperature', view);
  assert.match(temperature, /Pico 69\.0 C em 30\/12, 13:37/);
  assert.equal(temperature.match(/class="history-line/g).length, 2);
  assert.match(temperature, /atencao 70\.0 C/);
  const internet = render('internet', view);
  assert.match(internet, /Sem contato com a Central por cerca de 3 h/);
  assert.match(internet, /estimativa/);
  assert.match(render('firebird', view), /sem leituras neste periodo/);
});
