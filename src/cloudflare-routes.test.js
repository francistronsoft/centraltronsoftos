import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const server = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
const app = readFileSync(new URL('../prototype/app.js', import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function normalizer() {
  const context = vm.createContext({ nowIso: () => '2026-12-28T12:00:00.000Z' });
  vm.runInContext(server.slice(server.indexOf('function normalizeCloudflare('), server.indexOf('function normalizeQuota(')), context);
  return (...args) => plain(context.normalizeCloudflare(...args));
}

function view() {
  const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const context = vm.createContext({ escapeHtml, formatDateTime: String });
  vm.runInContext(app.slice(app.indexOf('function cloudflareTunnelState('), app.indexOf('function standbyClientView(')), context);
  return context.renderCloudflarePanel;
}

const online = {
  enabled: true, tokenConfigured: true, running: true, connections: 4, collectedAt: '2026-12-28T11:00:00.000Z',
  routes: [{ hostname: 'ssh-loja.example.com', path: '', service: 'ssh://192.168.1.252:22' }]
};

test('keeps only the known fields, so a token is never stored', () => {
  const result = normalizer()({ ...online, tunnelToken: 'segredo', routes: [{ ...online.routes[0], token: 'segredo' }, { hostname: '' }, null] });
  assert.deepEqual(result.routes, online.routes);
  assert.doesNotMatch(JSON.stringify(result), /segredo/);
});

test('keeps the last known list while the tunnel is down and clears it when it is really empty', () => {
  const normalize = normalizer();
  const previous = normalize(online);
  const down = normalize({ ...online, running: false, connections: 0, routes: null, collectedAt: '2026-12-28T11:30:00.000Z' }, previous);
  assert.deepEqual(down.routes, online.routes);
  assert.equal(down.connections, 0);
  assert.equal(down.routesUpdatedAt, online.collectedAt);
  assert.deepEqual(normalize({ ...online, routes: [] }, previous).routes, []);
});

test('older versions that do not send the data keep what is stored', () => {
  assert.equal(normalizer()(undefined), null);
  assert.deepEqual(normalizer()(undefined, online), online);
});

test('panel shows addresses, destination and tunnel state', () => {
  const render = view();
  const html = render({ ...online, routesUpdatedAt: online.collectedAt });
  assert.match(html, /ssh-loja\.example\.com/);
  assert.match(html, /ssh:\/\/192\.168\.1\.252:22/);
  assert.match(html, /ops-chip online">conectado/);
  assert.match(render({ ...online, connections: 0 }), /ops-chip offline">desconectado[\s\S]*podem estar fora do ar[\s\S]*ssh-loja/);
  assert.match(render(null), /Atualize o TronSystem para a 0\.1\.157/);
  assert.match(render({ ...online, enabled: false }), /desabilitado/);
  assert.match(render({ ...online, routes: [] }), /Nenhum endereco publico cadastrado/);
  assert.doesNotMatch(render({ ...online, routes: [{ hostname: '<img src=x>', service: '' }] }), /<img/);
});
