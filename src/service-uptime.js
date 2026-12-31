// Desde quando cada servico roda e quais reinicios a Central viu. Servidores antigos so enviam
// o texto do Docker ("Up 3 days"), que perde precisao com o tempo; por isso guarda a melhor leitura.
const units = { second: 1, minute: 60, hour: 3600, day: 86_400, week: 604_800, month: 2_592_000, year: 31_536_000 };
const keepMs = 30 * 86_400_000;

export function dockerUptime(detail) {
  const match = /^up (?:about )?(less than a|an?|\d+) (second|minute|hour|day|week|month|year)s?\b/i.exec(String(detail || "").trim());
  if (!match) return null;
  const precision = units[match[2].toLowerCase()];
  const amount = /^\d+$/.test(match[1]) ? Number(match[1]) : /^less/i.test(match[1]) ? 0 : 1;
  return { seconds: amount * precision, precision };
}

function reading(item, now) {
  const exact = Date.parse(item.startedAt || "");
  if (Number.isFinite(exact) && exact > 0 && exact <= now + 300_000) return { startedMs: exact, precision: 1, exact: true };
  const uptime = Number.isFinite(item.uptimeSeconds) ? { seconds: item.uptimeSeconds, precision: 60 } : dockerUptime(item.detail);
  return uptime && { ...uptime, startedMs: now - uptime.seconds * 1000 };
}

export function trackServices(services, previous = {}, { firebirdUptimeSeconds = null, now = Date.now() } = {}) {
  const seen = { ...(previous?.seen || {}) };
  const events = (Array.isArray(previous?.restarts) ? previous.restarts : []).filter((event) => now - Date.parse(event.at) < keepMs);
  const observed = [...(services.apps || []).flatMap((app) => app.containers || []), ...(services.containers || [])];
  const uptime = firebirdUptimeSeconds === null || firebirdUptimeSeconds === "" ? NaN : Number(firebirdUptimeSeconds);
  if (Number.isFinite(uptime)) observed.push({ name: "Firebird", status: "running", uptimeSeconds: uptime });
  const done = new Set();

  for (const item of observed) {
    if (!item.name || done.has(item.name)) continue;
    done.add(item.name);
    const last = seen[item.name];
    const add = (kind, ms) => events.push({ name: item.name, kind, at: new Date(ms).toISOString() });
    if (["running", "up", "healthy"].includes(item.status)) {
      const current = reading(item, now);
      if (!current) continue;
      const comparable = last?.running && (current.exact && last.exact
        ? Math.abs(current.startedMs - Date.parse(last.startedAt)) > 2000
        // O texto so encurta quando o servico comecou de novo.
        : !current.exact && Number.isFinite(last.seconds) && current.seconds < last.seconds);
      const newer = comparable || (last && !last.running);
      if (newer) add(last.running ? (item.imageId && last.imageId && item.imageId !== last.imageId ? "updated" : "restarted") : "started", current.startedMs);
      const keep = last?.running && !newer && last.precision <= current.precision;
      seen[item.name] = {
        running: true,
        startedAt: keep ? last.startedAt : new Date(current.startedMs).toISOString(),
        precision: keep ? last.precision : current.precision,
        exact: Boolean(current.exact),
        seconds: current.exact ? null : current.seconds,
        imageId: item.imageId || ""
      };
    } else if (["exited", "stopped", "dead"].includes(item.status)) {
      if (last?.running) add("stopped", now);
      seen[item.name] = { running: false };
    }
    // "unknown", "error" e "missing" podem ser so falha de leitura: nao viram evento.
  }
  return {
    ...services,
    seen: Object.fromEntries(Object.entries(seen).slice(-120)),
    restarts: events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 60),
    trackedSince: previous?.trackedSince || new Date(now).toISOString()
  };
}
