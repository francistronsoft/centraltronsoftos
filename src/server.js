import { createServer } from "node:http";
import { readdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { spawn } from "node:child_process";
import { basename, extname, join, normalize, resolve } from "node:path";
import { pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dbMutationActive, metricsHistory, readDb, runDbMutation, storageInfo, writeDb } from "./storage.js";
import { historyRanges, metricSample, peerMetrics } from "./metrics-history.js";
import { assertClientCanBeDeleted, rebindInstallation, resetTarget } from "./installation-policy.js";
import { downloadStore } from "./downloads.js";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const prototypeDir = join(rootDir, "prototype");
const downloads = downloadStore(join(resolve(process.env.CENTRAL_DATA_DIR || join(rootDir, "data")), "downloads"));
const port = Number(process.env.PORT || 3080);
const sessionCookie = "central_session";
const sessionMaxAgeSeconds = 12 * 60 * 60;
const tronsoftRole = "tronsoft_admin";
const tronsoftUserRole = "tronsoft_user";
const resellerRole = "reseller_user";
const permissions = {
  viewMonitor: "view_monitor",
  viewAllClients: "view_all_clients",
  manageClients: "manage_clients",
  generateTokens: "generate_tokens",
  manageResellers: "manage_resellers",
  manageUsers: "manage_users",
  manageOAuth: "manage_oauth",
  maintenance: "maintenance"
};
const allPermissions = Object.values(permissions);
const tronsoftDefaultPermissions = [permissions.viewMonitor, permissions.viewAllClients];
const resellerDefaultPermissions = [permissions.viewMonitor, permissions.manageClients, permissions.generateTokens];
const googleDriveScope = "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email";
const updateCommand = process.env.CENTRAL_UPDATE_COMMAND || "/usr/local/sbin/central-tronsoftos-update";
const updateTimeoutMs = Number(process.env.CENTRAL_UPDATE_TIMEOUT_MS || 15 * 60 * 1000);
const backupCommand = process.env.CENTRAL_BACKUP_COMMAND || "/usr/local/sbin/central-tronsoftos-backup";
const backupDir = process.env.CENTRAL_TRONSOFTOS_BACKUP_DIR || "/var/backups/central-tronsoftos";
const backupTimeoutMs = Number(process.env.CENTRAL_BACKUP_TIMEOUT_MS || 20 * 60 * 1000);
const maxJobLogLength = 80_000;
const maxMetricSeries = 288;
const offlineAfterMinutes = Number(process.env.CENTRAL_OFFLINE_AFTER_MINUTES || 15);
const loginAttemptWindowMs = Number(process.env.CENTRAL_LOGIN_ATTEMPT_WINDOW_MS || 15 * 60 * 1000);
const loginLockMs = Number(process.env.CENTRAL_LOGIN_LOCK_MS || 15 * 60 * 1000);
const maxLoginFailures = Number(process.env.CENTRAL_LOGIN_MAX_FAILURES || 5);
const maintenanceJobs = new Map();

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8"
};

function nowIso() {
  return new Date().toISOString();
}

function requestIp(request) {
  const forwarded = String(request.headers["cf-connecting-ip"] || request.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || request.socket?.remoteAddress || "unknown";
}

function hashIdentifier(value) {
  return pbkdf2Sync(String(value || ""), "central-audit", 1, 12, "sha256").toString("hex");
}

function maskSecretValue(value) {
  const text = String(value ?? "");
  if (!text) return "";
  if (text.length <= 8) return "***";
  return `${text.slice(0, 4)}...${text.slice(-4)}`;
}

function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== "object") {
    if (typeof value === "string") {
      return value
        .replace(/(password|passwd|senha|token|secret|client_secret|refresh_token|access_token)(["'=:\s]+)([^"'\s,}]+)/gi, "$1$2***")
        .replace(/(cts_)[a-z0-9]+/gi, "$1***");
    }
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const sensitive = /password|passwd|senha|token|secret|client_secret|refresh_token|access_token|authorization/i.test(key);
    return [key, sensitive ? maskSecretValue(item) : redactSecrets(item)];
  }));
}

function addAuditLog(db, request, action, details = {}, user = null) {
  db.auditLogs = Array.isArray(db.auditLogs) ? db.auditLogs : [];
  db.auditLogs.push({
    id: randomUUID(),
    action,
    userId: user?.id || null,
    userEmail: user?.email || null,
    ip: request ? requestIp(request) : "system",
    userAgent: request ? String(request.headers["user-agent"] || "").slice(0, 240) : "",
    details: redactSecrets(details),
    createdAt: nowIso()
  });
  db.auditLogs = db.auditLogs.slice(-Number(process.env.CENTRAL_MAX_AUDIT_LOGS || 1000));
}

function loginAttemptKey(email, ip) {
  return `${String(email || "").toLowerCase()}|${hashIdentifier(ip)}`;
}

function cleanLoginAttempts(db) {
  const cutoff = Date.now() - Math.max(loginAttemptWindowMs, loginLockMs) * 2;
  db.loginAttempts = (db.loginAttempts || []).filter((item) => new Date(item.updatedAt || item.createdAt || 0).getTime() > cutoff);
}

function currentLoginAttempt(db, email, ip) {
  cleanLoginAttempts(db);
  const key = loginAttemptKey(email, ip);
  let attempt = db.loginAttempts.find((item) => item.key === key);
  if (!attempt) {
    attempt = { key, email: String(email || "").toLowerCase(), ipHash: hashIdentifier(ip), failures: 0, lockedUntil: null, createdAt: nowIso(), updatedAt: nowIso() };
    db.loginAttempts.push(attempt);
  }
  return attempt;
}

function assertLoginNotLocked(attempt) {
  if (attempt.lockedUntil && new Date(attempt.lockedUntil).getTime() > Date.now()) {
    throw httpError(429, "Muitas tentativas de login. Aguarde alguns minutos e tente novamente.");
  }
}

function recordLoginFailure(attempt) {
  const last = new Date(attempt.updatedAt || 0).getTime();
  if (!Number.isFinite(last) || Date.now() - last > loginAttemptWindowMs) {
    attempt.failures = 0;
    attempt.lockedUntil = null;
  }
  attempt.failures = Number(attempt.failures || 0) + 1;
  attempt.updatedAt = nowIso();
  if (attempt.failures >= maxLoginFailures) {
    attempt.lockedUntil = new Date(Date.now() + loginLockMs).toISOString();
  }
}

function clearLoginAttempt(db, attempt) {
  db.loginAttempts = (db.loginAttempts || []).filter((item) => item.key !== attempt.key);
}

function appendJobLog(job, stream, chunk) {
  job[stream] += redactSecrets(chunk.toString());
  if (job[stream].length > maxJobLogLength) {
    job[stream] = job[stream].slice(job[stream].length - maxJobLogLength);
  }
}

function publicMaintenanceJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    error: job.error,
    stdout: job.stdout,
    stderr: job.stderr
  };
}

function commandWithSudo(command, args = []) {
  const useSudo = typeof process.getuid === "function" && process.getuid() !== 0;
  return useSudo
    ? { command: "sudo", args: [command, ...args] }
    : { command, args };
}

function startMaintenanceCommandJob(kind, baseCommand, baseArgs = [], timeoutMs = updateTimeoutMs) {
  const runningJob = [...maintenanceJobs.values()].reverse().find((job) => job.kind === kind && job.status === "running");
  if (runningJob) return publicMaintenanceJob(runningJob);

  const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const { command, args } = commandWithSudo(baseCommand, baseArgs);
  const job = {
    id,
    kind,
    status: "running",
    startedAt: nowIso(),
    finishedAt: null,
    exitCode: null,
    error: null,
    stdout: "",
    stderr: ""
  };
  maintenanceJobs.set(id, job);
  appendJobLog(job, "stdout", `$ ${command} ${args.join(" ")}\n`);

  const child = spawn(command, args, {
    cwd: rootDir,
    env: process.env,
    windowsHide: true
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    job.status = "failed";
    job.error = `tempo limite excedido apos ${Math.round(updateTimeoutMs / 60000)} minuto(s)`;
    job.finishedAt = nowIso();
    appendJobLog(job, "stderr", `\n[central] ${job.error}; encerrando atualizacao.\n`);
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 5000).unref?.();
  }, Math.max(updateTimeoutMs, 60_000));
  timer.unref?.();

  child.stdout.on("data", (chunk) => appendJobLog(job, "stdout", chunk));
  child.stderr.on("data", (chunk) => appendJobLog(job, "stderr", chunk));
  child.on("error", (error) => {
    clearTimeout(timer);
    job.status = "failed";
    job.error = error.message;
    job.finishedAt = nowIso();
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    job.exitCode = code;
    if (!timedOut) {
      job.status = code === 0 ? "success" : "failed";
      job.finishedAt = nowIso();
    }
  });

  return publicMaintenanceJob(job);
}

function startMaintenanceUpdateJob() {
  return startMaintenanceCommandJob("update", updateCommand, [], updateTimeoutMs);
}

function startMaintenanceBackupJob() {
  return startMaintenanceCommandJob("backup", backupCommand, ["run"], backupTimeoutMs);
}

function runMaintenanceCommand(commandPath, args = [], timeoutMs = 15_000) {
  return new Promise((resolvePromise, reject) => {
    const commandSpec = commandWithSudo(commandPath, args);
    const child = spawn(commandSpec.command, commandSpec.args, {
      cwd: rootDir,
      env: process.env,
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("tempo limite excedido"));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || `comando saiu com codigo ${code}`));
      }
    });
  });
}

async function backupStatus() {
  const result = await runMaintenanceCommand(backupCommand, ["status-json"], 15_000);
  try {
    return enrichBackupStatus(JSON.parse(result.stdout));
  } catch {
    throw httpError(502, "Status de backup retornou JSON invalido.");
  }
}

function isCentralBackupFile(filePath) {
  return /^central-\d{8}-\d{6}\.tar\.gz$/.test(basename(String(filePath || "")));
}

function isInsideDirectory(filePath, directory) {
  const basePath = resolve(directory || backupDir);
  const targetPath = resolve(filePath);
  return targetPath === basePath || targetPath.startsWith(`${basePath}\\`) || targetPath.startsWith(`${basePath}/`);
}

async function findLatestBackupFile(directory) {
  const safeDir = normalize(String(directory || backupDir));
  const entries = await readdir(safeDir, { withFileTypes: true }).catch(() => []);
  const candidates = await Promise.all(entries
    .filter((entry) => entry.isFile() && isCentralBackupFile(entry.name))
    .map(async (entry) => {
      const filePath = normalize(join(safeDir, entry.name));
      const fileInfo = await stat(filePath).catch(() => null);
      return fileInfo?.isFile() ? { filePath, fileInfo } : null;
    }));

  return candidates
    .filter(Boolean)
    .sort((a, b) => b.fileInfo.mtimeMs - a.fileInfo.mtimeMs)[0] || null;
}

async function enrichBackupStatus(status = {}) {
  const directory = status.backupDir || backupDir;
  const statusFile = status.file ? normalize(String(status.file)) : "";
  const statusFileInfo = statusFile && isCentralBackupFile(statusFile) && isInsideDirectory(statusFile, directory)
    ? await stat(statusFile).catch(() => null)
    : null;

  if (status.ok && status.file && statusFileInfo?.isFile()) {
    return {
      ...status,
      file: statusFile,
      fileName: status.fileName || basename(statusFile),
      sizeBytes: Number(status.sizeBytes || statusFileInfo.size),
      backupDir: directory,
      downloadable: true
    };
  }

  if (status.ok && status.file && isCentralBackupFile(statusFile) && isInsideDirectory(statusFile, directory) && Number(status.sizeBytes) > 0) {
    return {
      ...status,
      file: statusFile,
      fileName: status.fileName || basename(statusFile),
      sizeBytes: Number(status.sizeBytes),
      backupDir: directory,
      downloadable: true
    };
  }

  const latest = await findLatestBackupFile(directory);
  if (!latest) {
    return {
      ...status,
      ok: false,
      backupDir: directory,
      downloadable: false,
      message: status.message || "Nenhum backup encontrado no servidor."
    };
  }

  return {
    ...status,
    ok: true,
    file: latest.filePath,
    fileName: basename(latest.filePath),
    sizeBytes: latest.fileInfo.size,
    createdAt: status.createdAt || latest.fileInfo.mtime.toISOString(),
    backupDir: directory,
    downloadable: true,
    message: status.file
      ? "O backup registrado nao foi encontrado; usando o arquivo mais recente disponivel."
      : status.message
  };
}

async function downloadLatestBackup(response) {
  const status = await backupStatus();
  if (!status.ok || !status.file) {
    throw httpError(404, status.message || "Nenhum backup disponivel para download.");
  }

  const filePath = normalize(String(status.file));
  const fileName = basename(filePath);
  if (!isCentralBackupFile(fileName)) {
    throw httpError(403, "Arquivo de backup invalido.");
  }
  if (!isInsideDirectory(filePath, status.backupDir || backupDir)) {
    throw httpError(403, "Arquivo de backup fora do diretorio permitido.");
  }

  response.writeHead(200, {
    "content-type": "application/gzip",
    ...(Number(status.sizeBytes) > 0 ? { "content-length": Number(status.sizeBytes) } : {}),
    "content-disposition": `attachment; filename="${fileName}"`,
    "cache-control": "no-store, max-age=0",
    "pragma": "no-cache"
  });

  const commandSpec = commandWithSudo(backupCommand, ["download"]);
  const child = spawn(commandSpec.command, commandSpec.args, {
    cwd: rootDir,
    env: process.env,
    windowsHide: true
  });
  child.stdout.pipe(response);
  child.stderr.on("data", () => {});
  child.on("error", () => response.destroy());
  child.on("close", (code) => {
    if (code !== 0) response.destroy();
  });
}

function normalizeStatus(status) {
  const allowed = new Set(["online", "warning", "offline", "unknown"]);
  return allowed.has(status) ? status : "unknown";
}

function minutesSince(value) {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.round((Date.now() - time) / 60000));
}

function effectiveInstallationStatus(installation = {}) {
  const age = minutesSince(installation.lastSeenAt);
  if (age !== null && age > offlineAfterMinutes) return "offline";
  return normalizeStatus(installation.status || "unknown");
}

function normalizeSeverity(severity) {
  severity = String(severity || "").toLowerCase();
  const allowed = new Set(["info", "warning", "critical"]);
  return allowed.has(severity) ? severity : "info";
}

function toSlug(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function clientKey(customer) {
  return customer?.document || toSlug(customer?.name);
}

function normalizeDocument(value, field = "document") {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw !== raw.replace(/\D/g, "")) {
    throw httpError(400, `Campo ${field} deve conter apenas numeros.`);
  }
  return raw;
}

function generatePairingToken() {
  return `cts_${randomUUID().replace(/-/g, "")}`;
}

function generateTemporaryPassword() {
  return randomBytes(9).toString("base64url");
}

function directTronsoftResellerPayload() {
  return {
    name: "TronSoft",
    document: "TRONSOFT-DIRETO",
    accessEmail: process.env.CENTRAL_ADMIN_EMAIL || "suporte@tronsoft.com.br"
  };
}

async function readJson(request) {
  const chunks = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw httpError(400, "JSON invalido.");
  }
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, x-installation-token",
    "access-control-allow-credentials": "true"
  });
  response.end(JSON.stringify(payload, null, 2));
}

function parseCookies(request) {
  return String(request.headers.cookie || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((cookies, part) => {
      const separator = part.indexOf("=");
      if (separator > 0) {
        cookies[part.slice(0, separator)] = decodeURIComponent(part.slice(separator + 1));
      }
      return cookies;
    }, {});
}

function sessionCookieHeader(request, token, maxAge = sessionMaxAgeSeconds) {
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").toLowerCase();
  const secure = forwardedProto === "https";
  return `${sessionCookie}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  const hash = pbkdf2Sync(String(password), salt, 120000, 32, "sha256").toString("hex");
  return `pbkdf2_sha256$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const [algorithm, salt, hash] = String(stored || "").split("$");
  if (algorithm !== "pbkdf2_sha256" || !salt || !hash) return false;
  const candidate = hashPassword(password, salt).split("$")[2];
  const left = Buffer.from(candidate, "hex");
  const right = Buffer.from(hash, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function publicUser(user) {
  if (!user) return null;
  const effectivePermissions = userPermissions(user);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    resellerId: user.resellerId || null,
    allowedResellerIds: allowedResellerIds(user),
    status: user.status,
    permissions: Array.isArray(user.permissions) ? user.permissions.filter((item) => allPermissions.includes(item)) : [],
    effectivePermissions
  };
}

function isTronsoftUser(user) {
  return user?.role === tronsoftRole || user?.role === tronsoftUserRole;
}

function userPermissions(user) {
  if (!user) return [];
  if (user.role === tronsoftRole) return allPermissions;
  const hasSavedPermissions = Object.prototype.hasOwnProperty.call(user, "permissions");
  const saved = Array.isArray(user.permissions) ? sanitizePermissions(user.permissions) : [];
  if (hasSavedPermissions) return saved;
  if (user.role === resellerRole) return resellerDefaultPermissions;
  if (user.role === tronsoftUserRole) return tronsoftDefaultPermissions;
  return saved;
}

function hasPermission(user, permission) {
  return userPermissions(user).includes(permission);
}

function requirePermission(user, permission, message = "Permissao insuficiente.") {
  if (!hasPermission(user, permission)) {
    throw httpError(403, message);
  }
}

function sanitizePermissions(input = []) {
  return Array.isArray(input)
    ? [...new Set(input.map((item) => String(item || "").trim()).filter((item) => allPermissions.includes(item)))]
    : [];
}

function sanitizeAllowedResellerIds(input = [], db) {
  const validIds = new Set((db.resellers || []).map((reseller) => reseller.id));
  return Array.isArray(input)
    ? [...new Set(input.map((item) => String(item || "").trim()).filter((item) => validIds.has(item)))]
    : [];
}

function allowedResellerIds(user) {
  const explicit = Array.isArray(user?.allowedResellerIds)
    ? user.allowedResellerIds.filter(Boolean)
    : [];
  if (user?.resellerId && !explicit.includes(user.resellerId)) {
    explicit.push(user.resellerId);
  }
  return [...new Set(explicit)];
}

function userCanAccessReseller(user, resellerId) {
  if (!resellerId) return false;
  if (user?.role === tronsoftRole) return true;
  const allowed = allowedResellerIds(user);
  if (allowed.includes(resellerId)) return true;
  return hasPermission(user, permissions.viewAllClients) && allowed.length === 0;
}

function publicReseller(reseller, db) {
  if (!reseller) return null;
  const accessUser = db?.users?.find((user) => user.resellerId === reseller.id && user.role === resellerRole) || null;
  return {
    ...reseller,
    accessEmail: accessUser?.email || reseller.accessEmail || "",
    accessUser: accessUser ? publicUser(accessUser) : null
  };
}

function bootstrapUsers(db) {
  const email = process.env.CENTRAL_ADMIN_EMAIL || "suporte@tronsoft.com.br";
  const password = process.env.CENTRAL_ADMIN_PASSWORD || "admin123";
  const existing = db.users.find((user) => user.email.toLowerCase() === email.toLowerCase());
  if (existing) {
    let changed = false;
    if (existing.role !== tronsoftRole) {
      existing.role = tronsoftRole;
      changed = true;
    }
    if (existing.resellerId !== null) {
      existing.resellerId = null;
      changed = true;
    }
    if (existing.status !== "active") {
      existing.status = "active";
      changed = true;
    }
    if (changed) {
      existing.updatedAt = nowIso();
    }
    return changed;
  }
  db.users.push({
    id: randomUUID(),
    name: "Administrador TronSoft",
    email: email.toLowerCase(),
    passwordHash: hashPassword(password),
    role: tronsoftRole,
    resellerId: null,
    status: "active",
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  return true;
}

async function readDbWithBootstrap() {
  const db = await readDb();
  const now = Date.now();
  db.sessions = db.sessions.filter((session) => new Date(session.expiresAt).getTime() > now);
  db.oauthStates = db.oauthStates.filter((state) => state.status !== "pending" || new Date(state.expiresAt).getTime() > now);
  if (bootstrapUsers(db)) {
    if (dbMutationActive()) return db;
    return runDbMutation("bootstrap-users", async () => {
      const current = await readDb();
      current.sessions = current.sessions.filter((session) => new Date(session.expiresAt).getTime() > now);
      current.oauthStates = current.oauthStates.filter((state) => state.status !== "pending" || new Date(state.expiresAt).getTime() > now);
      if (bootstrapUsers(current)) await writeDb(current);
      return current;
    });
  }
  return db;
}

function sessionUser(db, request) {
  const token = parseCookies(request)[sessionCookie];
  if (!token) return null;
  const session = db.sessions.find((item) => item.token === token && new Date(item.expiresAt).getTime() > Date.now());
  if (!session) return null;
  const user = db.users.find((item) => item.id === session.userId && item.status === "active");
  return user || null;
}

function requireUser(db, request) {
  const user = sessionUser(db, request);
  if (!user) {
    throw httpError(401, "UNAUTHORIZED");
  }
  return user;
}

function requireTronsoft(user) {
  if (user.role !== tronsoftRole) {
    throw httpError(403, "Acesso restrito a TronSoft.");
  }
}

function scopedClients(db, user, resellerId = "") {
  requirePermission(user, permissions.viewMonitor, "Sem permissao para monitorar ambientes.");
  if (user.role === tronsoftRole) {
    return resellerId
      ? db.clients.filter((client) => client.resellerId === resellerId)
      : db.clients;
  }
  const allowed = allowedResellerIds(user);
  if (resellerId) {
    if (!userCanAccessReseller(user, resellerId)) return [];
    return db.clients.filter((client) => client.resellerId === resellerId);
  }
  if (hasPermission(user, permissions.viewAllClients) && allowed.length === 0) {
    return db.clients;
  }
  return db.clients.filter((client) => allowed.includes(client.resellerId));
}

function scopedInstallations(db, user, resellerId = "") {
  const allowedClientIds = new Set(scopedClients(db, user, resellerId).map((client) => client.id));
  return db.installations.filter((installation) => allowedClientIds.has(installation.clientId));
}

function scopedAlerts(db, user, resellerId = "") {
  const allowedInstallationIds = new Set(scopedInstallations(db, user, resellerId).map((installation) => installation.installationId));
  return db.alerts.filter((alert) => allowedInstallationIds.has(alert.installationId));
}

function requireClientAccess(db, user, clientId) {
  const client = db.clients.find((item) => item.id === clientId);
  if (!client) {
    throw httpError(404, "Cliente nao encontrado.");
  }
  if (!userCanAccessReseller(user, client.resellerId)) {
    throw httpError(403, "Cliente fora do escopo do usuario.");
  }
  return client;
}

function requireInstallationAccess(db, user, installationId) {
  const installation = db.installations.find((item) => item.installationId === installationId);
  if (!installation) {
    throw httpError(404, "Ambiente nao encontrado.");
  }
  requireClientAccess(db, user, installation.clientId);
  return installation;
}

function requireText(value, field) {
  if (!value || typeof value !== "string" || value.trim() === "") {
    throw httpError(400, `Campo obrigatorio ausente: ${field}.`);
  }

  return value.trim();
}

function findOrCreateReseller(db, resellerPayload) {
  const name = resellerPayload?.name?.trim() || "TronSoftOS Direto";
  const document = resellerPayload?.document?.trim() || "";
  const accessEmail = resellerPayload?.accessEmail?.trim().toLowerCase() || resellerPayload?.email?.trim().toLowerCase() || "";
  const existing = db.resellers.find((reseller) => {
    return document ? reseller.document === document : reseller.name.toLowerCase() === name.toLowerCase();
  });

  if (existing) {
    existing.name = name;
    existing.document = document;
    existing.accessEmail = accessEmail || existing.accessEmail || "";
    existing.updatedAt = nowIso();
    return existing;
  }

  const reseller = {
    id: randomUUID(),
    name,
    document,
    accessEmail,
    status: "active",
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  db.resellers.push(reseller);
  return reseller;
}

function ensureResellerAccessUser(db, reseller, payload) {
  const email = payload?.accessEmail?.trim().toLowerCase() || payload?.email?.trim().toLowerCase() || reseller.accessEmail;
  if (!email) {
    throw httpError(400, "Campo obrigatorio ausente: accessEmail.");
  }
  const providedPassword = payload?.password?.trim();
  const password = providedPassword || generateTemporaryPassword();
  const existing = db.users.find((user) => user.email.toLowerCase() === email);

  if (existing && existing.role !== resellerRole) {
    throw httpError(409, "Email ja utilizado por um usuario administrativo.");
  }
  if (existing && existing.resellerId && existing.resellerId !== reseller.id) {
    throw httpError(409, "Email ja vinculado a outra revenda.");
  }

  if (existing) {
    existing.name = payload?.accessName?.trim() || existing.name || reseller.name;
    existing.role = resellerRole;
    existing.resellerId = reseller.id;
    existing.status = "active";
    if (payload?.password?.trim()) {
      existing.passwordHash = hashPassword(password);
    }
    existing.updatedAt = nowIso();
    reseller.accessEmail = email;
    return { user: existing, temporaryPassword: null };
  }

  const user = {
    id: randomUUID(),
    name: payload?.accessName?.trim() || reseller.name,
    email,
    passwordHash: hashPassword(password),
    role: resellerRole,
    resellerId: reseller.id,
    status: "active",
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  db.users.push(user);
  reseller.accessEmail = email;
  return { user, temporaryPassword: providedPassword ? null : password };
}

function userPasswordEmail(user, password) {
  const subject = encodeURIComponent("Acesso Central TronSoftOS");
  const body = encodeURIComponent([
    `Ola ${user.name || user.email},`,
    "",
    "Seu acesso a Central TronSoftOS foi criado/atualizado.",
    `Usuario: ${user.email}`,
    `Senha temporaria: ${password}`,
    "",
    "Recomendamos alterar a senha no primeiro acesso."
  ].join("\n"));
  return {
    to: user.email,
    mailto: `mailto:${encodeURIComponent(user.email)}?subject=${subject}&body=${body}`
  };
}

function findOrCreateClient(db, reseller, customerPayload) {
  const customerName = requireText(customerPayload?.name, "customer.name");
  const document = normalizeDocument(customerPayload?.document, "customer.document");
  const key = clientKey({ name: customerName, document });
  const existing = db.clients.find((client) => {
    if (client.resellerId !== reseller.id) return false;
    if (document && client.document === document) return true;
    return Boolean(key && client.key === key);
  });

  if (existing) {
    existing.name = customerName;
    existing.document = document || existing.document || "";
    existing.city = customerPayload?.city || "";
    existing.state = customerPayload?.state || "";
    existing.status = "active";
    existing.updatedAt = nowIso();
    return existing;
  }

  const client = {
    id: randomUUID(),
    resellerId: reseller.id,
    key,
    name: customerName,
    document,
    city: customerPayload?.city || "",
    state: customerPayload?.state || "",
    status: "active",
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  db.clients.push(client);
  return client;
}

function upsertInstallation(db, client, payload) {
  const installationId = payload.installationId?.trim() || randomUUID();
  const existing = db.installations.find((installation) => installation.installationId === installationId);
  if (existing && existing.clientId !== client.id) {
    throw httpError(409, "Esta instalacao TronSoftOS ja esta pareada com outro cliente.");
  }
  const token = existing?.token || randomUUID();

  const installation = {
    id: existing?.id || randomUUID(),
    clientId: client.id,
    installationId,
    token,
    name: payload.environment?.name || payload.host?.hostname || "Ambiente principal",
    status: normalizeStatus(payload.status || "online"),
    tronsoftos: {
      version: payload.tronsoftos?.version || "",
      build: payload.tronsoftos?.build || "",
      channel: payload.tronsoftos?.channel || ""
    },
    database: {
      ...normalizeDatabasePayload(payload.database, existing?.database),
      databases: normalizeDatabasesPayload(payload.database?.databases || payload.databases, existing?.database?.databases)
    },
    host: normalizedHostPayload(payload, existing),
    cluster: payload.cluster || {},
    services: normalizeServiceInventory(payload, existing?.services || {}),
    cloudflare: normalizeCloudflare(payload.cloudflare, existing?.cloudflare),
    backups: normalizeBackups(payload.backups || {}),
    metrics: incomingMetrics(payload, existing?.metrics || {}),
    lastSeenAt: nowIso(),
    createdAt: existing?.createdAt || nowIso(),
    updatedAt: nowIso()
  };

  if (existing) {
    Object.assign(existing, installation);
    appendDatabaseHistory(existing);
    appendIndexAuditHistory(existing);
    appendDatabasesHistory(existing);
    return existing;
  }

  db.installations.push(installation);
  appendDatabaseHistory(installation);
  appendIndexAuditHistory(installation);
  appendDatabasesHistory(installation);
  return installation;
}

function upsertInstallationForClient(db, client, payload) {
  const installationId = payload.installationId?.trim() || randomUUID();
  const existing = db.installations.find((installation) => installation.installationId === installationId);
  if (existing && existing.clientId !== client.id) {
    throw httpError(409, "Esta instalacao TronSoftOS ja esta pareada com outro cliente.");
  }
  const token = existing?.token || randomUUID();

  const installation = {
    id: existing?.id || randomUUID(),
    clientId: client.id,
    installationId,
    token,
    name: payload.environment?.name || payload.host?.hostname || "Ambiente principal",
    status: normalizeStatus(payload.status || "online"),
    tronsoftos: {
      version: payload.tronsoftos?.version || "",
      build: payload.tronsoftos?.build || "",
      channel: payload.tronsoftos?.channel || ""
    },
    database: {
      ...normalizeDatabasePayload(payload.database, existing?.database),
      databases: normalizeDatabasesPayload(payload.database?.databases || payload.databases, existing?.database?.databases)
    },
    host: normalizedHostPayload(payload, existing),
    cluster: payload.cluster || {},
    services: normalizeServiceInventory(payload, existing?.services || {}),
    cloudflare: normalizeCloudflare(payload.cloudflare, existing?.cloudflare),
    backups: normalizeBackups(payload.backups || {}),
    metrics: incomingMetrics(payload, existing?.metrics || {}),
    lastSeenAt: nowIso(),
    createdAt: existing?.createdAt || nowIso(),
    updatedAt: nowIso()
  };

  if (existing) {
    Object.assign(existing, installation);
    appendDatabaseHistory(existing);
    appendIndexAuditHistory(existing);
    appendDatabasesHistory(existing);
    return existing;
  }

  db.installations.push(installation);
  appendDatabaseHistory(installation);
  appendIndexAuditHistory(installation);
  appendDatabasesHistory(installation);
  return installation;
}

function normalizeBackups(backups = {}) {
  if (!backups || typeof backups !== "object") return {};
  const next = { ...backups };
  if (next.quota && typeof next.quota === "object") {
    next.quota = normalizeQuota(next.quota);
  }
  if (Array.isArray(next.recentFiles)) {
    next.recentFiles = next.recentFiles
      .filter((file) => file && typeof file === "object")
      .sort((a, b) => backupPayloadTimestamp(b) - backupPayloadTimestamp(a))
      .slice(0, 40);
  }
  const rawBackupTimes = [
    next.latestFile,
    next.receiver?.latestBackup,
    ...(Array.isArray(next.recentFiles) ? next.recentFiles : [])
  ]
    .filter(isBackupPayloadFile)
    .map(backupPayloadTimestamp)
    .filter(Boolean);
  const latestReceivedBackupAt = rawBackupTimes.length ? Math.max(...rawBackupTimes) : 0;
  if (latestReceivedBackupAt) {
    const latestReceivedIso = new Date(latestReceivedBackupAt).toISOString();
    next.latestReceivedBackupAt = latestReceivedIso;
    next.latestBackupFileAt = next.latestBackupFileAt || latestReceivedIso;
    const currentLatestBackupAt = parseBackupPayloadTimestamp(next.latestBackupAt);
    if (!currentLatestBackupAt || latestReceivedBackupAt > currentLatestBackupAt) {
      next.latestBackupAt = latestReceivedIso;
    }
  }
  return next;
}

function isBackupPayloadFile(file = {}) {
  return /\.(gbk|fbk|gbk\.gz|fbk\.gz)$/i.test(file?.name || file?.path || "");
}

function backupPayloadTimestamp(file = {}) {
  return parseBackupPayloadTimestamp(file.modifiedAt)
    || parseBackupPayloadTimestamp(file.backupFinishedAt)
    || parseBackupPayloadTimestamp(file.uploadedAt)
    || parseBackupPayloadTimestamp(file.createdAt)
    || parseBackupPayloadTimestamp(file.manifest?.backupFinishedAt)
    || parseBackupPayloadTimestamp(file.manifest?.modifiedAt)
    || 0;
}

function parseBackupPayloadTimestamp(value) {
  const time = value ? new Date(value).getTime() : 0;
  return Number.isFinite(time) ? time : 0;
}

function normalizeServiceInventory(payload = {}, previous = {}) {
  const payloadServices = payload.services || payload.Services;
  const payloadApps = payload.apps || payload.Apps;
  const payloadContainers = payload.containers || payload.Containers;
  const source = payloadServices && typeof payloadServices === "object"
    ? payloadServices
    : payloadApps || payloadContainers
      ? { apps: payloadApps || [], containers: payloadContainers || [] }
      : null;
  if (!source) return previous && typeof previous === "object" ? previous : {};

  const normalizeContainer = (container = {}) => {
    if (typeof container === "string") {
      return { name: container, status: "unknown", detail: "", image: "", imageTag: "", imageId: "", version: "", revision: "" };
    }
    return {
      name: String(container.name || container.Name || container.Names || "").replace(/^\/+/, ""),
      status: String(container.status || container.StatusCode || container.State || container.ActiveState || "unknown").toLowerCase(),
      detail: String(container.detail || container.Detail || container.Status || ""),
      image: String(container.image || container.Image || ""),
      imageTag: String(container.imageTag || container.ImageTag || ""),
      imageId: String(container.imageId || container.ImageId || container.ID || "").replace(/^sha256:/, "").slice(0, 12),
      version: String(container.version || container.Version || ""),
      revision: String(container.revision || container.Revision || "").slice(0, 12)
    };
  };

  const normalizeContainerSafe = (container = {}) => {
    const next = normalizeContainer(container);
    return next && next.name ? next : null;
  };

  const sourceApps = source.apps || source.Apps;
  const sourceContainers = source.containers || source.Containers;

  const apps = Array.isArray(sourceApps)
    ? sourceApps.map((app = {}) => ({
        name: String(app.name || app.Name || app.label || app.Label || ""),
        title: String(app.title || app.Title || app.label || app.Label || app.name || app.Name || ""),
        status: String(app.status || app.Status || "unknown").toLowerCase(),
        enabled: app.enabled !== false,
        version: String(app.version || app.Version || ""),
        branch: String(app.branch || app.Branch || ""),
        health: app.health && typeof app.health === "object" ? app.health : app.Health && typeof app.Health === "object" ? app.Health : null,
        containers: Array.isArray(app.containers || app.Containers) ? (app.containers || app.Containers).map(normalizeContainerSafe).filter(Boolean).slice(0, 30) : []
      })).filter((app) => app.name || app.title).slice(0, 30)
    : [];

  const containers = Array.isArray(sourceContainers)
    ? sourceContainers.map(normalizeContainerSafe).filter(Boolean).slice(0, 80)
    : [];

  return {
    ...source,
    collectedAt: source.collectedAt || source.CollectedAt || payload.collectedAt || payload.CollectedAt || nowIso(),
    platform: String(source.platform || source.Platform || payload.agent?.type || payload.Agent?.type || payload.tronsoftos?.channel || payload.Tronsoftos?.channel || ""),
    detail: String(source.detail || source.Detail || ""),
    apps,
    containers
  };
}

function normalizeCloudflare(cloudflare = null, previous = null) {
  if (!cloudflare || typeof cloudflare !== "object") return previous || null;
  const received = Array.isArray(cloudflare.routes);
  const collectedAt = cloudflare.collectedAt || nowIso();
  // Sem lista neste heartbeat (tunnel parado ou recusado), mantem a ultima conhecida.
  const routes = received
    ? cloudflare.routes
        .filter((route) => route && typeof route === "object" && route.hostname)
        .map((route) => ({
          hostname: String(route.hostname).slice(0, 253),
          path: String(route.path || "").slice(0, 200),
          service: String(route.service || "").slice(0, 300)
        }))
        .slice(0, 100)
    : previous?.routes || [];
  return {
    enabled: cloudflare.enabled === true,
    tokenConfigured: cloudflare.tokenConfigured === true,
    running: cloudflare.running === true,
    connections: Math.max(0, Number(cloudflare.connections) || 0),
    routes,
    routesUpdatedAt: received ? collectedAt : previous?.routesUpdatedAt || null,
    collectedAt
  };
}

function normalizeQuota(quota = {}) {
  const next = { ...quota };
  const total = numberOrNull(next.total ?? next.totalBytes ?? next.raw?.total);
  const used = numberOrNull(next.used ?? next.usedBytes ?? next.raw?.used);
  const free = numberOrNull(next.free ?? next.freeBytes ?? next.raw?.free);
  const reportedPercent = numberOrNull(next.percentUsed ?? next.usedPercent ?? next.percent);
  const calculatedPercent = total && total > 0 && used !== null
    ? Math.round((used / total) * 1000) / 10
    : total && total > 0 && free !== null
      ? Math.round(((total - free) / total) * 1000) / 10
      : null;
  const percentUsed = calculatedPercent !== null ? Math.max(0, Math.min(100, calculatedPercent)) : reportedPercent;
  return {
    ...next,
    ...(total !== null ? { total } : {}),
    ...(used !== null ? { used } : {}),
    ...(free !== null ? { free } : {}),
    percentUsed: next.ok === false ? null : percentUsed
  };
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizedHostPayload(payload = {}, existing = null) {
  const host = payload.host && typeof payload.host === "object" ? payload.host : {};
  const metrics = payload.metrics && typeof payload.metrics === "object" ? payload.metrics : {};
  const systemMetrics = metrics.systemMetrics && typeof metrics.systemMetrics === "object" ? metrics.systemMetrics : {};
  const latest = Array.isArray(systemMetrics.latest) ? systemMetrics.latest[0] : systemMetrics.latest;
  const latestRow = latest && typeof latest === "object" ? latest : {};
  const memory = systemMetrics.memory && typeof systemMetrics.memory === "object" ? systemMetrics.memory : {};
  const disk = systemMetrics.disk && typeof systemMetrics.disk === "object" ? systemMetrics.disk : {};
  const previousHost = existing?.host && typeof existing.host === "object" ? existing.host : {};

  const cpuModel = host.cpuModel
    || host.cpuName
    || host.processorName
    || latestRow.cpuModel
    || latestRow.cpuName
    || systemMetrics.cpuModel
    || systemMetrics.cpuName
    || previousHost.cpuModel
    || "";
  const cpuCores = host.cpuCores
    ?? host.processorCount
    ?? latestRow.cpuCores
    ?? latestRow.processorCount
    ?? systemMetrics.cpuCores
    ?? systemMetrics.processorCount
    ?? previousHost.cpuCores
    ?? null;
  const memoryTotalBytes = host.memoryTotalBytes
    ?? host.ramTotalBytes
    ?? latestRow.memoryTotalBytes
    ?? latestRow.ramTotalBytes
    ?? systemMetrics.memoryTotalBytes
    ?? systemMetrics.ramTotalBytes
    ?? memory.totalBytes
    ?? memory.TotalBytes
    ?? previousHost.memoryTotalBytes
    ?? null;
  const diskTotalBytes = host.diskTotalBytes
    ?? host.storageTotalBytes
    ?? latestRow.diskTotalBytes
    ?? latestRow.storageTotalBytes
    ?? systemMetrics.diskTotalBytes
    ?? systemMetrics.storageTotalBytes
    ?? disk.totalBytes
    ?? disk.total
    ?? previousHost.diskTotalBytes
    ?? null;
  const diskUsedBytes = host.diskUsedBytes
    ?? host.storageUsedBytes
    ?? latestRow.diskUsedBytes
    ?? latestRow.storageUsedBytes
    ?? systemMetrics.diskUsedBytes
    ?? systemMetrics.storageUsedBytes
    ?? disk.usedBytes
    ?? disk.used
    ?? previousHost.diskUsedBytes
    ?? null;
  const diskFreeBytes = host.diskFreeBytes
    ?? host.storageFreeBytes
    ?? latestRow.diskFreeBytes
    ?? latestRow.storageFreeBytes
    ?? systemMetrics.diskFreeBytes
    ?? systemMetrics.storageFreeBytes
    ?? disk.freeBytes
    ?? disk.free
    ?? previousHost.diskFreeBytes
    ?? null;

  return {
    ...previousHost,
    ...host,
    hostname: host.hostname || previousHost.hostname || "",
    os: host.os || previousHost.os || "",
    architecture: host.architecture || host.arch || previousHost.architecture || "",
    ip: host.ip || previousHost.ip || "",
    cpuModel,
    cpuName: cpuModel,
    cpuCores: Number.isFinite(Number(cpuCores)) ? Number(cpuCores) : null,
    processorCount: Number.isFinite(Number(cpuCores)) ? Number(cpuCores) : null,
    memoryTotalBytes: Number.isFinite(Number(memoryTotalBytes)) ? Number(memoryTotalBytes) : null,
    ramTotalBytes: Number.isFinite(Number(memoryTotalBytes)) ? Number(memoryTotalBytes) : null,
    diskTotalBytes: Number.isFinite(Number(diskTotalBytes)) ? Number(diskTotalBytes) : null,
    storageTotalBytes: Number.isFinite(Number(diskTotalBytes)) ? Number(diskTotalBytes) : null,
    diskUsedBytes: Number.isFinite(Number(diskUsedBytes)) ? Number(diskUsedBytes) : null,
    storageUsedBytes: Number.isFinite(Number(diskUsedBytes)) ? Number(diskUsedBytes) : null,
    diskFreeBytes: Number.isFinite(Number(diskFreeBytes)) ? Number(diskFreeBytes) : null,
    storageFreeBytes: Number.isFinite(Number(diskFreeBytes)) ? Number(diskFreeBytes) : null
  };
}

function normalizeIndexAudit(audit = null, previous = null) {
  if (!audit || typeof audit !== "object") return previous || null;
  const inactiveIndexes = audit.inactiveIndexes ?? audit.inactive ?? audit.disabledIndexes ?? null;
  const activeIndexes = audit.activeIndexes ?? audit.active ?? null;
  const totalIndexes = audit.totalIndexes ?? audit.total ?? null;
  const inactiveDelta = audit.inactiveDelta ?? audit.delta ?? null;
  const checkedAt = audit.checkedAt || audit.collectedAt || nowIso();
  const normalizedTotal = Number.isFinite(Number(totalIndexes)) ? Number(totalIndexes) : null;
  const normalizedActive = Number.isFinite(Number(activeIndexes)) ? Number(activeIndexes) : null;
  const normalizedInactive = Number.isFinite(Number(inactiveIndexes)) ? Number(inactiveIndexes) : null;
  const previousHasIndexes = Number(previous?.totalIndexes || 0) > 0 || Number(previous?.activeIndexes || 0) > 0 || Number(previous?.inactiveIndexes || 0) > 0;
  const nextIsEmptySnapshot = normalizedTotal === 0 && normalizedActive === 0 && normalizedInactive === 0;
  if (previous && previousHasIndexes && nextIsEmptySnapshot) {
    return {
      ...previous,
      checkedAt,
      lastEmptySnapshotAt: checkedAt,
      lastEmptySnapshotIgnored: true
    };
  }
  return {
    status: audit.status || (Number(inactiveIndexes) > 0 ? "attention" : "ok"),
    checkedAt,
    totalIndexes: normalizedTotal,
    activeIndexes: normalizedActive,
    inactiveIndexes: normalizedInactive,
    previousInactiveIndexes: Number.isFinite(Number(audit.previousInactiveIndexes)) ? Number(audit.previousInactiveIndexes) : null,
    inactiveDelta: Number.isFinite(Number(inactiveDelta)) ? Number(inactiveDelta) : 0,
    firstSnapshot: audit.firstSnapshot === true,
    previousCheckedAt: audit.previousCheckedAt || null,
    newInactiveIndexes: Array.isArray(audit.newInactiveIndexes) ? audit.newInactiveIndexes.slice(0, 100) : [],
    reactivatedIndexes: Array.isArray(audit.reactivatedIndexes) ? audit.reactivatedIndexes.slice(0, 100) : [],
    inactiveIndexesSample: Array.isArray(audit.inactiveIndexesSample) ? audit.inactiveIndexesSample.slice(0, 200) : [],
    inactiveIndexesTruncated: audit.inactiveIndexesTruncated === true,
    error: audit.error || ""
  };
}

function databaseIdentity(database = {}) {
  return String(database.databaseAlias || database.alias || database.id || database.databaseName || database.name || "").trim().toLowerCase();
}

function normalizeFirebirdSessions(sessions = null, previous = null) {
  const source = Array.isArray(sessions) ? sessions : Array.isArray(previous) ? previous : [];
  return source
    .filter(session => session && typeof session === "object")
    .map(session => ({
      id: session.id || session.sessionKey || "",
      sessionKey: session.sessionKey || session.id || "",
      attachmentId: session.attachmentId ?? null,
      user: session.user || session.userName || "",
      remoteAddress: session.remoteAddress || session.address || "",
      remoteProcess: session.remoteProcess || session.process || "",
      remotePid: session.remotePid ?? session.pid ?? null,
      connectedAt: session.connectedAt || null,
      firstSeenAt: session.firstSeenAt || null,
      lastSeenAt: session.lastSeenAt || null,
      disconnectedAt: session.disconnectedAt || null,
      lastState: session.lastState || session.state || "",
      sourceNode: session.sourceNode || "",
      durationSeconds: Number.isFinite(Number(session.durationSeconds)) ? Number(session.durationSeconds) : null
    }))
    .slice(0, 50);
}

function normalizeDatabasePayload(database = {}, previous = {}) {
  const source = database && typeof database === "object" ? database : {};
  const existing = previous && typeof previous === "object" ? previous : {};
  const versaoBanco = source.versaoBanco
    || source.versao_banco
    || source.schemaVersion
    || source.schema_version
    || source.version
    || "";
  return {
    id: source.id || existing.id || "",
    engine: source.engine || existing.engine || "",
    version: source.version || existing.version || "",
    schemaVersion: source.schemaVersion || source.schema_version || versaoBanco || "",
    versaoBanco,
    sizeMb: source.sizeMb ?? existing.sizeMb ?? null,
    fileSizeBytes: source.fileSizeBytes ?? existing.fileSizeBytes ?? null,
    databaseName: source.databaseName || source.name || existing.databaseName || "",
    databaseAlias: source.databaseAlias || source.alias || existing.databaseAlias || "",
    alias: source.alias || source.databaseAlias || existing.alias || existing.databaseAlias || "",
    name: source.name || source.databaseName || existing.name || existing.databaseName || "",
    pathRole: source.pathRole || existing.pathRole || "",
    ok: source.ok ?? existing.ok ?? null,
    licensedUnit: source.licensedUnit || existing.licensedUnit || "",
    error: source.error || "",
    transactionHealth: source.transactionHealth ?? source.indexHealth?.transactionHealth ?? existing.transactionHealth ?? existing.indexHealth?.transactionHealth ?? null,
    transactionGap: source.transactionGap ?? source.indexHealth?.transactionGap ?? existing.transactionGap ?? existing.indexHealth?.transactionGap ?? null,
    firebirdSessions: normalizeFirebirdSessions(source.firebirdSessions ?? source.sessions ?? source.activeSessions, existing.firebirdSessions ?? existing.sessions),
    indexHealth: source.indexHealth ?? existing.indexHealth ?? null,
    indexAudit: normalizeIndexAudit(source.indexAudit, existing.indexAudit),
    indexAuditHistory: existing.indexAuditHistory || [],
    history: existing.history || []
  };
}

function normalizeDatabasesPayload(databases = [], previous = []) {
  const previousList = Array.isArray(previous) ? previous : [];
  if (!Array.isArray(databases)) return previousList;
  const previousByKey = new Map(previousList.map(db => [databaseIdentity(db), db]).filter(([key]) => key));
  return databases
    .filter(db => db && typeof db === "object")
    .map(db => normalizeDatabasePayload(db, previousByKey.get(databaseIdentity(db)) || {}));
}

function appendIndexAuditHistory(installation) {
  const audit = installation.database?.indexAudit;
  if (!audit || typeof audit !== "object") return;
  if (!Number.isFinite(Number(audit.inactiveIndexes))) return;

  const history = Array.isArray(installation.database.indexAuditHistory)
    ? installation.database.indexAuditHistory.filter((item) => item && item.checkedAt)
    : [];
  const last = history.at(-1);
  const changed = !last
    || Number(last.inactiveIndexes) !== Number(audit.inactiveIndexes)
    || Number(last.activeIndexes) !== Number(audit.activeIndexes)
    || Number(last.totalIndexes) !== Number(audit.totalIndexes);
  if (!changed) return;

  history.push({
    checkedAt: audit.checkedAt || nowIso(),
    totalIndexes: audit.totalIndexes,
    activeIndexes: audit.activeIndexes,
    inactiveIndexes: audit.inactiveIndexes,
    inactiveDelta: audit.inactiveDelta || 0,
    newInactiveIndexes: Array.isArray(audit.newInactiveIndexes) ? audit.newInactiveIndexes.slice(0, 20) : [],
    reactivatedIndexes: Array.isArray(audit.reactivatedIndexes) ? audit.reactivatedIndexes.slice(0, 20) : []
  });
  installation.database.indexAuditHistory = history.slice(-60);
}

function databaseSizeMb(database = {}) {
  const sizeMb = Number(database.sizeMb);
  if (Number.isFinite(sizeMb) && sizeMb > 0) return Number(sizeMb.toFixed(2));
  const bytes = Number(database.fileSizeBytes);
  if (Number.isFinite(bytes) && bytes > 0) return Number((bytes / 1024 / 1024).toFixed(2));
  return null;
}

function appendDatabaseHistory(installation) {
  const sizeMb = databaseSizeMb(installation.database);
  if (!Number.isFinite(sizeMb)) return;

  const sampledAt = nowIso();
  const day = sampledAt.slice(0, 10);
  const history = Array.isArray(installation.database.history)
    ? installation.database.history.filter((item) => item && item.date && Number.isFinite(Number(item.sizeMb)))
    : [];
  const existing = history.find((item) => item.date === day);
  if (existing) {
    existing.sizeMb = sizeMb;
    existing.sampledAt = sampledAt;
  } else {
    history.push({ date: day, sizeMb, sampledAt });
  }
  history.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  installation.database.history = history.slice(-370);
}

function appendDatabaseItemHistory(database = {}) {
  const sizeMb = databaseSizeMb(database);
  if (!Number.isFinite(sizeMb)) return database;

  const sampledAt = nowIso();
  const day = sampledAt.slice(0, 10);
  const history = Array.isArray(database.history)
    ? database.history.filter((item) => item && item.date && Number.isFinite(Number(item.sizeMb)))
    : [];
  const existing = history.find((item) => item.date === day);
  if (existing) {
    existing.sizeMb = sizeMb;
    existing.sampledAt = sampledAt;
  } else {
    history.push({ date: day, sizeMb, sampledAt });
  }
  history.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  database.history = history.slice(-370);
  return database;
}

function appendIndexAuditItemHistory(database = {}) {
  const audit = database.indexAudit;
  if (!audit || typeof audit !== "object") return database;
  if (!Number.isFinite(Number(audit.inactiveIndexes))) return database;
  if (audit.lastEmptySnapshotIgnored === true) return database;

  const history = Array.isArray(database.indexAuditHistory)
    ? database.indexAuditHistory.filter((item) => item && item.checkedAt)
    : [];
  const last = history.at(-1);
  const changed = !last
    || Number(last.inactiveIndexes) !== Number(audit.inactiveIndexes)
    || Number(last.activeIndexes) !== Number(audit.activeIndexes)
    || Number(last.totalIndexes) !== Number(audit.totalIndexes);
  if (!changed) return database;

  history.push({
    checkedAt: audit.checkedAt || nowIso(),
    totalIndexes: audit.totalIndexes,
    activeIndexes: audit.activeIndexes,
    inactiveIndexes: audit.inactiveIndexes,
    inactiveDelta: audit.inactiveDelta || 0,
    newInactiveIndexes: Array.isArray(audit.newInactiveIndexes) ? audit.newInactiveIndexes.slice(0, 20) : [],
    reactivatedIndexes: Array.isArray(audit.reactivatedIndexes) ? audit.reactivatedIndexes.slice(0, 20) : []
  });
  database.indexAuditHistory = history.slice(-60);
  return database;
}

function appendDatabasesHistory(installation) {
  const databases = Array.isArray(installation.database?.databases) ? installation.database.databases : [];
  databases.forEach((database) => {
    appendDatabaseItemHistory(database);
    appendIndexAuditItemHistory(database);
  });
}

function latestSystemMetricRow(payload = {}, metrics = {}) {
  const systemMetrics = metrics.systemMetrics && typeof metrics.systemMetrics === "object" ? metrics.systemMetrics : {};
  const latest = Array.isArray(systemMetrics.latest) ? systemMetrics.latest[0] : systemMetrics.latest;
  const row = latest && typeof latest === "object" ? { ...latest } : {};
  const collectedAt = row.collectedAt || systemMetrics.collectedAt || metrics.collectedAt || nowIso();
  const cpuPercent = row.cpuPercent ?? systemMetrics.cpuPercent ?? metrics.cpuPercent ?? systemMetrics.cpu?.percent;
  const memoryPercent = row.memoryPercent ?? systemMetrics.memoryPercent ?? metrics.memoryPercent ?? systemMetrics.memory?.usedPercent;
  const diskUsedPercent = row.diskUsedPercent ?? systemMetrics.diskUsedPercent ?? metrics.diskUsedPercent ?? systemMetrics.disk?.percentUsed;
  const diskTotalBytes = row.diskTotalBytes ?? systemMetrics.diskTotalBytes ?? metrics.diskTotalBytes ?? systemMetrics.disk?.totalBytes ?? systemMetrics.disk?.total ?? payload.host?.diskTotalBytes;
  const diskUsedBytes = row.diskUsedBytes ?? systemMetrics.diskUsedBytes ?? metrics.diskUsedBytes ?? systemMetrics.disk?.usedBytes ?? systemMetrics.disk?.used ?? payload.host?.diskUsedBytes;
  const diskFreeBytes = row.diskFreeBytes ?? systemMetrics.diskFreeBytes ?? metrics.diskFreeBytes ?? systemMetrics.disk?.freeBytes ?? systemMetrics.disk?.free ?? payload.host?.diskFreeBytes;
  const temperatureCelsius = row.temperatureCelsius
    ?? row.temperature
    ?? row.temperatureC
    ?? row.tempCelsius
    ?? row.cpuTemperature
    ?? row.cpuTempCelsius
    ?? systemMetrics.temperatureCelsius
    ?? systemMetrics.temperature
    ?? systemMetrics.temperatureC
    ?? systemMetrics.tempCelsius
    ?? systemMetrics.cpuTemperature
    ?? systemMetrics.cpuTempCelsius
    ?? metrics.temperatureCelsius
    ?? metrics.temperature
    ?? metrics.temperatureC
    ?? metrics.tempCelsius
    ?? metrics.cpuTemperature
    ?? metrics.cpuTempCelsius
    ?? systemMetrics.host?.temperatureCelsius
    ?? systemMetrics.host?.temperature
    ?? metrics.host?.temperatureCelsius
    ?? metrics.host?.temperature
    ?? metrics.host?.temperatureC
    ?? metrics.host?.tempCelsius
    ?? payload.host?.temperatureCelsius
    ?? payload.host?.temperature
    ?? payload.host?.temperatureC
    ?? payload.host?.tempCelsius;
  const hostUptimeSeconds = row.hostUptimeSeconds ?? systemMetrics.hostUptimeSeconds ?? metrics.hostUptimeSeconds ?? payload.host?.uptimeSeconds;
  const normalized = { collectedAt };
  if (Number.isFinite(Number(cpuPercent))) normalized.cpuPercent = Number(cpuPercent);
  if (Number.isFinite(Number(memoryPercent))) normalized.memoryPercent = Number(memoryPercent);
  if (Number.isFinite(Number(diskUsedPercent))) normalized.diskUsedPercent = Number(diskUsedPercent);
  if (Number.isFinite(Number(diskTotalBytes))) normalized.diskTotalBytes = Number(diskTotalBytes);
  if (Number.isFinite(Number(diskUsedBytes))) normalized.diskUsedBytes = Number(diskUsedBytes);
  if (Number.isFinite(Number(diskFreeBytes))) normalized.diskFreeBytes = Number(diskFreeBytes);
  if (Number.isFinite(Number(temperatureCelsius))) normalized.temperatureCelsius = Number(temperatureCelsius);
  if (Number.isFinite(Number(hostUptimeSeconds))) normalized.hostUptimeSeconds = Number(hostUptimeSeconds);
  return Object.keys(normalized).length > 1 ? normalized : null;
}

function latestNetworkMetricRow(payload = {}, metrics = {}) {
  const networkMetrics = metrics.network && typeof metrics.network === "object" ? metrics.network : {};
  const payloadNetwork = payload.networkMetrics && typeof payload.networkMetrics === "object"
    ? payload.networkMetrics
    : payload.network && typeof payload.network === "object"
      ? payload.network
      : {};
  const latest = Array.isArray(networkMetrics.latest) ? networkMetrics.latest[0] : networkMetrics.latest;
  const row = latest && typeof latest === "object" ? { ...latest } : {};
  const source = { ...payloadNetwork, ...networkMetrics, ...row };
  const collectedAt = source.collectedAt || source.timestamp || source.time || metrics.collectedAt || nowIso();
  const rxBytesPerSecond = source.rxBytesPerSecond
    ?? source.downloadBytesPerSecond
    ?? source.receiveBytesPerSecond
    ?? source.rxBps
    ?? source.downloadBps
    ?? source.receivedBps;
  const txBytesPerSecond = source.txBytesPerSecond
    ?? source.uploadBytesPerSecond
    ?? source.transmitBytesPerSecond
    ?? source.txBps
    ?? source.uploadBps
    ?? source.sentBps;
  const latencyMs = source.latencyMs ?? source.pingMs ?? source.rttMs;
  const packetLossPercent = source.packetLossPercent ?? source.lossPercent ?? source.packetLoss;
  const gatewayLatencyMs = source.gatewayLatencyMs ?? source.gatewayPingMs ?? source.lanLatencyMs ?? source.localLatencyMs;
  const gatewayPacketLossPercent = source.gatewayPacketLossPercent ?? source.gatewayLossPercent ?? source.lanPacketLossPercent ?? source.localPacketLossPercent;
  const dnsLatencyMs = source.dnsLatencyMs ?? source.dnsLookupMs ?? source.dnsMs;
  const centralLatencyMs = source.centralLatencyMs ?? source.centralPingMs;
  const jitterMs = source.jitterMs ?? undefined;
  const linkSpeedMbps = source.linkSpeedMbps ?? source.speedMbps ?? source.interfaceSpeedMbps;
  const linkUtilizationPercent = source.linkUtilizationPercent ?? source.interfaceUtilizationPercent;
  const rxErrorsPerSecond = source.rxErrorsPerSecond ?? source.receiveErrorsPerSecond ?? source.rxErrorRate;
  const txErrorsPerSecond = source.txErrorsPerSecond ?? source.transmitErrorsPerSecond ?? source.txErrorRate;
  const rxDroppedPerSecond = source.rxDroppedPerSecond ?? source.receiveDroppedPerSecond ?? source.rxDropRate;
  const txDroppedPerSecond = source.txDroppedPerSecond ?? source.transmitDroppedPerSecond ?? source.txDropRate;
  const normalized = { collectedAt };
  if (Number(source.sampleSeconds) > 0) normalized.sampleSeconds = Number(source.sampleSeconds);
  if (typeof source.dnsOk === "boolean") normalized.dnsOk = source.dnsOk;
  const interfaceName = source.interface || source.interfaceName || source.nic || source.adapter;
  const target = source.target || source.probeTarget || source.host;
  if (interfaceName) normalized.interface = String(interfaceName).slice(0, 80);
  if (target) normalized.target = String(target).slice(0, 120);
  if (Number.isFinite(Number(rxBytesPerSecond))) normalized.rxBytesPerSecond = Number(rxBytesPerSecond);
  if (Number.isFinite(Number(txBytesPerSecond))) normalized.txBytesPerSecond = Number(txBytesPerSecond);
  if (Number.isFinite(Number(latencyMs))) normalized.latencyMs = Number(latencyMs);
  if (Number.isFinite(Number(packetLossPercent))) normalized.packetLossPercent = Number(packetLossPercent);
  if (Number.isFinite(Number(gatewayLatencyMs))) normalized.gatewayLatencyMs = Number(gatewayLatencyMs);
  if (Number.isFinite(Number(gatewayPacketLossPercent))) normalized.gatewayPacketLossPercent = Number(gatewayPacketLossPercent);
  if (Number.isFinite(Number(dnsLatencyMs))) normalized.dnsLatencyMs = Number(dnsLatencyMs);
  if (Number.isFinite(Number(centralLatencyMs))) normalized.centralLatencyMs = Number(centralLatencyMs);
  if (Number.isFinite(Number(jitterMs))) normalized.jitterMs = Number(jitterMs);
  if (Number.isFinite(Number(linkSpeedMbps))) normalized.linkSpeedMbps = Number(linkSpeedMbps);
  if (Number.isFinite(Number(linkUtilizationPercent))) normalized.linkUtilizationPercent = Number(linkUtilizationPercent);
  if (Number.isFinite(Number(rxErrorsPerSecond))) normalized.rxErrorsPerSecond = Number(rxErrorsPerSecond);
  if (Number.isFinite(Number(txErrorsPerSecond))) normalized.txErrorsPerSecond = Number(txErrorsPerSecond);
  if (Number.isFinite(Number(rxDroppedPerSecond))) normalized.rxDroppedPerSecond = Number(rxDroppedPerSecond);
  if (Number.isFinite(Number(txDroppedPerSecond))) normalized.txDroppedPerSecond = Number(txDroppedPerSecond);
  if (typeof source.gatewayReachable === "boolean") normalized.gatewayReachable = source.gatewayReachable;
  if (typeof source.internetReachable === "boolean") normalized.internetReachable = source.internetReachable;
  return Object.keys(normalized).some((key) => !["collectedAt", "interface", "target", "sampleSeconds", "dnsOk"].includes(key))
    ? normalized
    : null;
}

function incomingMetrics(payload = {}, previousMetrics = {}) {
  const metrics = payload.metrics && typeof payload.metrics === "object" ? payload.metrics : {};
  const systemMetrics = payload.systemMetrics && typeof payload.systemMetrics === "object" ? payload.systemMetrics : {};
  const next = {
    ...metrics,
    ...(Object.keys(systemMetrics).length ? { systemMetrics } : {})
  };
  const row = latestSystemMetricRow(payload, next);
  if (row) {
    const previousSystem = previousMetrics.systemMetrics && typeof previousMetrics.systemMetrics === "object" ? previousMetrics.systemMetrics : {};
    const previousSeries = Array.isArray(previousSystem.series) ? previousSystem.series : [];
    next.systemMetrics = {
      ...previousSystem,
      ...(next.systemMetrics || {}),
      latest: row,
      series: [...previousSeries, row].slice(-maxMetricSeries)
    };
    next.hostUptimeSeconds = row.hostUptimeSeconds ?? next.hostUptimeSeconds ?? previousMetrics.hostUptimeSeconds;
    next.cpuPercent = row.cpuPercent ?? next.cpuPercent ?? previousMetrics.cpuPercent;
    next.memoryPercent = row.memoryPercent ?? next.memoryPercent ?? previousMetrics.memoryPercent;
    next.diskUsedPercent = row.diskUsedPercent ?? next.diskUsedPercent ?? previousMetrics.diskUsedPercent;
    next.diskTotalBytes = row.diskTotalBytes ?? next.diskTotalBytes ?? previousMetrics.diskTotalBytes;
    next.diskUsedBytes = row.diskUsedBytes ?? next.diskUsedBytes ?? previousMetrics.diskUsedBytes;
    next.diskFreeBytes = row.diskFreeBytes ?? next.diskFreeBytes ?? previousMetrics.diskFreeBytes;
    next.temperatureCelsius = row.temperatureCelsius ?? next.temperatureCelsius ?? previousMetrics.temperatureCelsius;
  }
  const networkRow = latestNetworkMetricRow(payload, next);
  if (networkRow) {
    const previousNetwork = previousMetrics.network && typeof previousMetrics.network === "object" ? previousMetrics.network : {};
    const previousNetworkSeries = Array.isArray(previousNetwork.series) ? previousNetwork.series : [];
    next.network = {
      ...previousNetwork,
      ...(next.network || {}),
      latest: networkRow,
      series: [...previousNetworkSeries, networkRow].slice(-maxMetricSeries)
    };
  }
  return next;
}

function isIndexAlert(alert) {
  const text = `${alert.code || ""} ${alert.title || ""} ${alert.message || ""} ${alert.details?.kind || ""}`.toLowerCase();
  return text.includes("indice") || text.includes("index");
}

function indexHealthIsHealthy(database = {}) {
  const health = database.indexHealth;
  if (!health) return false;
  const severity = String(health.severity || health.status || "").toUpperCase();
  if (severity === "OK" || severity === "INFO") return true;
  const inactive = Number(health.inactiveIndexes ?? health.inactive ?? health.disabledIndexes ?? 0);
  const missing = Number(health.missingIndexes ?? health.withoutIndexes ?? health.semIndice ?? 0);
  const active = Number(health.activeIndexes ?? health.active ?? 0);
  const total = Number(health.totalIndexes ?? health.total ?? 0);
  return total > 0 && active > 0 && inactive === 0 && missing === 0;
}

function resolveIndexAlertsIfHealthy(db, installation) {
  if (!indexHealthIsHealthy(installation.database)) return;
  db.alerts.forEach((alert) => {
    if (alert.installationId !== installation.installationId || alert.status !== "open") return;
    if (!isIndexAlert(alert)) return;
    alert.status = "resolved";
    alert.resolvedAt = nowIso();
  });
}

function databaseTransactionGapInfo(database = {}) {
  const health = database.transactionHealth || database.indexHealth?.transactionHealth || {};
  const gapFromPayload = database.transactionGap?.gap ?? database.indexHealth?.transactionGap?.gap ?? database.gap ?? null;
  const oldest = Number(health.oldestTransaction ?? database.oldestTransaction ?? database.indexHealth?.oldestTransaction);
  const next = Number(health.nextTransaction ?? database.nextTransaction ?? database.indexHealth?.nextTransaction);
  const gap = Number.isFinite(Number(gapFromPayload))
    ? Number(gapFromPayload)
    : Number.isFinite(oldest) && Number.isFinite(next)
      ? Math.max(0, next - oldest)
      : null;
  const critical = Number(database.transactionGap?.criticalThreshold ?? database.indexHealth?.transactionGap?.criticalThreshold ?? 1000000);
  const warning = Number(database.transactionGap?.warningThreshold ?? database.indexHealth?.transactionGap?.warningThreshold ?? 500000);
  return { gap, critical, warning };
}

function databaseProblem(database = {}) {
  const status = String(database.status || database.state || database.healthStatus || "").toLowerCase();
  const error = database.error || database.lastError || database.connectionError || database.health?.error || "";
  if (database.ok === false) return error || "banco informado com falha";
  if (error) return String(error);
  if (["error", "erro", "offline", "unavailable", "failed", "falha", "failure"].includes(status)) {
    return `status ${status}`;
  }
  const transaction = databaseTransactionGapInfo(database);
  if (Number.isFinite(Number(transaction.gap)) && transaction.gap >= transaction.critical) {
    return `gap transacional Firebird critico: ${Math.round(transaction.gap).toLocaleString("pt-BR")}`;
  }
  if (Number.isFinite(Number(transaction.gap)) && transaction.gap >= transaction.warning) {
    return `gap transacional Firebird em atencao: ${Math.round(transaction.gap).toLocaleString("pt-BR")}`;
  }
  return "";
}

function databaseProblemSeverity(database = {}) {
  const status = String(database.status || database.state || database.healthStatus || "").toLowerCase();
  const error = database.error || database.lastError || database.connectionError || database.health?.error || "";
  if (database.ok === false || error || ["error", "erro", "offline", "unavailable", "failed", "falha", "failure"].includes(status)) {
    return "critical";
  }
  const transaction = databaseTransactionGapInfo(database);
  if (Number.isFinite(Number(transaction.gap)) && transaction.gap >= transaction.critical) return "critical";
  if (Number.isFinite(Number(transaction.gap)) && transaction.gap >= transaction.warning) return "warning";
  return "warning";
}

function databaseAlertCode(database = {}) {
  const key = databaseIdentity(database) || "sem-alias";
  return `database.unhealthy.${key.replace(/[^a-z0-9_-]+/g, "_").slice(0, 80)}`;
}

function databaseAlertTitle(database = {}) {
  const alias = database.databaseAlias || database.alias || database.id || "";
  const name = database.databaseName || database.name || "Banco Firebird";
  return alias && alias !== name ? `Banco ${alias} com problema` : `${name} com problema`;
}

function databaseAlertDetails(database = {}) {
  const transactionHealth = database.transactionHealth || database.indexHealth?.transactionHealth || null;
  const transactionGap = database.transactionGap || database.indexHealth?.transactionGap || null;
  return {
    kind: "database",
    databaseAlias: database.databaseAlias || database.alias || database.id || "",
    databaseName: database.databaseName || database.name || "",
    engine: database.engine || "Firebird",
    pathRole: database.pathRole || "",
    transactionHealth,
    transactionGap,
    oldestTransaction: transactionHealth?.oldestTransaction ?? database.oldestTransaction ?? database.indexHealth?.oldestTransaction ?? null,
    oldestActive: transactionHealth?.oldestActive ?? database.oldestActive ?? database.indexHealth?.oldestActive ?? null,
    oldestSnapshot: transactionHealth?.oldestSnapshot ?? database.oldestSnapshot ?? database.indexHealth?.oldestSnapshot ?? null,
    nextTransaction: transactionHealth?.nextTransaction ?? database.nextTransaction ?? database.indexHealth?.nextTransaction ?? null,
    sweepInterval: transactionHealth?.sweepInterval ?? database.sweepInterval ?? database.indexHealth?.sweepInterval ?? null,
    gap: transactionGap?.gap ?? database.gap ?? database.indexHealth?.transactionGap?.gap ?? null,
    activeGap: transactionGap?.activeGap ?? database.activeGap ?? database.indexHealth?.transactionGap?.activeGap ?? null,
    snapshotGap: transactionGap?.snapshotGap ?? database.snapshotGap ?? database.indexHealth?.transactionGap?.snapshotGap ?? null,
    warningThreshold: transactionGap?.warningThreshold ?? database.warningThreshold ?? database.indexHealth?.transactionGap?.warningThreshold ?? null,
    criticalThreshold: transactionGap?.criticalThreshold ?? database.criticalThreshold ?? database.indexHealth?.transactionGap?.criticalThreshold ?? null
  };
}

function isDatabaseHealthAlert(alert = {}) {
  return alert.details?.kind === "database" || String(alert.code || "").startsWith("database.unhealthy.");
}

function syncDatabaseHealthAlerts(db, installation) {
  const databases = Array.isArray(installation.database?.databases) && installation.database.databases.length
    ? installation.database.databases
    : [installation.database].filter(Boolean);
  const activeCodes = new Set();

  databases.forEach((database) => {
    const problem = databaseProblem(database);
    const code = databaseAlertCode(database);
    if (!problem) return;
    activeCodes.add(code);
    const existing = db.alerts.find((alert) => alert.installationId === installation.installationId && alert.status === "open" && alert.code === code);
    const details = databaseAlertDetails(database);
    if (existing) {
      existing.title = databaseAlertTitle(database);
      existing.message = problem;
      existing.severity = databaseProblemSeverity(database);
      existing.details = details;
      existing.updatedAt = nowIso();
      return;
    }
    db.alerts.push({
      id: randomUUID(),
      installationId: installation.installationId,
      clientId: installation.clientId,
      title: databaseAlertTitle(database),
      message: problem,
      code,
      severity: databaseProblemSeverity(database),
      status: "open",
      details,
      openedAt: nowIso(),
      resolvedAt: null
    });
  });

  db.alerts.forEach((alert) => {
    if (alert.installationId !== installation.installationId || alert.status !== "open") return;
    if (!isDatabaseHealthAlert(alert)) return;
    if (activeCodes.has(alert.code)) return;
    alert.status = "resolved";
    alert.resolvedAt = nowIso();
  });
  if (activeCodes.size > 0) {
    installation.status = "warning";
  }
}

function findInstallationByRequest(db, payload, request) {
  const token = request.headers["x-installation-token"];
  const installationId = payload.installationId;

  const installation = db.installations.find((item) => {
    return (token && item.token === token) || (installationId && item.installationId === installationId);
  });

  if (!installation) {
    throw httpError(404, "Instalacao TronSoftOS nao encontrada. Envie primeiro /api/tronsoftos/identify.");
  }

  return installation;
}

function addEvent(db, type, installation, payload) {
  const event = {
    id: randomUUID(),
    installationId: installation.installationId,
    type,
    payload,
    receivedAt: nowIso()
  };
  db.events.push(event);
  return event;
}

function heartbeatAlertCode(alert = {}) {
  const explicit = String(alert.code || alert.type || "").trim();
  if (explicit) return explicit;
  const fallback = toSlug(`${alert.title || ""} ${alert.message || ""}`) || "tronsoftos-alert";
  return fallback.toUpperCase().slice(0, 96);
}

// When the problem began on the client; a delayed delivery must not look like a new problem.
function alertStartedAt(alert = {}) {
  const now = nowIso();
  const started = new Date(alert.startedAt || alert.details?.alert?.createdAt || NaN);
  return Number.isFinite(started.getTime()) && started < new Date(now) ? started.toISOString() : now;
}

function earlierAlertStart(existing, startedAt) {
  return existing.openedAt && new Date(existing.openedAt) <= new Date(startedAt) ? existing.openedAt : startedAt;
}

function upsertHeartbeatAlerts(db, installation, alerts = []) {
  if (!Array.isArray(alerts)) return;
  const normalizedAlerts = alerts
    .map((alert) => ({
      code: heartbeatAlertCode(alert),
      title: String(alert.title || alert.code || alert.type || "Alerta TronSoftOS").trim(),
      message: String(alert.message || "").trim(),
      severity: normalizeSeverity(alert.severity || "info"),
      source: alert.source || "TronSoftOS",
      startedAt: alertStartedAt(alert),
      details: alert.details || {}
    }))
    .filter((alert) => alert.code || alert.title || alert.message);
  const activeCodes = new Set(normalizedAlerts.map((alert) => alert.code).filter(Boolean));

  db.alerts.forEach((alert) => {
    if (alert.installationId !== installation.installationId || alert.status !== "open") return;
    if (alert.code && activeCodes.has(alert.code)) return;
    // Opened and closed by syncDatabaseHealthAlerts; closing here would reopen a new one on every heartbeat.
    if (isDatabaseHealthAlert(alert)) return;
    alert.status = "resolved";
    alert.resolvedAt = nowIso();
    alert.updatedAt = nowIso();
  });

  normalizedAlerts.forEach((incoming) => {
    const existing = db.alerts.find((alert) => {
      return alert.installationId === installation.installationId
        && alert.status === "open"
        && alert.code === incoming.code;
    });
    if (existing) {
      existing.title = incoming.title || existing.title;
      existing.message = incoming.message || existing.message;
      existing.severity = incoming.severity;
      existing.source = incoming.source;
      existing.openedAt = earlierAlertStart(existing, incoming.startedAt);
      existing.details = incoming.details;
      existing.updatedAt = nowIso();
    } else {
      db.alerts.push({
        id: randomUUID(),
        installationId: installation.installationId,
        clientId: installation.clientId,
        title: incoming.title,
        message: incoming.message,
        code: incoming.code,
        severity: incoming.severity,
        status: "open",
        source: incoming.source,
        details: incoming.details,
        openedAt: incoming.startedAt,
        updatedAt: nowIso(),
        resolvedAt: null
      });
    }
    if (incoming.severity === "critical" || incoming.severity === "warning") {
      installation.status = "warning";
    }
  });
}

function publicPairingToken(token) {
  return {
    id: token.id,
    clientId: token.clientId,
    token: token.token,
    status: token.status,
    installationId: token.installationId || null,
    createdAt: token.createdAt,
    usedAt: token.usedAt || null,
    revokedAt: token.revokedAt || null
  };
}

function publicClient(db, client) {
  return {
    ...client,
    reseller: db.resellers.find((reseller) => reseller.id === client.resellerId) || null,
    pairingTokens: db.pairingTokens.filter((token) => token.clientId === client.id).map(publicPairingToken)
  };
}

function publicInstallation(db, installation) {
  const client = db.clients.find((item) => item.id === installation.clientId);
  const reseller = db.resellers.find((item) => item.id === client?.resellerId);
  const status = effectiveInstallationStatus(installation);
  const googleDriveCredential = [...(db.oauthCredentials || [])]
    .reverse()
    .find((credential) => credential.provider === "google"
      && credential.installationId === installation.installationId
      && credential.status === "connected");

  return {
    id: installation.id,
    installationId: installation.installationId,
    name: installation.name,
    status,
    lastSeenAt: installation.lastSeenAt,
    tronsoftos: installation.tronsoftos,
    database: installation.database,
    host: installation.host,
    cluster: installation.cluster || {},
    services: installation.services || {},
    cloudflare: installation.cloudflare || null,
    backups: normalizeBackups(installation.backups || {}),
    googleDrive: googleDriveCredential ? {
      accountEmail: googleDriveCredential.accountEmail || "",
      connectedAt: googleDriveCredential.connectedAt || null,
      updatedAt: googleDriveCredential.updatedAt || null
    } : null,
    metrics: installation.metrics || {},
    client,
    reseller
  };
}

function centralPublicUrl(request) {
  return (process.env.CENTRAL_PUBLIC_URL || `${String(request.headers["x-forwarded-proto"] || "http")}://${request.headers.host}`).replace(/\/+$/, "");
}

function googleOAuthConfig(request) {
  return {
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || "",
    redirectUri: process.env.GOOGLE_OAUTH_REDIRECT_URI || `${centralPublicUrl(request)}/api/oauth/google/callback`
  };
}

function requireGoogleOAuthConfig(request) {
  const config = googleOAuthConfig(request);
  if (!config.clientId || !config.clientSecret) {
    throw httpError(503, "0auth Google Drive nao configurado na Central.");
  }
  return config;
}

function findInstallationByToken(db, request) {
  const token = request.headers["x-installation-token"];
  if (!token) {
    throw httpError(401, "Token da instalacao ausente.");
  }
  const installation = db.installations.find((item) => item.token === token);
  if (!installation) {
    throw httpError(404, "Instalacao TronSoftOS nao encontrada.");
  }
  return installation;
}

function latestOAuthCredential(db, installation, provider = "google") {
  return [...db.oauthCredentials]
    .reverse()
    .find((credential) => credential.installationId === installation.installationId && credential.provider === provider && credential.status === "connected") || null;
}

function googleDriveRcloneConfig({ remote = "gdrive", clientId, clientSecret, token }) {
  return [
    `[${remote}]`,
    "type = drive",
    "scope = drive",
    `client_id = ${clientId}`,
    `client_secret = ${clientSecret}`,
    `token = ${JSON.stringify(token)}`
  ].join("\n") + "\n";
}

function publicOAuthStatus(db, installation, request) {
  const credential = latestOAuthCredential(db, installation);
  const config = googleOAuthConfig(request);
  return {
    installationId: installation.installationId,
    provider: "google",
    purpose: "database_backup_drive",
    configured: Boolean(config.clientId && config.clientSecret),
    connected: Boolean(credential),
    accountEmail: credential?.accountEmail || "",
    account: credential ? {
      provider: "google",
      accountEmail: credential.accountEmail || "",
      remote: credential.remote || "gdrive",
      path: credential.path || "tronsoftos/backups"
    } : null,
    scopes: credential?.scopes || [],
    connectedAt: credential?.connectedAt || null,
    updatedAt: credential?.updatedAt || null
  };
}

async function exchangeGoogleCode(config, code) {
  const body = new URLSearchParams({
    code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    grant_type: "authorization_code"
  });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw httpError(502, payload.error_description || payload.error || "Falha ao trocar codigo Google.");
  }
  return payload;
}

async function refreshGoogleToken(credential, request) {
  const config = requireGoogleOAuthConfig(request);
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: credential.refreshToken,
    grant_type: "refresh_token"
  });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw httpError(502, payload.error_description || payload.error || "Falha ao renovar token Google.");
  }
  return payload;
}

async function fetchGoogleUserInfo(accessToken) {
  const response = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  if (!response.ok) return {};
  return response.json().catch(() => ({}));
}

function dashboard(db) {
  const activeClientIds = new Set(db.clients.filter((client) => client.status !== "inactive").map((client) => client.id));
  const activeInstallations = db.installations.filter((installation) => activeClientIds.has(installation.clientId));
  const activeInstallationIds = new Set(activeInstallations.map((installation) => installation.installationId));
  const criticalAlerts = db.alerts.filter((alert) => activeInstallationIds.has(alert.installationId) && alert.status === "open" && alert.severity === "critical").length;
  const online = activeInstallations.filter((installation) => effectiveInstallationStatus(installation) === "online").length;
  const warning = activeInstallations.filter((installation) => effectiveInstallationStatus(installation) === "warning").length;
  const offline = activeInstallations.filter((installation) => effectiveInstallationStatus(installation) === "offline").length;

  return {
    resellers: db.resellers.length,
    clients: activeClientIds.size,
    installations: activeInstallations.length,
    online,
    warning,
    offline,
    criticalAlerts,
    updatedAt: nowIso()
  };
}

async function handleLogin(request, response) {
  const payload = await readJson(request);
  const email = requireText(payload.email, "email").toLowerCase();
  const password = requireText(payload.password, "password");
  const db = await readDbWithBootstrap();
  const ip = requestIp(request);
  const attempt = currentLoginAttempt(db, email, ip);
  assertLoginNotLocked(attempt);
  const user = db.users.find((item) => item.email.toLowerCase() === email && item.status === "active");
  if (!user || !verifyPassword(password, user.passwordHash)) {
    recordLoginFailure(attempt);
    addAuditLog(db, request, "auth.login_failed", { email, failures: attempt.failures, lockedUntil: attempt.lockedUntil }, null);
    await writeDb(db);
    throw httpError(401, "Usuario ou senha invalidos.");
  }
  clearLoginAttempt(db, attempt);
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + sessionMaxAgeSeconds * 1000).toISOString();
  db.sessions.push({ token, userId: user.id, expiresAt, createdAt: nowIso() });
  addAuditLog(db, request, "auth.login_success", { email }, user);
  await writeDb(db);
  response.setHeader("set-cookie", sessionCookieHeader(request, token));
  sendJson(response, 200, { user: publicUser(user) });
}

async function handleLogout(request, response) {
  const db = await readDbWithBootstrap();
  const user = sessionUser(db, request);
  const token = parseCookies(request)[sessionCookie];
  db.sessions = db.sessions.filter((session) => session.token !== token);
  addAuditLog(db, request, "auth.logout", {}, user);
  await writeDb(db);
  response.setHeader("set-cookie", sessionCookieHeader(request, "", 0));
  sendJson(response, 200, { ok: true });
}

async function handleMe(request, response) {
  const db = await readDbWithBootstrap();
  const user = sessionUser(db, request);
  if (!user) {
    sendJson(response, 401, { error: "UNAUTHORIZED" });
    return;
  }
  sendJson(response, 200, { user: publicUser(user) });
}

async function handleIdentify(request, response) {
  const payload = await readJson(request);
  const db = await readDb();
  const reseller = findOrCreateReseller(db, payload.reseller);
  const client = findOrCreateClient(db, reseller, payload.customer);
  const installation = upsertInstallation(db, client, payload);
  addEvent(db, "identify", installation, payload);
  await writeDb(db);

  sendJson(response, 201, {
    installationId: installation.installationId,
    installationToken: installation.token,
    clientId: client.id,
    resellerId: reseller.id,
    status: installation.status
  });
}

async function handleCreateClient(request, response) {
  const payload = await readJson(request);
  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  requirePermission(user, permissions.manageClients, "Sem permissao para cadastrar clientes.");
  const requestedResellerId = String(payload.resellerId || "").trim();
  let reseller = requestedResellerId
    ? db.resellers.find((item) => item.id === requestedResellerId)
    : null;
  if (!reseller && user.role === resellerRole) {
    reseller = db.resellers.find((item) => item.id === user.resellerId);
  }
  if (!reseller && payload.reseller?.directTronsoft) {
    requirePermission(user, permissions.manageResellers, "Sem permissao para cadastrar revendas.");
    reseller = findOrCreateReseller(db, directTronsoftResellerPayload());
  }
  if (!reseller && payload.reseller) {
    const normalizedDocument = normalizeDocument(payload.reseller.document, "reseller.document");
    reseller = db.resellers.find((item) => {
      return (normalizedDocument && item.document === normalizedDocument)
        || item.name.toLowerCase() === requireText(payload.reseller.name, "reseller.name").toLowerCase();
    }) || null;
    if (!reseller) {
      requirePermission(user, permissions.manageResellers, "Sem permissao para cadastrar revendas.");
      reseller = findOrCreateReseller(db, payload.reseller);
    }
  }
  if (!reseller) {
    throw httpError(400, "Revenda do usuario nao encontrada.");
  }
  if (!userCanAccessReseller(user, reseller.id)) {
    throw httpError(403, "Revenda fora do escopo do usuario.");
  }
  const client = findOrCreateClient(db, reseller, payload.customer);
  const token = {
    id: randomUUID(),
    clientId: client.id,
    token: generatePairingToken(),
    status: "active",
    createdAt: nowIso(),
    usedAt: null,
    revokedAt: null,
    installationId: null
  };

  db.pairingTokens.push(token);
  addAuditLog(db, request, "client.create_token", { clientId: client.id, resellerId: reseller.id, tokenId: token.id }, user);
  await writeDb(db);

  sendJson(response, 201, {
    reseller,
    client,
    pairingToken: publicPairingToken(token)
  });
}

async function handleUpdateClient(request, response, clientId) {
  const payload = await readJson(request);
  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  requirePermission(user, permissions.manageClients, "Sem permissao para editar clientes.");
  const client = requireClientAccess(db, user, clientId);

  const name = requireText(payload.name, "name");
  const document = normalizeDocument(payload.document, "document");
  let targetResellerId = client.resellerId;
  if (payload.resellerId !== undefined) {
    targetResellerId = requireText(payload.resellerId, "resellerId");
    if (!db.resellers.some((reseller) => reseller.id === targetResellerId)) {
      throw httpError(400, "Revenda informada nao encontrada.");
    }
    if (!userCanAccessReseller(user, targetResellerId)) {
      throw httpError(403, "Revenda fora do escopo do usuario.");
    }
  }
  if (document) {
    const duplicated = db.clients.find((item) => {
      return item.id !== client.id
        && item.resellerId === targetResellerId
        && String(item.document || "").trim().toLowerCase() === document.toLowerCase();
    });
    if (duplicated) {
      throw httpError(409, "Ja existe cliente com este documento nesta revenda.");
    }
  }

  client.name = name;
  client.document = document;
  client.resellerId = targetResellerId;
  client.key = clientKey({ name, document });
  client.updatedAt = nowIso();

  addAuditLog(db, request, "client.update", { clientId: client.id, resellerId: targetResellerId }, user);
  await writeDb(db);
  sendJson(response, 200, {
    client: publicClient(db, client)
  });
}

async function handleSetClientStatus(request, response, clientId) {
  const payload = await readJson(request);
  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  requirePermission(user, permissions.manageClients, "Sem permissao para alterar clientes.");
  const client = requireClientAccess(db, user, clientId);
  const status = String(payload.status || "").trim().toLowerCase();
  if (!["active", "inactive"].includes(status)) {
    throw httpError(400, "Status de cliente invalido.");
  }
  client.status = status;
  client.updatedAt = nowIso();
  addAuditLog(db, request, "client.status", { clientId: client.id, status }, user);
  await writeDb(db);
  sendJson(response, 200, {
    client: publicClient(db, client)
  });
}

async function handleResetClientToken(request, response, clientId) {
  const payload = await readJson(request);
  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  requirePermission(user, permissions.generateTokens, "Sem permissao para gerar tokens.");
  const client = requireClientAccess(db, user, clientId);
  const replacementInstallationId = resetTarget(db, client.id, payload.installationId);
  const now = nowIso();
  db.pairingTokens
    .filter((token) => token.clientId === client.id && token.status === "active"
      && (!replacementInstallationId || token.installationId === replacementInstallationId
        || token.replacementInstallationId === replacementInstallationId || !token.installationId))
    .forEach((token) => {
      token.status = "revoked";
      token.revokedAt = token.revokedAt || now;
    });
  const token = {
    id: randomUUID(),
    clientId: client.id,
    token: generatePairingToken(),
    status: "active",
    createdAt: now,
    usedAt: null,
    revokedAt: null,
    installationId: null
  };
  token.replacementInstallationId = replacementInstallationId;
  db.pairingTokens.push(token);
  client.status = "active";
  client.updatedAt = now;
  addAuditLog(db, request, "client.token_reset", { clientId: client.id, tokenId: token.id }, user);
  await writeDb(db);
  sendJson(response, 201, {
    client: publicClient(db, client),
    pairingToken: publicPairingToken(token)
  });
}

async function handleDeleteClient(request, response, clientId) {
  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  requireTronsoft(user);
  const client = requireClientAccess(db, user, clientId);
  assertClientCanBeDeleted(db, client.id);
  const installationIds = new Set(db.installations
    .filter((installation) => installation.clientId === client.id)
    .map((installation) => installation.installationId));
  db.clients = db.clients.filter((item) => item.id !== client.id);
  db.installations = db.installations.filter((installation) => installation.clientId !== client.id);
  db.pairingTokens = db.pairingTokens.filter((token) => token.clientId !== client.id);
  db.alerts = db.alerts.filter((alert) => !installationIds.has(alert.installationId));
  db.events = db.events.filter((event) => !installationIds.has(event.installationId));
  db.oauthCredentials = db.oauthCredentials.filter((credential) => !installationIds.has(credential.installationId));
  db.oauthStates = db.oauthStates.filter((state) => !installationIds.has(state.installationId));
  db.oauthEvents = db.oauthEvents.filter((event) => !installationIds.has(event.installationId));
  addAuditLog(db, request, "client.delete", { clientId: client.id, installationIds: [...installationIds] }, user);
  await writeDb(db);
  sendJson(response, 200, { ok: true });
}

async function handleUnpairInstallation(request, response, installationId) {
  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  requirePermission(user, permissions.generateTokens, "Sem permissao para desvincular ambientes.");
  const installation = requireInstallationAccess(db, user, installationId);
  const now = nowIso();
  db.pairingTokens
    .filter((token) => token.installationId === installation.installationId)
    .forEach((token) => {
      token.status = "revoked";
      token.revokedAt = token.revokedAt || now;
    });
  db.installations = db.installations.filter((item) => item.installationId !== installation.installationId);
  db.alerts = db.alerts.filter((alert) => alert.installationId !== installation.installationId);
  db.events = db.events.filter((event) => event.installationId !== installation.installationId);
  db.oauthCredentials = db.oauthCredentials.filter((credential) => credential.installationId !== installation.installationId);
  db.oauthStates = db.oauthStates.filter((state) => state.installationId !== installation.installationId);
  db.oauthEvents = db.oauthEvents.filter((event) => event.installationId !== installation.installationId);
  const client = db.clients.find((item) => item.id === installation.clientId);
  if (client) client.updatedAt = now;
  addAuditLog(db, request, "installation.unpair", { installationId: installation.installationId, clientId: installation.clientId }, user);
  await writeDb(db);
  sendJson(response, 200, {
    ok: true,
    client: client ? publicClient(db, client) : null
  });
}

async function handleCreateReseller(request, response) {
  const payload = await readJson(request);
  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  requirePermission(user, permissions.manageResellers, "Sem permissao para cadastrar revendas.");
  const resellerPayload = payload.reseller || payload;
  const reseller = findOrCreateReseller(db, resellerPayload);
  if (!reseller.document) {
    throw httpError(400, "Campo obrigatorio ausente: document.");
  }
  addAuditLog(db, request, "reseller.upsert", { resellerId: reseller.id, document: reseller.document }, user);
  await writeDb(db);
  sendJson(response, 201, {
    reseller: publicReseller(reseller, db)
  });
}

async function handleOAuthStatus(request, response) {
  const db = await readDb();
  const installation = findInstallationByToken(db, request);
  sendJson(response, 200, publicOAuthStatus(db, installation, request));
}

async function handleOAuthReset(request, response) {
  const db = await readDb();
  const installation = findInstallationByToken(db, request);
  const now = nowIso();
  let revoked = 0;
  for (const credential of db.oauthCredentials || []) {
    if (credential.provider === "google"
      && credential.installationId === installation.installationId
      && credential.status === "connected") {
      credential.status = "revoked";
      credential.revokedAt = credential.revokedAt || now;
      credential.updatedAt = now;
      revoked += 1;
    }
  }
  for (const state of db.oauthStates || []) {
    if (state.provider === "google"
      && state.installationId === installation.installationId
      && state.status === "pending") {
      state.status = "revoked";
      state.revokedAt = state.revokedAt || now;
    }
  }
  db.oauthEvents.push({ id: randomUUID(), type: "google_reset", installationId: installation.installationId, revoked, createdAt: now });
  addAuditLog(db, request, "oauth.google_reset", { installationId: installation.installationId, revoked }, null);
  await writeDb(db);
  sendJson(response, 200, {
    ok: true,
    revoked,
    ...publicOAuthStatus(db, installation, request)
  });
}

async function handleOAuthStart(request, response) {
  const config = requireGoogleOAuthConfig(request);
  const payload = await readJson(request);
  const db = await readDb();
  const installation = findInstallationByToken(db, request);
  const state = randomUUID();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const authState = {
    id: randomUUID(),
    state,
    provider: "google",
    installationId: installation.installationId,
    clientId: installation.clientId,
    status: "pending",
    requestedBy: payload.requestedBy || "tronsoftos",
    remote: String(payload.remote || "gdrive").trim() || "gdrive",
    path: String(payload.path || "tronsoftos/backups").trim() || "tronsoftos/backups",
    createdAt: nowIso(),
    expiresAt
  };
  db.oauthStates.push(authState);
  db.oauthEvents.push({ id: randomUUID(), type: "google_start", installationId: installation.installationId, createdAt: nowIso() });
  addAuditLog(db, request, "oauth.google_start", { installationId: installation.installationId, clientId: installation.clientId }, null);
  await writeDb(db);

  const authorizationUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authorizationUrl.searchParams.set("client_id", config.clientId);
  authorizationUrl.searchParams.set("redirect_uri", config.redirectUri);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("scope", googleDriveScope);
  authorizationUrl.searchParams.set("access_type", "offline");
  authorizationUrl.searchParams.set("prompt", "consent");
  authorizationUrl.searchParams.set("state", state);

  sendJson(response, 201, {
    provider: "google",
    purpose: "database_backup_drive",
    authUrl: authorizationUrl.toString(),
    authorizationUrl: authorizationUrl.toString(),
    state,
    expiresAt
  });
}

async function handleOAuthCallback(request, response, url) {
  const error = url.searchParams.get("error");
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const snapshot = await readDb();
  const oauthState = snapshot.oauthStates.find((item) => item.state === state && item.provider === "google");

  if (error) {
    throw httpError(400, `Google recusou autorizacao: ${error}`);
  }
  if (!oauthState || oauthState.status !== "pending" || new Date(oauthState.expiresAt).getTime() < Date.now()) {
    throw httpError(400, "Solicitacao 0auth invalida ou expirada.");
  }
  if (!code) {
    throw httpError(400, "Codigo Google ausente.");
  }

  const tokenPayload = await exchangeGoogleCode(requireGoogleOAuthConfig(request), code);
  const userInfo = await fetchGoogleUserInfo(tokenPayload.access_token);
  await runDbMutation("oauth-google-callback", async () => {
    const db = await readDb();
    const currentState = db.oauthStates.find((item) => item.state === state && item.provider === "google");
    if (!currentState || currentState.status !== "pending" || new Date(currentState.expiresAt).getTime() < Date.now()) {
      throw httpError(409, "Solicitacao 0auth ja concluida, revogada ou expirada.");
    }
    const installation = db.installations.find((item) => item.installationId === currentState.installationId);
    if (!installation) throw httpError(404, "Instalacao TronSoftOS nao encontrada.");
    const existing = latestOAuthCredential(db, installation);
    const credential = existing || {
      id: randomUUID(),
      provider: "google",
      purpose: "database_backup_drive",
      installationId: installation.installationId,
      clientId: installation.clientId,
      createdAt: nowIso()
    };

    credential.status = "connected";
    credential.accountEmail = userInfo.email || "";
    credential.scopes = String(tokenPayload.scope || googleDriveScope).split(/\s+/).filter(Boolean);
    credential.accessToken = tokenPayload.access_token;
    credential.refreshToken = tokenPayload.refresh_token || credential.refreshToken;
    credential.tokenType = tokenPayload.token_type || "Bearer";
    credential.remote = currentState.remote || credential.remote || "gdrive";
    credential.path = currentState.path || credential.path || "tronsoftos/backups";
    credential.expiresAt = new Date(Date.now() + Number(tokenPayload.expires_in || 3600) * 1000).toISOString();
    credential.connectedAt = credential.connectedAt || nowIso();
    credential.updatedAt = nowIso();

    if (!existing) db.oauthCredentials.push(credential);
    currentState.status = "completed";
    currentState.completedAt = nowIso();
    db.oauthEvents.push({ id: randomUUID(), type: "google_connected", installationId: installation.installationId, accountEmail: credential.accountEmail, createdAt: nowIso() });
    addAuditLog(db, request, "oauth.google_connected", { installationId: installation.installationId, accountEmail: credential.accountEmail }, null);
    await writeDb(db);
  });

  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>0auth concluido</title><body style="font-family:Arial;padding:32px"><h1>Google Drive conectado</h1><p>Conta autorizada para backups do TronSoftOS.</p><p>Voce ja pode fechar esta janela.</p></body></html>`);
}

async function handleOAuthAccessToken(request, response) {
  const snapshot = await readDb();
  const installation = findInstallationByToken(snapshot, request);
  let credential = latestOAuthCredential(snapshot, installation);
  if (!credential) {
    throw httpError(404, "Google Drive ainda nao conectado para esta instalacao.");
  }

  if (new Date(credential.expiresAt).getTime() < Date.now() + 60 * 1000) {
    const refreshed = await refreshGoogleToken(credential, request);
    credential = await runDbMutation("oauth-google-token-refresh", async () => {
      const db = await readDb();
      const currentInstallation = findInstallationByToken(db, request);
      const currentCredential = latestOAuthCredential(db, currentInstallation);
      if (!currentCredential) throw httpError(404, "Google Drive ainda nao conectado para esta instalacao.");
      currentCredential.accessToken = refreshed.access_token;
      currentCredential.expiresAt = new Date(Date.now() + Number(refreshed.expires_in || 3600) * 1000).toISOString();
      currentCredential.scopes = String(refreshed.scope || currentCredential.scopes.join(" ")).split(/\s+/).filter(Boolean);
      currentCredential.updatedAt = nowIso();
      await writeDb(db);
      return { ...currentCredential };
    });
  }

  const token = {
    access_token: credential.accessToken,
    refresh_token: credential.refreshToken,
    token_type: credential.tokenType || "Bearer",
    expiry: credential.expiresAt
  };

  sendJson(response, 200, {
    connected: true,
    provider: "google",
    tokenType: credential.tokenType || "Bearer",
    accessToken: credential.accessToken,
    expiresAt: credential.expiresAt,
    scopes: credential.scopes || [],
    account: {
      provider: "google",
      accountEmail: credential.accountEmail || "",
      remote: credential.remote || "gdrive",
      path: credential.path || "tronsoftos/backups"
    },
    token,
    rclone: {
      remote: credential.remote || "gdrive",
      path: credential.path || "tronsoftos/backups",
      configContent: googleDriveRcloneConfig({
        remote: credential.remote || "gdrive",
        clientId: googleOAuthConfig(request).clientId,
        clientSecret: googleOAuthConfig(request).clientSecret,
        token
      })
    }
  });
}

async function handleCreateUser(request, response) {
  const payload = await readJson(request);
  const db = await readDbWithBootstrap();
  const currentUser = requireUser(db, request);
  requirePermission(currentUser, permissions.manageUsers, "Sem permissao para cadastrar usuarios.");
  const allowedRoles = new Set([resellerRole, tronsoftUserRole, tronsoftRole]);
  const role = allowedRoles.has(payload.role) ? payload.role : resellerRole;
  if (role === tronsoftRole && currentUser.role !== tronsoftRole) {
    throw httpError(403, "Apenas administrador TronSoft pode criar outro administrador.");
  }
  const resellerId = role === resellerRole ? requireText(payload.resellerId, "resellerId") : null;
  if (resellerId && !db.resellers.some((reseller) => reseller.id === resellerId)) {
    throw httpError(400, "Revenda nao encontrada.");
  }
  const allowedResellers = sanitizeAllowedResellerIds(payload.allowedResellerIds, db);
  if (resellerId && !allowedResellers.includes(resellerId)) {
    allowedResellers.push(resellerId);
  }
  const userAllowedResellers = allowedResellerIds(currentUser);
  if (currentUser.role !== tronsoftRole && !hasPermission(currentUser, permissions.viewAllClients)) {
    const outsideScope = allowedResellers.length === 0 || allowedResellers.some((id) => !userAllowedResellers.includes(id));
    if (outsideScope) {
      throw httpError(403, "Revenda fora do escopo do usuario.");
    }
  }
  const email = requireText(payload.email, "email").toLowerCase();
  if (db.users.some((user) => user.email.toLowerCase() === email)) {
    throw httpError(409, "Usuario ja cadastrado.");
  }
  const providedPassword = payload.password?.trim();
  const password = providedPassword || generateTemporaryPassword();
  const requestedPermissions = sanitizePermissions(payload.permissions);
  if (currentUser.role !== tronsoftRole) {
    const currentPermissions = new Set(userPermissions(currentUser));
    const forbiddenPermission = requestedPermissions.find((permission) => !currentPermissions.has(permission));
    if (forbiddenPermission) {
      throw httpError(403, "Nao e permitido conceder permissao fora do seu proprio perfil.");
    }
  }
  const user = {
    id: randomUUID(),
    name: requireText(payload.name, "name"),
    email,
    passwordHash: hashPassword(password),
    role,
    resellerId,
    allowedResellerIds: role === tronsoftRole ? [] : allowedResellers,
    permissions: role === tronsoftRole ? [] : requestedPermissions,
    status: "active",
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  db.users.push(user);
  if (resellerId) {
    const reseller = db.resellers.find((item) => item.id === resellerId);
    if (reseller && role === resellerRole && !reseller.accessEmail) {
      reseller.accessEmail = email;
      reseller.updatedAt = nowIso();
    }
  }
  addAuditLog(db, request, "user.create", { userId: user.id, role, resellerId, allowedResellerIds: user.allowedResellerIds, permissions: user.permissions }, currentUser);
  await writeDb(db);
  sendJson(response, 201, {
    user: publicUser(user),
    temporaryPassword: providedPassword ? null : password,
    email: payload.sendEmail ? userPasswordEmail(user, password) : null
  });
}

async function handleChangeOwnPassword(request, response) {
  const payload = await readJson(request);
  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  const currentPassword = requireText(payload.currentPassword, "currentPassword");
  const newPassword = requireText(payload.newPassword, "newPassword");
  if (!verifyPassword(currentPassword, user.passwordHash)) {
    throw httpError(401, "Senha atual invalida.");
  }
  if (newPassword.length < 6) {
    throw httpError(400, "A nova senha deve ter pelo menos 6 caracteres.");
  }
  user.passwordHash = hashPassword(newPassword);
  user.updatedAt = nowIso();
  db.sessions = db.sessions.filter((session) => session.userId !== user.id || session.token === parseCookies(request)[sessionCookie]);
  addAuditLog(db, request, "user.password_change_own", { userId: user.id }, user);
  await writeDb(db);
  sendJson(response, 200, { ok: true, user: publicUser(user) });
}

async function handleSetUserPassword(request, response, userId) {
  const payload = await readJson(request);
  const db = await readDbWithBootstrap();
  const currentUser = requireUser(db, request);
  requirePermission(currentUser, permissions.manageUsers, "Sem permissao para alterar usuarios.");
  const user = db.users.find((item) => item.id === userId);
  if (!user) throw httpError(404, "Usuario nao encontrado.");
  if (user.role === tronsoftRole && currentUser.role !== tronsoftRole) {
    throw httpError(403, "Apenas administrador TronSoft pode alterar outro administrador.");
  }
  const providedPassword = payload.password?.trim();
  const password = providedPassword || generateTemporaryPassword();
  if (password.length < 6) {
    throw httpError(400, "A nova senha deve ter pelo menos 6 caracteres.");
  }
  user.passwordHash = hashPassword(password);
  user.status = "active";
  user.updatedAt = nowIso();
  db.sessions = db.sessions.filter((session) => session.userId !== user.id);
  addAuditLog(db, request, "user.password_set", { userId: user.id }, currentUser);
  await writeDb(db);
  sendJson(response, 200, {
    ok: true,
    user: publicUser(user),
    temporaryPassword: providedPassword ? null : password,
    email: payload.sendEmail ? userPasswordEmail(user, password) : null
  });
}

async function handlePairTronsoftos(request, response) {
  const payload = await readJson(request);
  const pairingToken = requireText(payload.pairingToken, "pairingToken");
  const db = await readDb();
  const token = db.pairingTokens.find((item) => item.token === pairingToken);

  if (!token || token.status !== "active") {
    throw httpError(401, "Token da Central invalido ou inativo.");
  }

  const client = db.clients.find((item) => item.id === token.clientId);
  if (!client) {
    throw httpError(404, "Cliente vinculado ao token nao encontrado.");
  }
  if (client.status === "inactive") {
    throw httpError(403, "Cliente inativo na Central.");
  }

  if (token.installationId && token.installationId !== payload.installationId?.trim()) {
    throw httpError(409, "Token ja utilizado em outro ambiente. Resete o token do ambiente correto.");
  }
  if (token.replacementInstallationId && !token.usedAt) {
    const previousInstallationId = token.replacementInstallationId;
    rebindInstallation(db, client.id, token.replacementInstallationId, payload.installationId, randomUUID());
    token.replacementInstallationId = payload.installationId.trim();
    addAuditLog(db, request, "installation.rebind", { clientId: client.id, previousInstallationId, installationId: token.replacementInstallationId }, null);
  }
  const installation = upsertInstallationForClient(db, client, payload);
  token.usedAt = token.usedAt || nowIso();
  token.installationId = installation.installationId;
  addEvent(db, "pair", installation, { ...payload, pairingToken: "***" });
  await writeDb(db);

  sendJson(response, 200, {
    ok: true,
    installationId: installation.installationId,
    installationToken: installation.token,
    clientId: client.id,
    status: installation.status,
    message: "TronSoftOS vinculado com sucesso."
  });
}

async function handleHeartbeat(request, response) {
  const payload = await readJson(request);
  const db = await readDb();
  const installation = findInstallationByRequest(db, payload, request);

  installation.status = normalizeStatus(payload.status || "online");
  installation.tronsoftos = { ...installation.tronsoftos, ...payload.tronsoftos };
  installation.database = {
    ...normalizeDatabasePayload({ ...(installation.database || {}), ...(payload.database || {}) }, installation.database),
    databases: normalizeDatabasesPayload(payload.database?.databases || payload.databases, installation.database?.databases)
  };
  appendDatabaseHistory(installation);
  appendIndexAuditHistory(installation);
  appendDatabasesHistory(installation);
  resolveIndexAlertsIfHealthy(db, installation);
  syncDatabaseHealthAlerts(db, installation);
  installation.host = normalizedHostPayload(payload, installation);
  installation.cluster = { ...(installation.cluster || {}), ...(payload.cluster || {}) };
  installation.services = normalizeServiceInventory(payload, installation.services || {});
  installation.cloudflare = normalizeCloudflare(payload.cloudflare, installation.cloudflare);
  installation.backups = normalizeBackups({ ...(installation.backups || {}), ...(payload.backups || {}) });
  installation.metrics = incomingMetrics(payload, installation.metrics || {});
  installation.lastSeenAt = nowIso();
  installation.updatedAt = nowIso();

  upsertHeartbeatAlerts(db, installation, payload.alerts);

  addEvent(db, "heartbeat", installation, payload);
  const receivedMetrics = installation.metrics;
  await writeDb(db);
  try {
    await metricsHistory.record(installation.installationId, receivedMetrics);
    const peer = peerMetrics(payload.cluster);
    if (peer) await metricsHistory.record(`${installation.installationId}#peer`, peer);
  } catch (error) {
    console.error(`Historico de metricas nao gravado: ${error.message}`);
  }

  sendJson(response, 200, {
    ok: true,
    installationId: installation.installationId,
    status: installation.status,
    lastSeenAt: installation.lastSeenAt
  });
}

async function handleAlert(request, response) {
  const payload = await readJson(request);
  const db = await readDb();
  const installation = findInstallationByRequest(db, payload, request);
  const title = requireText(payload.title, "title");
  const severity = normalizeSeverity(payload.severity || "info");
  const code = payload.code || "";
  const existing = code
    ? db.alerts.find((item) => item.installationId === installation.installationId && item.status === "open" && item.code === code)
    : null;

  if (existing) {
    existing.title = title;
    existing.message = payload.message || "";
    existing.severity = severity;
    existing.openedAt = earlierAlertStart(existing, alertStartedAt(payload));
    existing.details = payload.details || {};
    existing.updatedAt = nowIso();
    addEvent(db, "alert_update", installation, payload);
    if (severity === "critical") {
      installation.status = "warning";
      installation.updatedAt = nowIso();
    }
    await writeDb(db);
    sendJson(response, 200, existing);
    return;
  }

  const alert = {
    id: randomUUID(),
    installationId: installation.installationId,
    clientId: installation.clientId,
    title,
    message: payload.message || "",
    code,
    severity,
    status: "open",
    details: payload.details || {},
    openedAt: alertStartedAt(payload),
    resolvedAt: null
  };

  db.alerts.push(alert);
  addEvent(db, "alert", installation, payload);

  if (severity === "critical") {
    installation.status = "warning";
    installation.updatedAt = nowIso();
  }

  await writeDb(db);
  sendJson(response, 201, alert);
}

async function handleApi(request, response, pathname) {
  const url = new URL(request.url || "/", `http://${request.headers.host}`);

  if (request.method === "OPTIONS") {
    sendJson(response, 204, {});
    return;
  }

  if (request.method === "GET" && pathname === "/health") {
    sendJson(response, 200, { ok: true, service: "central-tronsoftos", runtime: { node: process.version }, storage: storageInfo(), checkedAt: nowIso() });
    return;
  }

  if (request.method === "GET" && pathname === "/api/oauth/google/callback") {
    await handleOAuthCallback(request, response, url);
    return;
  }

  if (request.method === "POST" && pathname === "/api/auth/login") {
    await handleLogin(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/auth/logout") {
    await handleLogout(request, response);
    return;
  }

  if (request.method === "GET" && pathname === "/api/auth/me") {
    await handleMe(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/account/password") {
    await handleChangeOwnPassword(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/tronsoftos/identify") {
    await handleIdentify(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/tronsoftos/pair") {
    await handlePairTronsoftos(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/admin/clients") {
    await handleCreateClient(request, response);
    return;
  }

  const clientUpdateMatch = pathname.match(/^\/api\/clients\/([^/]+)$/);
  if (request.method === "PATCH" && clientUpdateMatch) {
    await handleUpdateClient(request, response, clientUpdateMatch[1]);
    return;
  }

  const clientStatusMatch = pathname.match(/^\/api\/clients\/([^/]+)\/status$/);
  if (request.method === "POST" && clientStatusMatch) {
    await handleSetClientStatus(request, response, clientStatusMatch[1]);
    return;
  }

  const clientTokenMatch = pathname.match(/^\/api\/clients\/([^/]+)\/token$/);
  if (request.method === "POST" && clientTokenMatch) {
    await handleResetClientToken(request, response, clientTokenMatch[1]);
    return;
  }

  const clientDeleteMatch = pathname.match(/^\/api\/clients\/([^/]+)$/);
  if (request.method === "DELETE" && clientDeleteMatch) {
    await handleDeleteClient(request, response, clientDeleteMatch[1]);
    return;
  }

  const installationUnpairMatch = pathname.match(/^\/api\/installations\/([^/]+)\/unpair$/);
  if (request.method === "POST" && installationUnpairMatch) {
    await handleUnpairInstallation(request, response, installationUnpairMatch[1]);
    return;
  }

  if (request.method === "POST" && pathname === "/api/admin/resellers") {
    await handleCreateReseller(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/admin/users") {
    await handleCreateUser(request, response);
    return;
  }

  const userPasswordMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/password$/);
  if (request.method === "POST" && userPasswordMatch) {
    await handleSetUserPassword(request, response, userPasswordMatch[1]);
    return;
  }

  if (request.method === "POST" && pathname === "/api/tronsoftos/heartbeat") {
    await handleHeartbeat(request, response);
    return;
  }

  if (request.method === "POST" && ["/api/tronsoftos/alerts", "/api/tronsoftos/notifications"].includes(pathname)) {
    await handleAlert(request, response);
    return;
  }

  if (request.method === "GET" && pathname === "/api/tronsoftos/oauth/google/status") {
    await handleOAuthStatus(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/tronsoftos/oauth/google/start") {
    await handleOAuthStart(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/tronsoftos/oauth/google/reset") {
    await handleOAuthReset(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/api/tronsoftos/oauth/google/token") {
    await handleOAuthAccessToken(request, response);
    return;
  }

  const db = await readDbWithBootstrap();
  const user = requireUser(db, request);
  const resellerId = userCanAccessReseller(user, url.searchParams.get("resellerId") || "")
    ? url.searchParams.get("resellerId") || ""
    : "";

  if (pathname === "/api/downloads" && request.method === "GET") {
    sendJson(response, 200, await downloads.list());
    return;
  }
  if (pathname === "/api/downloads" && request.method === "POST") {
    requireTronsoft(user);
    if (request.headers["content-type"] !== "application/octet-stream") throw httpError(415, "Envie o arquivo como application/octet-stream.");
    const item = await downloads.publish(request, Object.fromEntries(url.searchParams));
    sendJson(response, 201, item);
    return;
  }
  const downloadMatch = pathname.match(/^\/api\/downloads\/([^/]+)$/);
  if (downloadMatch && request.method === "DELETE") {
    requireTronsoft(user);
    await downloads.remove(downloadMatch[1]);
    sendJson(response, 200, { ok: true });
    return;
  }
  if (downloadMatch && request.method === "GET") {
    const { metadata, path, size } = await downloads.get(downloadMatch[1]);
    const stream = createReadStream(path);
    stream.on("error", () => response.destroy());
    response.on("close", () => stream.destroy());
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": size,
      "content-disposition": `attachment; filename="${metadata.filename}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store"
    });
    stream.pipe(response);
    return;
  }

  if (request.method === "GET" && pathname === "/api/dashboard") {
    const visibleClients = scopedClients(db, user, resellerId);
    const installations = scopedInstallations(db, user, resellerId);
    const alerts = scopedAlerts(db, user, resellerId);
    const visibleResellerIds = new Set(visibleClients.map((client) => client.resellerId));
    const resellers = db.resellers.filter((reseller) => visibleResellerIds.has(reseller.id));
    sendJson(response, 200, dashboard({ ...db, resellers, clients: visibleClients, installations, alerts }));
    return;
  }

  if (request.method === "GET" && pathname === "/api/resellers") {
    const resellers = hasPermission(user, permissions.viewAllClients) && allowedResellerIds(user).length === 0
      ? db.resellers
      : db.resellers.filter((reseller) => allowedResellerIds(user).includes(reseller.id));
    sendJson(response, 200, resellers.map((reseller) => publicReseller(reseller, db)));
    return;
  }

  if (request.method === "GET" && pathname === "/api/users") {
    requirePermission(user, permissions.manageUsers, "Acesso restrito a usuarios.");
    if (user.role === tronsoftRole) {
      sendJson(response, 200, db.users.map(publicUser));
      return;
    }
    const scope = new Set(allowedResellerIds(user));
    sendJson(response, 200, db.users.filter((item) => {
      if (item.id === user.id) return true;
      if (item.role === tronsoftRole) return false;
      const itemScope = allowedResellerIds(item);
      return itemScope.some((id) => scope.has(id));
    }).map(publicUser));
    return;
  }

  if (request.method === "GET" && pathname === "/api/oauth/google/summary") {
    requirePermission(user, permissions.manageOAuth, "Sem permissao para consultar 0auth.");
    const installations = scopedInstallations(db, user, resellerId);
    const installationIds = new Set(installations.map((installation) => installation.installationId));
    const credentials = db.oauthCredentials.filter((credential) => {
      return credential.provider === "google" && installationIds.has(credential.installationId);
    });
    const config = googleOAuthConfig(request);
    sendJson(response, 200, {
      provider: "google",
      purpose: "database_backup_drive",
      configured: Boolean(config.clientId && config.clientSecret),
      redirectUri: config.redirectUri,
      connected: credentials.filter((credential) => credential.status === "connected").length,
      installations: installations.length,
      accounts: credentials
        .filter((credential) => credential.status === "connected")
        .map((credential) => ({
          installationId: credential.installationId,
          accountEmail: credential.accountEmail || "",
          connectedAt: credential.connectedAt,
          updatedAt: credential.updatedAt
        }))
    });
    return;
  }

  if (request.method === "POST" && pathname === "/api/maintenance/update") {
    requirePermission(user, permissions.maintenance, "Sem permissao para manutencao.");
    addAuditLog(db, request, "maintenance.update_start", {}, user);
    await writeDb(db);
    sendJson(response, 202, {
      ok: true,
      job: startMaintenanceUpdateJob()
    });
    return;
  }

  if (request.method === "POST" && pathname === "/api/maintenance/backup") {
    requirePermission(user, permissions.maintenance, "Sem permissao para manutencao.");
    addAuditLog(db, request, "maintenance.backup_start", {}, user);
    await writeDb(db);
    sendJson(response, 202, {
      ok: true,
      job: startMaintenanceBackupJob()
    });
    return;
  }

  if (request.method === "GET" && pathname === "/api/maintenance/backup/status") {
    requirePermission(user, permissions.maintenance, "Sem permissao para manutencao.");
    sendJson(response, 200, await backupStatus());
    return;
  }

  if (request.method === "GET" && pathname === "/api/maintenance/backup/download") {
    requirePermission(user, permissions.maintenance, "Sem permissao para manutencao.");
    await downloadLatestBackup(response);
    return;
  }

  const maintenanceJobMatch = pathname.match(/^\/api\/maintenance\/jobs\/([^/]+)$/);
  if (request.method === "GET" && maintenanceJobMatch) {
    requirePermission(user, permissions.maintenance, "Sem permissao para manutencao.");
    const job = maintenanceJobs.get(maintenanceJobMatch[1]);
    if (!job) throw httpError(404, "Execucao de manutencao nao encontrada.");
    sendJson(response, 200, publicMaintenanceJob(job));
    return;
  }

  if (request.method === "GET" && pathname === "/api/clients") {
    sendJson(response, 200, scopedClients(db, user, resellerId).map((client) => publicClient(db, client)));
    return;
  }

  if (request.method === "GET" && pathname === "/api/metrics-history") {
    const query = new URL(request.url, "http://localhost").searchParams;
    const range = query.get("range") || "7d";
    if (!Object.hasOwn(historyRanges, range)) throw httpError(400, "Periodo invalido.");
    const installation = scopedInstallations(db, user, resellerId).find((item) => item.installationId === query.get("installationId"));
    if (!installation) throw httpError(404, "Ambiente nao encontrado.");
    const peer = query.get("node") === "peer";
    const metrics = (peer ? peerMetrics(installation.cluster) : installation.metrics) || {};
    sendJson(response, 200, {
      ...await metricsHistory.view(`${installation.installationId}${peer ? "#peer" : ""}`, range),
      latest: metricSample(metrics)?.values || {}
    });
    return;
  }

  if (request.method === "GET" && pathname === "/api/installations") {
    sendJson(response, 200, scopedInstallations(db, user, resellerId).map((installation) => publicInstallation(db, installation)));
    return;
  }

  if (request.method === "GET" && pathname === "/api/alerts") {
    sendJson(response, 200, scopedAlerts(db, user, resellerId));
    return;
  }

  throw httpError(404, "Rota nao encontrada.");
}

async function serveStatic(request, response, pathname) {
  const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = normalize(join(prototypeDir, relativePath));

  if (!filePath.startsWith(prototypeDir)) {
    throw httpError(403, "Acesso negado.");
  }

  try {
    await stat(filePath);
  } catch {
    throw httpError(404, "Arquivo nao encontrado.");
  }

  const extension = extname(filePath);
  const noStore = extension === ".html" || relativePath === "index.html";
  response.writeHead(200, {
    "content-type": contentTypes[extension] || "application/octet-stream",
    "cache-control": noStore ? "no-store, max-age=0" : "no-cache, max-age=0, must-revalidate",
    "cdn-cache-control": "no-store",
    "cloudflare-cdn-cache-control": "no-store",
    "pragma": "no-cache",
    "expires": "0"
  });
  createReadStream(filePath).pipe(response);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", `http://${request.headers.host}`);

  try {
    if (url.pathname === "/health" || url.pathname.startsWith("/api/")) {
      const selfManagedMutation = (request.method === "POST" && url.pathname === "/api/tronsoftos/oauth/google/token")
        || url.pathname === "/api/downloads" || url.pathname.startsWith("/api/downloads/");
      const mutatesState = !selfManagedMutation && !["GET", "HEAD", "OPTIONS"].includes(request.method || "GET");
      if (mutatesState) {
        await runDbMutation(`${request.method || "UNKNOWN"} ${url.pathname}`, () => handleApi(request, response, url.pathname));
      } else {
        await handleApi(request, response, url.pathname);
      }
      return;
    }

    await serveStatic(request, response, decodeURIComponent(url.pathname));
  } catch (error) {
    const status = error.status || 500;
    const message = status >= 500 && process.env.NODE_ENV !== "development"
      ? "Erro interno."
      : redactSecrets(error.message || "Erro interno.");
    sendJson(response, error.status || 500, {
      error: message
    });
  }
});

server.listen(port, () => {
  console.log(`Central TronSoftOS rodando em http://localhost:${server.address().port}`);
});
