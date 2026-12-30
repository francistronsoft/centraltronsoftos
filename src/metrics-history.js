// Historico resumido das metricas: blocos de 10 minutos (48 h) e de 1 hora (31 dias).
// Fica fora do estado principal, que e regravado inteiro a cada envio dos servidores.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const minute = 60_000;
export const hotCelsius = 70;
export const metricKeys = ["cpu", "mem", "disk", "temp", "rx", "tx", "lat", "loss", "gw", "gwLoss", "dns", "link", "errs", "fbCpu", "fbMem"];
const counters = ["n", "cov", "hot", "dnsFail", "gwSilent", "instant"];
const steps = { 10: 48 * 60 * minute, 60: 31 * 24 * 60 * minute };
export const historyRanges = {
  "24h": { span: 24 * 60 * minute, stored: 10, step: 10 },
  "7d": { span: 7 * 24 * 60 * minute, stored: 60, step: 60 },
  "30d": { span: 30 * 24 * 60 * minute, stored: 60, step: 180 }
};

const number = (value) => value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
const timeOf = (value) => { const time = value ? new Date(value).getTime() : NaN; return Number.isFinite(time) ? time : null; };

function putPositive(target, key, value) {
  const parsed = number(value);
  if (parsed !== null && parsed >= 0) target[key] = parsed;
}

function systemValues(row = {}) {
  const values = {};
  putPositive(values, "cpu", row.cpuPercent);
  putPositive(values, "mem", row.memoryPercent);
  putPositive(values, "disk", row.diskUsedPercent);
  const temp = number(row.temperatureCelsius);
  if (temp !== null && temp > 0 && temp < 130) values.temp = temp;
  return values;
}

function firebirdValues(row = {}) {
  const values = {};
  putPositive(values, "fbCpu", row.cpuPercent);
  putPositive(values, "fbMem", row.memoryPercent);
  return values;
}

export function networkValues(row = {}) {
  const values = {};
  const flags = {};
  putPositive(values, "rx", row.rxBytesPerSecond);
  putPositive(values, "tx", row.txBytesPerSecond);
  const seconds = number(row.sampleSeconds);
  if (values.rx !== undefined && (seconds === null || seconds < 10)) flags.instant = 1;

  // Agentes antigos usam a latencia da Central quando o teste de internet falha.
  const borrowed = row.internetReachable === false && number(row.latencyMs) !== null && row.latencyMs === row.centralLatencyMs;
  if (!borrowed) putPositive(values, "lat", row.latencyMs);
  putPositive(values, "loss", borrowed ? 100 : row.packetLossPercent);

  // Muitos roteadores ignoram ping: com internet funcionando, isso nao e perda.
  if (row.gatewayReachable === false && row.internetReachable === true) flags.gwSilent = 1;
  else {
    putPositive(values, "gw", row.gatewayLatencyMs);
    putPositive(values, "gwLoss", row.gatewayPacketLossPercent);
  }

  // Falha de DNS chega como tempo esgotado; nao pode entrar na media de latencia.
  const dns = number(row.dnsLatencyMs);
  if (row.dnsOk === false || (dns !== null && dns >= 5000)) flags.dnsFail = 1;
  else putPositive(values, "dns", dns);

  // Enlace full-duplex: o uso e o do sentido mais carregado, nao a soma.
  const speed = number(row.linkSpeedMbps);
  if (speed > 0 && values.rx !== undefined && values.tx !== undefined) {
    values.link = Math.min(100, Math.max(values.rx, values.tx) * 8 / (speed * 1e6) * 100);
  }
  const errors = [row.rxErrorsPerSecond, row.txErrorsPerSecond, row.rxDroppedPerSecond, row.txDroppedPerSecond].map(number).filter((value) => value !== null);
  if (errors.length) values.errs = errors.reduce((sum, value) => sum + value, 0);
  return { values, flags };
}

const latestRow = (section) => (Array.isArray(section?.latest) ? section.latest[0] : section?.latest) || null;

export function metricSample(metrics = {}) {
  const system = latestRow(metrics.systemMetrics);
  const firebird = latestRow(metrics.firebird);
  const net = latestRow(metrics.network);
  const network = net ? networkValues(net) : { values: {}, flags: {} };
  // Mesma maquina, mesmo relogio: descarta leitura parada (servico de coleta caido).
  const reference = timeOf(net?.collectedAt);
  const fresh = (row) => !row || reference === null || timeOf(row.collectedAt) === null || reference - timeOf(row.collectedAt) <= 15 * minute;
  const values = {
    ...(system && fresh(system) ? systemValues(system) : {}),
    ...(firebird && fresh(firebird) ? firebirdValues(firebird) : {}),
    ...network.values
  };
  return Object.keys(values).length ? { values, flags: network.flags } : null;
}

// Metricas do outro servidor do HA, enviadas junto com as deste.
export function peerMetrics(cluster = {}) {
  const dashboards = [cluster?.standbyDashboard, cluster?.standby?.dashboard, cluster?.sync?.standbyDashboard, cluster?.peerDashboard, cluster?.primaryDashboard, cluster?.activeDashboard];
  return dashboards.find((item) => item?.metrics && typeof item.metrics === "object")?.metrics || null;
}

export function mergeBucket(target, source) {
  const next = { v: { ...(target?.v || {}) } };
  for (const key of counters) next[key] = (target?.[key] || 0) + (source?.[key] || 0);
  for (const [key, [sum, count, max, at]] of Object.entries(source?.v || {})) {
    const previous = next.v[key];
    next.v[key] = previous
      ? [previous[0] + sum, previous[1] + count, ...(max > previous[2] ? [max, at] : [previous[2], previous[3]])]
      : [sum, count, max, at];
  }
  return next;
}

export function sampleBucket(sample, time, minutes) {
  const v = {};
  for (const [key, value] of Object.entries(sample.values)) v[key] = [value, 1, value, time];
  return { n: 1, cov: minutes, hot: sample.values.temp >= hotCelsius ? minutes : 0, ...sample.flags, v };
}

// Aproveita as leituras que a Central ja tinha, para o grafico nao comecar vazio.
export function seriesBuckets(metrics = {}, now = Date.now()) {
  const merged = new Map();
  const add = (section, convert) => (Array.isArray(section?.series) ? section.series : []).forEach((row) => {
    const time = timeOf(row?.collectedAt || row?.createdAt);
    if (time === null || time > now || now - time > 24 * 60 * minute) return;
    const slot = Math.floor(time / (2 * minute));
    const current = merged.get(slot) || { time, values: {}, flags: {} };
    const { values, flags = {} } = convert(row);
    Object.assign(current.values, values);
    Object.assign(current.flags, flags);
    merged.set(slot, current);
  });
  add(metrics.systemMetrics, (row) => ({ values: systemValues(row) }));
  add(metrics.firebird, (row) => ({ values: firebirdValues(row) }));
  add(metrics.network, networkValues);
  return [...merged.values()].filter((item) => Object.keys(item.values).length).sort((a, b) => a.time - b.time);
}

export function historyView(rows, range, now = Date.now()) {
  const config = historyRanges[range];
  const step = config.step * minute;
  const buckets = new Map();
  rows.filter((row) => row.time >= now - config.span && row.time <= now).sort((a, b) => a.time - b.time).forEach((row) => {
    const slot = Math.floor(row.time / step) * step;
    buckets.set(slot, mergeBucket(buckets.get(slot), row.data));
  });
  const total = [...buckets.values()].reduce((sum, item) => mergeBucket(sum, item), null);
  const round = (value) => Number(value.toFixed(2));
  const compact = (item) => Object.fromEntries(Object.entries(item?.v || {}).map(([key, [sum, count, max, at]]) => [key, [round(sum / count), round(max), at]]));
  return {
    range,
    stepMinutes: config.step,
    points: [...buckets].map(([t, item]) => ({ t, v: compact(item) })),
    summary: compact(total),
    totals: Object.fromEntries(counters.map((key) => [key, Math.round(total?.[key] || 0)]))
  };
}

export function createMetricsHistory({ dataDir, pool }) {
  const lastSample = new Map();
  let ready = null;

  const fileFor = (id) => join(dataDir, "metrics-history", `${createHash("sha256").update(id).digest("hex")}.json`);
  const readFileRows = async (id) => {
    try { return JSON.parse(await readFile(fileFor(id), "utf8")); } catch (error) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
  };
  const ensureTable = () => ready ||= (async () => {
    const db = await pool();
    await db.query(`create table if not exists central_metric_history (
      installation_id text not null,
      step smallint not null,
      bucket timestamptz not null,
      data jsonb not null,
      primary key (installation_id, step, bucket)
    )`);
    return db;
  })().catch((error) => { ready = null; throw error; });

  async function read(id, step, since) {
    if (!pool) {
      const rows = (await readFileRows(id))[step] || {};
      return Object.entries(rows).map(([time, data]) => ({ time: Number(time), data })).filter((row) => row.time >= since);
    }
    const db = await ensureTable();
    const result = await db.query("select bucket, data from central_metric_history where installation_id = $1 and step = $2 and bucket >= $3 order by bucket", [id, step, new Date(since)]);
    return result.rows.map((row) => ({ time: new Date(row.bucket).getTime(), data: row.data }));
  }

  async function add(id, entries, now) {
    const additions = { 10: new Map(), 60: new Map() };
    for (const { time, data } of entries) {
      for (const step of [10, 60]) {
        const slot = Math.floor(time / (step * minute)) * step * minute;
        additions[step].set(slot, mergeBucket(additions[step].get(slot), data));
      }
    }
    if (!pool) {
      const rows = await readFileRows(id);
      for (const step of [10, 60]) {
        rows[step] ||= {};
        for (const [slot, data] of additions[step]) rows[step][slot] = mergeBucket(rows[step][slot], data);
        for (const slot of Object.keys(rows[step])) if (now - Number(slot) > steps[step]) delete rows[step][slot];
      }
      await mkdir(join(dataDir, "metrics-history"), { recursive: true });
      await writeFile(`${fileFor(id)}.tmp`, JSON.stringify(rows), "utf8");
      await rename(`${fileFor(id)}.tmp`, fileFor(id));
      return;
    }
    const db = await ensureTable();
    for (const step of [10, 60]) {
      for (const [slot, data] of additions[step]) {
        const found = await db.query("select data from central_metric_history where installation_id = $1 and step = $2 and bucket = $3", [id, step, new Date(slot)]);
        await db.query(`insert into central_metric_history (installation_id, step, bucket, data) values ($1, $2, $3, $4::jsonb)
          on conflict (installation_id, step, bucket) do update set data = excluded.data`, [id, step, new Date(slot), JSON.stringify(mergeBucket(found.rows[0]?.data, data))]);
        if (!found.rows.length) {
          await db.query("delete from central_metric_history where step = $1 and bucket < $2", [step, new Date(now - steps[step])]);
        }
      }
    }
  }

  return {
    async record(id, metrics, now = Date.now()) {
      const sample = metricSample(metrics);
      const entries = [];
      if (!lastSample.has(id)) {
        const previous = await read(id, 60, now - steps[60]);
        if (!previous.length) {
          seriesBuckets(metrics, now - minute).forEach((item) => entries.push({ time: item.time, data: sampleBucket(item, item.time, 2) }));
        }
      }
      const elapsed = (now - (lastSample.get(id) ?? now - 2 * minute)) / minute;
      if (sample) entries.push({ time: now, data: sampleBucket(sample, now, elapsed <= 6 ? elapsed : 2) });
      lastSample.set(id, now);
      if (entries.length) await add(id, entries, now);
    },
    async view(id, range, now = Date.now()) {
      const config = historyRanges[range];
      return historyView(await read(id, config.stored, now - config.span), range, now);
    }
  };
}
