import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../prototype/app.js', import.meta.url), 'utf8');
const view = source.slice(source.indexOf('function weekKey('), source.indexOf('function metricSeriesValues('));

function chart(history) {
  const context = vm.createContext({ escapeHtml: String, databaseSizeLabel: () => '200 MB' });
  const html = vm.runInContext(`${view}; databaseGrowthChart(${JSON.stringify({ history })});`, context);
  return {
    html,
    labels: [...html.matchAll(/<small>(.*?)<\/small>/g)].map(match => match[1]),
    titles: [...html.matchAll(/title="(.*?)"/g)].map(match => match[1])
  };
}

test('weekly growth shows the date of the last sample of each week', () => {
  const { html, labels, titles } = chart([
    { date: '2026-12-14', sizeMb: 190 }, { date: '2026-12-18', sizeMb: 195 }, { date: '2026-12-28', sizeMb: 201.6 }
  ]);
  assert.match(html, /progressao semanal/);
  assert.deepEqual(labels, ['18/12', '28/12']);
  assert.deepEqual(titles, ['18/12/2026 - 195.0 MB', '28/12/2026 - 201.6 MB']);
});

test('monthly growth shows the date of the last sample of each month', () => {
  const { html, labels } = chart([
    { date: '2026-07-10', sizeMb: 160 }, { date: '2026-07-31', sizeMb: 164.7 }, { date: '2026-12-28', sizeMb: 201.6 }
  ]);
  assert.match(html, /progressao mensal/);
  assert.deepEqual(labels, ['31/07', '28/12']);
});
