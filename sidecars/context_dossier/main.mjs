/**
 * Far Away Context Dossier — Read-Only Antigravity Sidecar Backend.
 *
 * Reads Antigravity conversation transcripts from:
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
 *   (fallback: transcript.jsonl)
 *
 * Strictly read-only: never writes files, never messages agents.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { extractStepDetail, parseTranscript, summarizeTranscriptFast } from './parser.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PARSER_VERSION = 'v1';

const STATIC_ASSETS = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

// ---------------------------------------------------------------------------
// Strict conversation ID validation & brain/ containment (mirrors swarm_board)
// ---------------------------------------------------------------------------

const ID_RE = /^[0-9a-f-]{8,}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V2_HINT_RE = /^[A-Za-z0-9_-]{1,255}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isQualifiedId(id) {
  if (typeof id !== 'string' || id.includes('..')) return false;
  const parts = id.split('/');
  if (parts[0] === 'v1' && parts.length === 4) {
    return V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V1_LEAF_RE.test(parts[3]);
  }
  if (parts[0] === 'v2' && parts.length === 5) {
    return (
      V1_REALM_RE.test(parts[1]) &&
      V1_ACTOR_RE.test(parts[2]) &&
      V2_HINT_RE.test(parts[3]) &&
      V1_LEAF_RE.test(parts[4])
    );
  }
  return false;
}

export function isValidId(id) {
  return typeof id === 'string' && !id.includes('..') && (ID_RE.test(id) || isQualifiedId(id));
}

const FS_META_TTL_MS = 2000;
const CONVERSATIONS_TTL_MS = 3000;
const IS_WIN = process.platform === 'win32';

const brainPrefixes = new Map(); // appData -> { prefix, at }
const safeBrainPaths = new Map(); // `${prefix}\0${targetPath}` -> { dev, ino, isFile, at }
const scopeCache = new Map(); // appData -> { at, scopes }

function lruSet(map, key, val, limit) {
  map.delete(key);
  map.set(key, val);
  if (map.size > limit) {
    map.delete(map.keys().next().value);
  }
}

function pathStartsWithPrefix(target, prefix) {
  return IS_WIN
    ? target.toLowerCase().startsWith(prefix.toLowerCase())
    : target.startsWith(prefix);
}

function brainPrefix(appData) {
  const now = Date.now();
  const hit = brainPrefixes.get(appData);
  if (hit && now - hit.at < FS_META_TTL_MS) return hit.prefix;
  try {
    const real = realpathSync(join(appData, 'brain'));
    const prefix = real.endsWith(sep) ? real : real + sep;
    lruSet(brainPrefixes, appData, { prefix, at: now }, 64);
    return prefix;
  } catch {
    brainPrefixes.delete(appData);
    return '';
  }
}

function withinBrain(appData, targetPath, fileOnly = false) {
  const prefix = appData && targetPath ? brainPrefix(appData) : '';
  if (!prefix) return false;
  const ck = `${prefix}\0${targetPath}`;
  let st;
  try {
    st = statSync(targetPath);
  } catch {
    safeBrainPaths.delete(ck);
    return false;
  }
  const isFile = st.isFile();
  if (fileOnly && !isFile) {
    safeBrainPaths.delete(ck);
    return false;
  }
  const now = Date.now();
  const hit = safeBrainPaths.get(ck);
  if (hit && hit.dev === st.dev && hit.ino === st.ino && now - hit.at < FS_META_TTL_MS) {
    lruSet(safeBrainPaths, ck, hit, 4096);
    return true;
  }
  try {
    const realTarget = realpathSync(targetPath);
    if (!pathStartsWithPrefix(realTarget, prefix)) {
      safeBrainPaths.delete(ck);
      return false;
    }
  } catch {
    safeBrainPaths.delete(ck);
    return false;
  }
  lruSet(safeBrainPaths, ck, { dev: st.dev, ino: st.ino, at: now }, 4096);
  return true;
}

function brainPath(appData, id, ...rel) {
  if (!appData || !isValidId(id)) return null;
  const root = resolvePath(appData, 'brain');
  const sub = resolvePath(root, ...id.split('/'));
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  return pathStartsWithPrefix(sub, rootPrefix) ? join(sub, ...rel) : null;
}

function safeReaddir(dirPath) {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function statOf(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// App data directory resolution (matches swarm_board/main.mjs)
// ---------------------------------------------------------------------------

function sidecarAppDataDir() {
  const raw = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (!raw) return null;
  if (raw.trim() !== raw || /[\0,;]/.test(raw) || !isAbsolute(raw)) return '';
  const rest = /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  return rest.includes(':') ? '' : resolvePath(raw);
}

let appDataCache = { key: '', at: 0, dirs: [] };

function resolveAppDataDirs() {
  const override = sidecarAppDataDir();
  if (override !== null) {
    return override && existsSync(join(override, 'brain')) ? [override] : [];
  }
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    if (existsSync(join(dataDir, 'brain'))) {
      return [resolvePath(dataDir)];
    }
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const root = join(homedir(), '.gemini');
  const primary = join(root, 'antigravity');
  const candidates = [];
  if (existsSync(join(primary, 'brain'))) {
    candidates.push(primary);
  }
  for (const name of safeReaddir(root).sort()) {
    const full = join(root, name);
    if (full !== primary && existsSync(join(full, 'brain'))) {
      candidates.push(full);
    }
  }
  return candidates;
}

function findAppDataDirs() {
  const now = Date.now();
  const key = `${process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || ''}\0${process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || ''}`;
  if (appDataCache.key === key && now - appDataCache.at < FS_META_TTL_MS) {
    return appDataCache.dirs;
  }
  const dirs = resolveAppDataDirs();
  if (dirs.length) {
    appDataCache = { key, at: now, dirs };
  }
  return dirs;
}

function listQualifiedScopes(appData) {
  const now = Date.now();
  const hit = scopeCache.get(appData);
  if (hit && now - hit.at < FS_META_TTL_MS) return hit.scopes;
  const scopes = [];
  for (const version of ['v1', 'v2']) {
    const versionDir = join(appData, 'brain', version);
    if (!withinBrain(appData, versionDir)) continue;
    for (const realm of safeReaddir(versionDir)) {
      const realmDir = join(versionDir, realm);
      if (!V1_REALM_RE.test(realm) || !withinBrain(appData, realmDir)) continue;
      for (const actor of safeReaddir(realmDir)) {
        const actorDir = join(realmDir, actor);
        if (actor.includes('..') || !V1_ACTOR_RE.test(actor) || !withinBrain(appData, actorDir)) continue;
        if (version === 'v1') {
          scopes.push({ prefix: `v1/${realm}/${actor}`, dir: actorDir });
          continue;
        }
        for (const hint of safeReaddir(actorDir)) {
          const dir = join(actorDir, hint);
          if (V2_HINT_RE.test(hint) && withinBrain(appData, dir)) {
            scopes.push({ prefix: `v2/${realm}/${actor}/${hint}`, dir });
          }
        }
      }
    }
  }
  if (scopes.length) lruSet(scopeCache, appData, { at: now, scopes }, 64);
  else scopeCache.delete(appData);
  return scopes;
}

function listQualifiedIds(appData, matchLeaf = null) {
  const out = [];
  for (const { prefix, dir } of listQualifiedScopes(appData)) {
    for (const leaf of matchLeaf ? [matchLeaf] : safeReaddir(dir)) {
      if (V1_LEAF_RE.test(leaf)) out.push(`${prefix}/${leaf}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Transcript location & caching (keyed by path + mtimeMs + size + ino)
// ---------------------------------------------------------------------------

function locateTranscriptAt(appData, id, preferFull = true) {
  const order = preferFull
    ? ['transcript_full.jsonl', 'transcript.jsonl']
    : ['transcript.jsonl', 'transcript_full.jsonl'];
  for (const sourceFile of order) {
    const filePath = brainPath(appData, id, '.system_generated', 'logs', sourceFile);
    if (filePath && withinBrain(appData, filePath, true)) {
      const st = statOf(filePath);
      if (st) {
        return { appData, id, filePath, sourceFile, stat: st };
      }
    }
  }
  return null;
}

function locateTranscript(conversationId, preferFull = true) {
  if (!isValidId(conversationId)) return null;
  const dirs = findAppDataDirs();
  for (const appData of dirs) {
    const hit = locateTranscriptAt(appData, conversationId, preferFull);
    if (hit) return hit;
  }
  if (!ID_RE.test(conversationId)) return null;
  for (const appData of dirs) {
    for (const qid of listQualifiedIds(appData, conversationId)) {
      const hit = locateTranscriptAt(appData, qid, preferFull);
      if (hit) return hit;
    }
  }
  return null;
}

const rawTextCache = new Map(); // filePath -> { key, text }
const parsedCache = new Map(); // filePath -> { key, etag, payload }
const fastSummaryCache = new Map(); // filePath -> { key, summary }
let conversationsListCache = { at: 0, limit: 0, list: [] };

function cacheKeyFor(filePath, st) {
  return `${st.mtimeMs}:${st.size}:${st.ino}`;
}

function computeEtag(filePath, st) {
  return createHash('sha256')
    .update(`${PARSER_VERSION}|${filePath}|${st.mtimeMs}|${st.size}|${st.ino}`)
    .digest('hex')
    .slice(0, 24);
}

function readTranscriptTextCached(filePath, st) {
  const key = cacheKeyFor(filePath, st);
  const hit = rawTextCache.get(filePath);
  if (hit && hit.key === key) {
    lruSet(rawTextCache, filePath, hit, 24);
    return hit.text;
  }
  let text = '';
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
  lruSet(rawTextCache, filePath, { key, text }, 24);
  return text;
}

function makeSafeMediaSizeResolver(appData) {
  return (fsPath) => {
    if (!fsPath || !withinBrain(appData, fsPath, true)) return -1;
    const st = statOf(fsPath);
    return st ? st.size : -1;
  };
}

function getContextSnapshot(conversationId, requestedEtag = '') {
  if (!isValidId(conversationId)) {
    return {
      conversationId: null,
      etag: 'invalid',
      unchanged: false,
      found: false,
      error: 'invalid_conversation_id',
    };
  }

  const loc = locateTranscript(conversationId, true);
  if (!loc) {
    if (requestedEtag === 'empty') {
      return { conversationId, etag: 'empty', unchanged: true, found: false };
    }
    return {
      conversationId,
      etag: 'empty',
      unchanged: false,
      found: false,
      title: '',
      summary: null,
      categories: [],
      turns: [],
      items: [],
      subagents: [],
    };
  }

  const etag = computeEtag(loc.filePath, loc.stat);
  if (requestedEtag && requestedEtag === etag) {
    return { conversationId, etag, unchanged: true };
  }

  const key = cacheKeyFor(loc.filePath, loc.stat);
  const hit = parsedCache.get(loc.filePath);
  if (hit && hit.key === key) {
    lruSet(parsedCache, loc.filePath, hit, 32);
    return {
      conversationId,
      etag: hit.etag,
      unchanged: false,
      found: true,
      ...hit.payload,
    };
  }

  const text = readTranscriptTextCached(loc.filePath, loc.stat);
  if (text === null) {
    return {
      conversationId,
      etag: 'error',
      unchanged: false,
      found: false,
      error: 'read_failed',
    };
  }

  const payload = parseTranscript(text, {
    conversationId,
    sourceFile: loc.sourceFile,
    fileMtimeMs: loc.stat.mtimeMs,
    resolveMediaSize: makeSafeMediaSizeResolver(loc.appData),
  });

  lruSet(parsedCache, loc.filePath, { key, etag, payload }, 32);
  return {
    conversationId,
    etag,
    unchanged: false,
    found: true,
    ...payload,
  };
}

function getStepDetail(conversationId, stepIndexRaw) {
  if (!isValidId(conversationId)) {
    return { found: false, error: 'invalid_conversation_id' };
  }
  const stepIndex = Number(stepIndexRaw);
  if (!Number.isInteger(stepIndex) || stepIndex < -1) {
    return { found: false, error: 'invalid_step_index' };
  }
  const loc = locateTranscript(conversationId, true);
  if (!loc) {
    return { found: false, conversationId, stepIndex, error: 'transcript_not_found' };
  }
  const text = readTranscriptTextCached(loc.filePath, loc.stat);
  if (text === null) {
    return { found: false, conversationId, stepIndex, error: 'read_failed' };
  }
  return {
    conversationId,
    ...extractStepDetail(text, stepIndex, {
      sourceFile: loc.sourceFile,
      resolveMediaSize: makeSafeMediaSizeResolver(loc.appData),
    }),
  };
}

function listRecentConversations(limit = 20) {
  const cappedLimit = Math.max(1, Math.min(50, Number(limit) || 20));
  const now = Date.now();
  if (
    now - conversationsListCache.at < CONVERSATIONS_TTL_MS &&
    conversationsListCache.limit >= cappedLimit
  ) {
    return conversationsListCache.list.slice(0, cappedLimit);
  }

  const seen = new Set();
  const candidates = [];

  for (const appData of findAppDataDirs()) {
    const brainRoot = join(appData, 'brain');
    const flatIds = safeReaddir(brainRoot).filter((id) => ID_RE.test(id));
    const allIds = [...flatIds, ...listQualifiedIds(appData)];

    for (const id of allIds) {
      if (seen.has(id)) continue;
      // Prefer compact transcript.jsonl for fast listing; fall back to full if compact absent.
      const loc = locateTranscriptAt(appData, id, false);
      if (!loc) continue;
      seen.add(id);
      candidates.push(loc);
    }
  }

  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const top = candidates.slice(0, Math.max(20, cappedLimit));

  const list = [];
  for (const loc of top) {
    const key = cacheKeyFor(loc.filePath, loc.stat);
    const hit = fastSummaryCache.get(loc.filePath);
    if (hit && hit.key === key) {
      lruSet(fastSummaryCache, loc.filePath, hit, 128);
      list.push(hit.summary);
      continue;
    }

    let text = '';
    try {
      text = readFileSync(loc.filePath, 'utf-8');
    } catch {
      continue;
    }

    const summary = summarizeTranscriptFast(text, {
      conversationId: loc.id,
      fileMtimeMs: loc.stat.mtimeMs,
    });
    lruSet(fastSummaryCache, loc.filePath, { key, summary }, 128);
    list.push(summary);
  }

  conversationsListCache = { at: now, limit: Math.max(20, cappedLimit), list };
  return list.slice(0, cappedLimit);
}

// ---------------------------------------------------------------------------
// Static file helper
// ---------------------------------------------------------------------------

function serveStaticFile(fileName, contentType) {
  const fullPath = join(__dirname, fileName);
  if (!existsSync(fullPath)) {
    return new Response(`Static asset not found: ${fileName}`, {
      status: 404,
      contentType: 'text/plain; charset=utf-8',
    });
  }
  try {
    const body = readFileSync(fullPath, 'utf-8');
    return new Response(body, {
      status: 200,
      contentType,
      headers: { 'Cache-Control': 'no-cache' },
    });
  } catch (err) {
    return new Response(`Failed to read ${fileName}: ${err.message}`, {
      status: 500,
      contentType: 'text/plain; charset=utf-8',
    });
  }
}

// ---------------------------------------------------------------------------
// SidecarApp HTTP Server
// ---------------------------------------------------------------------------

console.log(`[context_dossier] app data dirs: ${findAppDataDirs().join(', ') || '(none)'}`);

const app = new SidecarApp();

app.page('/', () => serveStaticFile('index.html', 'text/html; charset=utf-8'));

for (const [route, [fileName, contentType]] of Object.entries(STATIC_ASSETS)) {
  app.api(route, () => serveStaticFile(fileName, contentType), 'GET');
}

app.api(
  '/api/context',
  (data) => {
    const convId = String(data.conversationId || app.config.conversationId || '').trim();
    const etag = typeof data.etag === 'string' ? data.etag : '';
    return getContextSnapshot(convId, etag);
  },
  'GET',
);

app.api(
  '/api/step',
  (data) => {
    const convId = String(data.conversationId || app.config.conversationId || '').trim();
    return getStepDetail(convId, data.stepIndex);
  },
  'GET',
);

app.api(
  '/api/conversations',
  (data) => {
    const limit = data.limit != null ? Number(data.limit) : 20;
    return {
      conversations: listRecentConversations(limit),
      currentConversationId: app.config.conversationId || null,
    };
  },
  'GET',
);

const shutdown = () => {
  app.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

app.run();
