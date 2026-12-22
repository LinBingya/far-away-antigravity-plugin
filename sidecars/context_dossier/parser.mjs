/**
 * Antigravity transcript parser and exact turn-by-turn token calibrator
 * for the Far Away Context Dossier sidecar.
 *
 * Pure read-only analysis — performs no writes and no direct filesystem access
 * unless an optional sandbox-checked `resolveMediaSize` callback is supplied.
 */

import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CATEGORY_META = [
  { key: 'system', label: '系统与工具定义', en: 'System & Tools' },
  { key: 'compacted', label: '压缩历史摘要', en: 'Compacted Summary' },
  { key: 'user', label: '用户指令', en: 'User Prompts' },
  { key: 'media', label: '图片与媒体', en: 'Media & Images' },
  { key: 'files', label: '文件读写', en: 'Files & Code' },
  { key: 'commands', label: '终端命令', en: 'Commands & Tasks' },
  { key: 'tools_other', label: '其他工具与系统消息', en: 'Other Tools & System' },
  { key: 'assistant', label: '助手思考与回复', en: 'Assistant & Thinking' },
];

const FILE_TOOLS = new Set([
  'read_file',
  'edit_file',
  'write_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'find_by_name',
  'grep_search',
  'list_dir',
  'code_search',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const COMMAND_TOOLS = new Set([
  'run_command',
  'manage_task',
  'command_status',
  'send_command_input',
  'read_terminal',
]);

const SUBAGENT_CONV_RE = /"conversationId"\s*:\s*"([^"]+)"/;
const SYSTEM_MSG_TAG = '<SYSTEM_MESSAGE>';
const MESSAGE_ENVELOPE_RE = /^\[Message\]\s+(?:timestamp=\S+\s+)?sender=(\S+)\s+(?:priority=\S+\s+)?content=([\s\S]*)$/;
const CREATED_COMPLETED_RE = /^(?:Created At:\s*[^\r\n]+\r?\n)?(?:Completed At:\s*[^\r\n]+\r?\n)?/;
const MAX_STEP_DETAIL_BYTES = 256 * 1024;

// ---------------------------------------------------------------------------
// String / URI / formatting helpers
// ---------------------------------------------------------------------------

/**
 * Unquote values from Antigravity transcript tool_calls args.
 * In `transcript.jsonl`, string values are JSON-encoded strings (`"\"C:\\\\...\""`);
 * in `transcript_full.jsonl`, they are usually plain strings. Handles both cleanly.
 */
export function unquote(value) {
  if (value == null) return '';
  if (typeof value !== 'string') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  const s = value.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === 'string' ? parsed : String(parsed);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

export function oneLine(str, maxLen = 96) {
  const clean = String(str || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

export function stripStepTimestamps(content) {
  return String(content || '').replace(CREATED_COMPLETED_RE, '').trim();
}

export function stripUserTags(content) {
  return String(content || '')
    .replace(/^\s*<USER_REQUEST>\s*/i, '')
    .replace(/\s*<\/USER_REQUEST>\s*$/i, '')
    .trim();
}

export function stripSystemEnvelope(content) {
  let body = String(content || '').trim();
  const tagIdx = body.indexOf(SYSTEM_MSG_TAG);
  if (tagIdx >= 0) {
    body = body.slice(tagIdx + SYSTEM_MSG_TAG.length);
    const closeIdx = body.lastIndexOf('</SYSTEM_MESSAGE>');
    if (closeIdx >= 0) body = body.slice(0, closeIdx);
    body = body.trim();
  }
  const m = MESSAGE_ENVELOPE_RE.exec(body);
  if (m) {
    return { sender: m[1], body: m[2].trim() };
  }
  return { sender: '', body };
}

export function uriToFsPath(uri) {
  const raw = unquote(uri);
  if (!raw) return '';
  if (raw.startsWith('file://')) {
    try {
      return fileURLToPath(raw);
    } catch {
      // Fall through to manual stripping for non-standard file URIs.
      return decodeURIComponent(raw.replace(/^file:\/\/\/?/, ''));
    }
  }
  return raw;
}

export function fsPathToFileUri(fsPath) {
  const raw = unquote(fsPath);
  if (!raw) return null;
  if (raw.startsWith('file://')) return raw;
  // Windows absolute path: C:\... or C:/...
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    const normalized = raw.replace(/\\/g, '/');
    const drive = normalized.slice(0, 2);
    const rest = normalized
      .slice(2)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}${rest}`;
  }
  // POSIX absolute path
  if (raw.startsWith('/')) {
    try {
      return pathToFileURL(raw).href;
    } catch {
      return `file://${raw}`;
    }
  }
  return null;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Model metadata & context limit heuristics
// ---------------------------------------------------------------------------

export function inferContextLimit(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return 1_000_000;
  if (/(?:^|[-_])1m(?:$|[-_])/.test(m)) return 1_000_000;
  if (/gemini|neon|carbon|helium|hydrogen|flash|pro/.test(m)) return 1_000_000;
  if (/claude/.test(m)) return 200_000;
  if (/^(?:gpt-|o1|o3|o4)/.test(m)) return 200_000;
  return 1_000_000;
}

const EFFORT_LABELS = {
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  minimal: 'Minimal',
};

function capWord(w) {
  return w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : '';
}

export function formatModelLabel(model) {
  const raw = String(model || '').trim();
  if (!raw) return 'Unknown Model';

  const gemCodename = /^gemini-(?:\d+(?:\.\d+)?-)?(neon|carbon|helium|hydrogen)(?:-tiered)?(?:-(xhigh|high|medium|low|minimal))?$/i.exec(raw);
  if (gemCodename) {
    const family = capWord(gemCodename[1]);
    const effort = gemCodename[2] ? EFFORT_LABELS[gemCodename[2].toLowerCase()] || capWord(gemCodename[2]) : '';
    return effort ? `Gemini ${family} (${effort})` : `Gemini ${family}`;
  }

  const placeholder = /^MODEL_PLACEHOLDER_(.+)$/i.exec(raw);
  if (placeholder) return `Model ${placeholder[1]}`;

  if (/^gemini-/i.test(raw)) {
    return raw
      .split('-')
      .map((part) => (/^\d/.test(part) ? part : capWord(part)))
      .join(' ');
  }

  if (/^claude-/i.test(raw)) {
    return raw
      .split('-')
      .map((part) => (/^\d/.test(part) ? part : capWord(part)))
      .join(' ');
  }

  if (/^gpt-/i.test(raw)) {
    return 'GPT-' + raw.slice(4);
  }

  return raw;
}

// ---------------------------------------------------------------------------
// Token estimation & exact integer distribution
// ---------------------------------------------------------------------------

/**
 * Smart token estimator:
 * - CJK ideographs, punctuation, fullwidth, kana, hangul: ~0.74 tok/char
 * - ASCII / code / JSON: ~0.27 tok/char
 * - Other Unicode: ~0.50 tok/char
 */
export function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  let score = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      score += 0.27;
    } else if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      score += 0.74;
    } else {
      score += 0.5;
    }
  }
  return Math.max(1, Math.round(score));
}

export function estimateMediaTokens(mediaEntry, sizeBytes = -1) {
  const mime = String(mediaEntry?.mime_type || '').toLowerCase();
  if (mime.startsWith('image/')) {
    if (sizeBytes > 0) {
      return Math.round(768 + Math.min(768, Math.sqrt(sizeBytes / 1024) * 28));
    }
    return 768;
  }
  if (mime.startsWith('video/') || mime.startsWith('audio/')) {
    if (sizeBytes > 0) {
      return Math.round(1200 + Math.min(4000, Math.sqrt(sizeBytes / 1024) * 48));
    }
    return 1536;
  }
  if (sizeBytes > 0) {
    return Math.max(64, Math.min(20000, Math.round(sizeBytes * 0.3)));
  }
  return 512;
}

/**
 * Largest-remainder (Hamilton) integer apportionment.
 * Guarantees exact integer sum === `total` with 0 drift.
 */
export function distributeExact(weights, total) {
  const n = weights.length;
  if (n === 0) return [];
  const target = Math.max(0, Math.round(total));
  if (target === 0) return new Array(n).fill(0);

  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 1));
  let weightSum = 0;
  for (let i = 0; i < n; i++) weightSum += safeWeights[i];

  const floors = new Array(n);
  const remainders = new Array(n);
  let floorSum = 0;
  for (let i = 0; i < n; i++) {
    const exact = (safeWeights[i] / weightSum) * target;
    const fl = Math.floor(exact);
    floors[i] = fl;
    floorSum += fl;
    remainders[i] = { idx: i, frac: exact - fl, weight: safeWeights[i] };
  }

  const diff = target - floorSum;
  if (diff > 0) {
    remainders.sort((a, b) => (b.frac - a.frac) || (b.weight - a.weight) || (a.idx - b.idx));
    for (let k = 0; k < diff; k++) {
      floors[remainders[k].idx] += 1;
    }
  }
  return floors;
}

// ---------------------------------------------------------------------------
// Resilient JSONL parsing & step helpers
// ---------------------------------------------------------------------------

export function isUiOnlySystemMessage(step) {
  return (
    step.type === 'SYSTEM_MESSAGE' &&
    step.source === 'SYSTEM_SDK' &&
    step.status === 'DONE' &&
    !step.error &&
    (step.content === undefined || step.content === null || step.content === '') &&
    (!Array.isArray(step.media) || step.media.length === 0)
  );
}

export function parseJsonl(text) {
  const steps = [];
  let hasTornTrailingLine = false;
  if (typeof text !== 'string' || !text) {
    return { steps, hasTornTrailingLine };
  }

  const rawLines = text.split(/\r?\n/);
  let lastNonEmptyIdx = rawLines.length - 1;
  while (lastNonEmptyIdx >= 0 && !rawLines[lastNonEmptyIdx].trim()) {
    lastNonEmptyIdx--;
  }

  for (let i = 0; i <= lastNonEmptyIdx; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') {
        steps.push(obj);
      }
    } catch {
      if (i === lastNonEmptyIdx) {
        hasTornTrailingLine = true;
      }
    }
  }

  return { steps, hasTornTrailingLine };
}

function isCompletedPlanner(step) {
  return (
    step.type === 'PLANNER_RESPONSE' &&
    (step.input_tokens != null || step.cache_read_tokens != null)
  );
}

function isIncompletePlanner(step) {
  return (
    step.type === 'PLANNER_RESPONSE' &&
    step.input_tokens == null &&
    step.cache_read_tokens == null
  );
}

function categorizeTool(toolName) {
  if (FILE_TOOLS.has(toolName)) return 'files';
  if (COMMAND_TOOLS.has(toolName)) return 'commands';
  return 'tools_other';
}

function extractFilePathFromArgs(toolName, args) {
  if (!args || typeof args !== 'object') return null;
  const candidates = [
    args.Path,
    args.AbsolutePath,
    args.TargetFile,
    args.SearchPath,
    args.DirectoryPath,
    args.SearchDirectory,
    args.ScriptPath,
    args.path,
  ];
  for (const cand of candidates) {
    const val = unquote(cand);
    if (val && (/^[A-Za-z]:[\\/]/.test(val) || val.startsWith('/'))) {
      return val;
    }
  }
  return null;
}

function summarizeArgsBrief(args) {
  if (!args || typeof args !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(args)) {
    const u = oneLine(unquote(v), 48);
    if (u) parts.push(`${k}=${u}`);
    if (parts.length >= 2) break;
  }
  return parts.join(', ');
}

function extractThinkingHeading(thinking) {
  if (typeof thinking !== 'string' || !thinking) return '';
  const matches = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{2,96})\*\*\s*(?=\n|$)/g)];
  if (!matches.length) return '';
  return oneLine(matches[matches.length - 1][1], 64);
}

function hasRichMedia(step) {
  return (
    Array.isArray(step.media) &&
    step.media.some((m) => /^(image|video|audio)\//i.test(String(m?.mime_type || '')))
  );
}

function deriveTitle(steps, fallbackId = '') {
  for (const s of steps) {
    if (s.type === 'USER_INPUT' && typeof s.content === 'string' && s.content.trim()) {
      const cleaned = oneLine(stripUserTags(s.content), 70);
      if (cleaned) return cleaned;
    }
  }
  for (const s of steps) {
    if (s.type === 'SYSTEM_MESSAGE' && !isUiOnlySystemMessage(s) && typeof s.content === 'string') {
      const { body } = stripSystemEnvelope(s.content);
      const cleaned = oneLine(body, 70);
      if (cleaned) return cleaned;
    }
  }
  return fallbackId ? fallbackId.slice(0, 12) : '未命名对话';
}

// ---------------------------------------------------------------------------
// Step -> Context Item builder
// ---------------------------------------------------------------------------

function buildItemsForStep(step, {
  turnIndex,
  matchedToolCall,
  subagentRoleMap,
  resolveMediaSize,
}) {
  const stepIndex = Number.isInteger(step.step_index) ? step.step_index : 0;
  const createdAt = typeof step.created_at === 'string' ? step.created_at : null;

  if (step.type === 'USER_INPUT') {
    const out = [];
    const content = typeof step.content === 'string' ? step.content : '';
    const cleanedContent = stripUserTags(content);
    const mediaList = Array.isArray(step.media) ? step.media : [];

    if (cleanedContent || mediaList.length === 0) {
      const cleanPreview = oneLine(cleanedContent, 220);
      const firstLine = cleanedContent.split(/\r?\n/).find((l) => l.trim()) || cleanedContent;
      const title = oneLine(firstLine, 64) || '用户输入';
      const subtitle = mediaList.length > 0
        ? `User Prompt · ${mediaList.length} 个附件`
        : 'User Prompt';
      out.push({
        id: `step-${stepIndex}`,
        stepIndex,
        turnIndex,
        category: 'user',
        kind: 'user_input',
        toolName: null,
        title,
        subtitle,
        filePath: null,
        fileUri: null,
        tokens: 0,
        pct: 0,
        chars: content.length,
        cacheState: 'uncached',
        inWindow: false,
        compacted: false,
        pending: false,
        createdAt,
        preview: cleanPreview,
        _rawEst: Math.max(1, estimateTokens(content)),
      });
    }

    for (let mIdx = 0; mIdx < mediaList.length; mIdx++) {
      const m = mediaList[mIdx];
      const fsPath = uriToFsPath(m?.uri || '');
      const fileUri = fsPathToFileUri(fsPath || m?.uri || '');
      const mime = String(m?.mime_type || 'application/octet-stream');
      const sizeBytes = resolveMediaSize && fsPath ? resolveMediaSize(fsPath) : -1;
      const fileName = fsPath ? basename(fsPath) : `attachment-${mIdx + 1}`;
      const sizeStr = formatBytes(sizeBytes);
      const subtitle = sizeStr ? `${mime} · ${sizeStr}` : mime;
      const est = estimateMediaTokens(m, sizeBytes);

      out.push({
        id: `step-${stepIndex}-media-${mIdx}`,
        stepIndex,
        turnIndex,
        category: 'media',
        kind: 'user_media',
        toolName: null,
        title: fileName,
        subtitle,
        filePath: fsPath || null,
        fileUri,
        tokens: 0,
        pct: 0,
        chars: sizeBytes > 0 ? sizeBytes : 0,
        cacheState: 'uncached',
        inWindow: false,
        compacted: false,
        pending: false,
        createdAt,
        preview: fsPath ? `${subtitle} — ${fsPath}` : subtitle,
        _rawEst: est,
      });
    }

    return out;
  }

  if (step.type === 'PLANNER_RESPONSE') {
    const content = typeof step.content === 'string' ? step.content : '';
    const thinking = typeof step.thinking === 'string' ? step.thinking : '';
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const outputTokens = Number.isFinite(step.output_tokens) ? step.output_tokens : 0;

    if (!content && !thinking && calls.length === 0 && outputTokens <= 0) {
      return [];
    }

    const callNames = calls.map((c) => c?.name).filter(Boolean);
    const uniqueCallNames = [...new Set(callNames)];
    let title = '';
    if (content.trim()) {
      title = oneLine(content.split(/\r?\n/).find((l) => l.trim()) || content, 64);
    } else {
      const heading = extractThinkingHeading(thinking);
      if (heading) {
        title = heading;
      } else if (callNames.length > 0) {
        const previewNames = uniqueCallNames.slice(0, 3).join(', ');
        title = `调用 ${callNames.length} 个工具: ${previewNames}${uniqueCallNames.length > 3 ? '…' : ''}`;
      } else {
        title = '助手响应';
      }
    }

    const subParts = [];
    if (thinking.length > 0) subParts.push(`思考 ${thinking.length} 字`);
    if (content.length > 0) subParts.push(`回复 ${content.length} 字`);
    if (calls.length > 0) subParts.push(`${calls.length} 次工具调用`);
    if (outputTokens > 0) subParts.push(`输出 ${outputTokens} tok`);

    const callsSerialized = calls.length > 0 ? JSON.stringify(calls) : '';
    const previewSource = content.trim()
      ? content
      : thinking.trim()
        ? thinking
        : callNames.join(', ');

    // Estimate how much of the assistant's turn persists into subsequent prompt context.
    const visibleEst = content ? estimateTokens(content) : 0;
    const callsEst = callsSerialized ? estimateTokens(callsSerialized) : 0;
    const thinkingEst = thinking ? Math.round(estimateTokens(thinking) * 0.35) : 0;
    let rawEst = visibleEst + callsEst + thinkingEst;
    if (rawEst < 1 && outputTokens > 0) {
      rawEst = Math.max(1, Math.round(outputTokens * 0.5));
    }

    return [
      {
        id: `step-${stepIndex}`,
        stepIndex,
        turnIndex,
        category: 'assistant',
        kind: 'assistant_response',
        toolName: null,
        title,
        subtitle: subParts.join(' · ') || 'Assistant Turn',
        filePath: null,
        fileUri: null,
        tokens: 0,
        pct: 0,
        chars: content.length + thinking.length + callsSerialized.length,
        cacheState: 'uncached',
        inWindow: false,
        compacted: false,
        pending: false,
        createdAt,
        preview: oneLine(previewSource, 220),
        _rawEst: Math.max(1, rawEst),
        _outputTokens: outputTokens,
      },
    ];
  }

  if (step.type === 'GENERIC') {
    const toolName = matchedToolCall?.name || 'tool';
    const args = matchedToolCall?.args && typeof matchedToolCall.args === 'object' ? matchedToolCall.args : {};
    const rawContent = typeof step.content === 'string' ? step.content : '';
    const cleanedBody = stripStepTimestamps(rawContent);
    const mediaList = Array.isArray(step.media) ? step.media : [];
    const richMedia = hasRichMedia(step);

    let filePath = extractFilePathFromArgs(toolName, args);
    if (!filePath && mediaList[0]?.uri) {
      filePath = uriToFsPath(mediaList[0].uri) || null;
    }
    const fileUri = filePath ? fsPathToFileUri(filePath) : null;

    const category = richMedia ? 'media' : categorizeTool(toolName);

    let title = toolName;
    let subtitle = '';

    if (FILE_TOOLS.has(toolName) && filePath) {
      title = basename(filePath) || toolName;
      const startL = unquote(args.StartLine);
      const endL = unquote(args.EndLine);
      const rangeSuffix = startL || endL ? ` (L${startL || 1}-${endL || 'end'})` : '';
      subtitle = `${filePath}${rangeSuffix}`;
    } else if (toolName === 'run_command') {
      const toolSummary = unquote(args.toolSummary);
      const cmdLine = unquote(args.CommandLine);
      title = oneLine(toolSummary || cmdLine, 64) || 'run_command';
      const exitSuffix = Number.isInteger(step.exit_code) ? ` · exit ${step.exit_code}` : '';
      subtitle = `${oneLine(cmdLine, 110) || 'Shell Command'}${exitSuffix}`;
    } else if (toolName === 'invoke_subagent') {
      const role = unquote(args.Role || args.TypeName || 'Subagent');
      const typeName = unquote(args.TypeName || 'self');
      title = `子代理 · ${role}`;
      subtitle = `invoke_subagent · ${typeName}`;
    } else if (toolName === 'search_web') {
      title = oneLine(unquote(args.query || args.Query), 64) || 'search_web';
      subtitle = 'search_web';
    } else if (toolName === 'call_mcp_tool') {
      const srv = unquote(args.ServerName);
      const tn = unquote(args.ToolName);
      title = srv && tn ? `${srv}/${tn}` : tn || srv || 'call_mcp_tool';
      subtitle = 'MCP Tool';
    } else if (toolName === 'update_focus') {
      title = oneLine(unquote(args.focus), 64) || 'update_focus';
      subtitle = 'update_focus';
    } else if (toolName === 'update_steps') {
      title = '更新任务清单';
      subtitle = 'update_steps';
    } else if (toolName === 'manage_task') {
      title = `manage_task · ${unquote(args.Action || '')}`.trim();
      subtitle = unquote(args.TaskId) || 'Background Task';
    } else {
      title = toolName;
      subtitle = oneLine(summarizeArgsBrief(args), 100) || toolName;
    }

    if (richMedia && mediaList.length > 0) {
      const mime = String(mediaList[0].mime_type || 'media');
      const sizeBytes = resolveMediaSize && filePath ? resolveMediaSize(filePath) : -1;
      const sizeStr = formatBytes(sizeBytes);
      const mediaNote = sizeStr ? `${mime} · ${sizeStr}` : mime;
      subtitle = subtitle ? `${subtitle} · ${mediaNote}` : mediaNote;
    }

    let rawEst = rawContent ? estimateTokens(cleanedBody || rawContent) : 0;
    for (const m of mediaList) {
      const mPath = uriToFsPath(m?.uri || '');
      const sizeBytes = resolveMediaSize && mPath ? resolveMediaSize(mPath) : -1;
      rawEst += estimateMediaTokens(m, sizeBytes);
    }

    const preview = cleanedBody
      ? oneLine(cleanedBody, 220)
      : richMedia && mediaList[0]
        ? `${mediaList[0].mime_type || 'media'} — ${filePath || mediaList[0].uri || ''}`
        : oneLine(rawContent, 220);

    return [
      {
        id: `step-${stepIndex}`,
        stepIndex,
        turnIndex,
        category,
        kind: 'tool_result',
        toolName,
        title,
        subtitle,
        filePath: filePath || null,
        fileUri,
        tokens: 0,
        pct: 0,
        chars: rawContent.length,
        cacheState: 'uncached',
        inWindow: false,
        compacted: false,
        pending: false,
        createdAt,
        preview,
        _rawEst: Math.max(1, rawEst),
      },
    ];
  }

  if (step.type === 'SYSTEM_MESSAGE') {
    if (isUiOnlySystemMessage(step)) return [];
    const content = typeof step.content === 'string' ? step.content : '';
    const { sender, body } = stripSystemEnvelope(content);
    let title = '系统消息';
    let subtitle = step.source || 'SYSTEM_MESSAGE';
    if (sender && subagentRoleMap.has(sender)) {
      title = `子代理回传 · ${subagentRoleMap.get(sender)}`;
      subtitle = `from ${sender.slice(0, 8)}`;
    } else if (sender) {
      title = `系统通知 · ${sender.slice(0, 16)}`;
      subtitle = step.source || 'SYSTEM_MESSAGE';
    } else if (body) {
      title = oneLine(body.split(/\r?\n/)[0] || body, 64) || '系统消息';
    }

    return [
      {
        id: `step-${stepIndex}`,
        stepIndex,
        turnIndex,
        category: 'tools_other',
        kind: 'system_message',
        toolName: null,
        title,
        subtitle,
        filePath: null,
        fileUri: null,
        tokens: 0,
        pct: 0,
        chars: content.length,
        cacheState: 'uncached',
        inWindow: false,
        compacted: false,
        pending: false,
        createdAt,
        preview: oneLine(body || content, 220),
        _rawEst: Math.max(1, estimateTokens(content)),
      },
    ];
  }

  // ERROR_MESSAGE and CHECKPOINT are handled separately (ERROR_MESSAGE does not
  // enter model context; CHECKPOINT marks a compaction boundary).
  return [];
}

// ---------------------------------------------------------------------------
// Main Transcript Analyzer with Exact Ground-Truth Calibration
// ---------------------------------------------------------------------------

export function parseTranscript(text, options = {}) {
  const {
    conversationId = '',
    sourceFile = 'transcript_full.jsonl',
    fileMtimeMs = 0,
    resolveMediaSize = null,
  } = options;

  const { steps, hasTornTrailingLine } = parseJsonl(text);
  const title = deriveTitle(steps, conversationId);

  // First pass: map GENERIC steps 1-to-1 to preceding PLANNER_RESPONSE tool_calls
  // and detect invoked subagents.
  const matchedToolCallByStepPos = new Map();
  const subagents = [];
  const seenSubagentIds = new Set();
  const subagentRoleMap = new Map();

  let currentCalls = [];
  let currentPlannerStepIdx = null;
  let genericOffset = 0;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === 'PLANNER_RESPONSE') {
      currentCalls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      currentPlannerStepIdx = Number.isInteger(s.step_index) ? s.step_index : null;
      genericOffset = 0;
    } else if (s.type === 'USER_INPUT' || s.type === 'CHECKPOINT' || (s.type === 'SYSTEM_MESSAGE' && !isUiOnlySystemMessage(s))) {
      currentCalls = [];
      currentPlannerStepIdx = null;
      genericOffset = 0;
    } else if (s.type === 'GENERIC') {
      let tc = null;
      if (Number.isInteger(s.step_index) && currentPlannerStepIdx !== null) {
        const byIndex = s.step_index - currentPlannerStepIdx - 1;
        if (byIndex >= 0 && byIndex < currentCalls.length) {
          tc = currentCalls[byIndex];
        }
      }
      if (!tc && genericOffset < currentCalls.length) {
        tc = currentCalls[genericOffset];
      }
      genericOffset++;
      if (tc) {
        matchedToolCallByStepPos.set(i, tc);
        if (tc.name === 'invoke_subagent' && typeof s.content === 'string') {
          const m = SUBAGENT_CONV_RE.exec(s.content);
          if (m && m[1] && !seenSubagentIds.has(m[1])) {
            const subId = m[1];
            const role = unquote(tc.args?.Role || tc.args?.TypeName || 'Subagent') || 'Subagent';
            seenSubagentIds.add(subId);
            subagentRoleMap.set(subId, role);
            subagents.push({
              conversationId: subId,
              role,
              stepIndex: currentPlannerStepIdx !== null ? currentPlannerStepIdx : (Number.isInteger(s.step_index) ? s.step_index : i),
            });
          }
        }
      }
    }
  }

  // Locate completed PLANNER_RESPONSE indices and detect in-progress status.
  const completedPlannerPositions = [];
  let hasIncompletePlannerStep = false;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (isCompletedPlanner(s)) {
      completedPlannerPositions.push(i);
    } else if (isIncompletePlanner(s) || (s.type === 'PLANNER_RESPONSE' && s.status === 'RUNNING')) {
      hasIncompletePlannerStep = true;
    }
  }

  // Build turns[] and cumulative totals.
  const turns = [];
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutputTokens = 0;
  let compactionCount = 0;

  for (let t = 0; t < completedPlannerPositions.length; t++) {
    const pos = completedPlannerPositions[t];
    const s = steps[pos];
    const uncachedInput = Math.max(0, Number(s.input_tokens) || 0);
    const cacheRead = Math.max(0, Number(s.cache_read_tokens) || 0);
    const outputTokens = Math.max(0, Number(s.output_tokens) || 0);
    const totalContext = uncachedInput + cacheRead;
    const cacheHitRate = totalContext > 0 ? cacheRead / totalContext : 0;

    const prevTotal = t > 0 ? turns[t - 1].totalContext : 0;
    const compacted = t > 0 && prevTotal > 10000 && totalContext < prevTotal * 0.78;
    if (compacted) compactionCount++;
    const delta = t === 0 ? totalContext : totalContext - prevTotal;

    totalUncachedInput += uncachedInput;
    totalCacheRead += cacheRead;
    totalOutputTokens += outputTokens;

    turns.push({
      turn: t + 1,
      stepIndex: Number.isInteger(s.step_index) ? s.step_index : pos,
      createdAt: typeof s.created_at === 'string' ? s.created_at : null,
      model: typeof s.model === 'string' ? s.model : '',
      totalContext,
      cacheRead,
      uncachedInput,
      outputTokens,
      cacheHitRate,
      delta,
      compacted,
    });
  }

  // Build & calibrate items[] turn-by-turn so sum(inWindow items) === latest totalContext with 0 drift.
  const allItems = [];
  let activeItems = [];

  const buildRangeItems = (startPos, endPos, turnIndex) => {
    const built = [];
    let checkpointStep = null;
    let checkpointBuiltIndex = -1;
    for (let i = startPos; i < endPos; i++) {
      const s = steps[i];
      if (s.type === 'CHECKPOINT') {
        checkpointStep = s;
        checkpointBuiltIndex = built.length;
        continue;
      }
      if (s.type === 'ERROR_MESSAGE') continue;
      const itemsForStep = buildItemsForStep(s, {
        turnIndex,
        matchedToolCall: matchedToolCallByStepPos.get(i) || null,
        subagentRoleMap,
        resolveMediaSize,
      });
      for (const it of itemsForStep) built.push(it);
    }
    return { built, checkpointStep, checkpointBuiltIndex };
  };

  if (completedPlannerPositions.length === 0) {
    // Brand new conversation before Turn 1 completes: all steps are pending.
    const { built } = buildRangeItems(0, steps.length, 0);
    for (const it of built) {
      it.tokens = it._rawEst;
      it.inWindow = false;
      it.pending = true;
      it.cacheState = 'pending';
      allItems.push(it);
    }
  } else {
    // 1) Turn 0 (initial items strictly before first completed PLANNER_RESPONSE)
    const firstPos = completedPlannerPositions[0];
    const turn0Total = turns[0].totalContext;
    const { built: preTurn0Items } = buildRangeItems(0, firstPos, 0);

    if (turn0Total > 0) {
      let rawInitial = 0;
      for (const it of preTurn0Items) rawInitial += it._rawEst;

      if (turn0Total > rawInitial) {
        const systemItem = {
          id: 'system-prompt',
          stepIndex: -1,
          turnIndex: 0,
          category: 'system',
          kind: 'system_baseline',
          toolName: null,
          title: '系统指令、工具定义与环境上下文',
          subtitle: 'System Prompt · Tools · Active Rules & Skills',
          filePath: null,
          fileUri: null,
          tokens: turn0Total - rawInitial,
          pct: 0,
          chars: 0,
          cacheState: 'uncached',
          inWindow: true,
          compacted: false,
          pending: false,
          createdAt: steps[0]?.created_at || null,
          preview: 'Antigravity 运行时注入的系统提示词、可用工具 Schema、活跃规则与技能清单。',
          _rawEst: turn0Total - rawInitial,
          _addedAtTurn: 0,
        };
        allItems.push(systemItem);
        activeItems.push(systemItem);

        for (const it of preTurn0Items) {
          it.tokens = it._rawEst;
          it.inWindow = true;
          it._addedAtTurn = 0;
          allItems.push(it);
          activeItems.push(it);
        }
      } else if (preTurn0Items.length > 0) {
        const shares = distributeExact(preTurn0Items.map((it) => it._rawEst), turn0Total);
        for (let idx = 0; idx < preTurn0Items.length; idx++) {
          const it = preTurn0Items[idx];
          it.tokens = shares[idx];
          it.inWindow = true;
          it._addedAtTurn = 0;
          allItems.push(it);
          activeItems.push(it);
        }
      }
    } else {
      for (const it of preTurn0Items) {
        it.tokens = 0;
        it.inWindow = true;
        it._addedAtTurn = 0;
        allItems.push(it);
        activeItems.push(it);
      }
    }

    // 2) Intervals [Turn k .. Turn k+1) for k = 0 .. T - 2
    let compactionSeq = 0;
    for (let k = 0; k < completedPlannerPositions.length - 1; k++) {
      const startPos = completedPlannerPositions[k];
      const endPos = completedPlannerPositions[k + 1];
      const prevTotal = turns[k].totalContext;
      const nextTotal = turns[k + 1].totalContext;
      const isCompacted = turns[k + 1].compacted;

      const { built: intervalItems, checkpointStep, checkpointBuiltIndex } = buildRangeItems(
        startPos,
        endPos,
        k + 1,
      );

      if (isCompacted) {
        compactionSeq++;
        // Archive all previously active items as compacted.
        for (const old of activeItems) {
          old.inWindow = false;
          old.compacted = true;
          old.cacheState = 'compacted';
        }
        activeItems = [];

        // Split interval around CHECKPOINT if one exists: items before checkpoint
        // were compacted away; only checkpoint + items after checkpoint survive.
        let preCpItems = [];
        let survivingNewItems = intervalItems;
        if (checkpointStep && checkpointBuiltIndex >= 0) {
          preCpItems = intervalItems.slice(0, checkpointBuiltIndex);
          survivingNewItems = intervalItems.slice(checkpointBuiltIndex);
        }

        for (const pre of preCpItems) {
          pre.tokens = pre._rawEst;
          pre.inWindow = false;
          pre.compacted = true;
          pre.cacheState = 'compacted';
          allItems.push(pre);
        }

        const cpStepIdx = checkpointStep && Number.isInteger(checkpointStep.step_index)
          ? checkpointStep.step_index
          : turns[k + 1].stepIndex;
        const cpContent = typeof checkpointStep?.content === 'string' ? checkpointStep.content : '';
        const compactedItem = {
          id: `compacted-${compactionSeq}`,
          stepIndex: cpStepIdx,
          turnIndex: k + 1,
          category: 'compacted',
          kind: 'compaction',
          toolName: null,
          title: compactionSeq > 1 ? `上下文压缩摘要 #${compactionSeq}` : '上下文压缩摘要',
          subtitle: 'Compacted History Baseline · System + Checkpoint Summary',
          filePath: null,
          fileUri: null,
          tokens: 0,
          pct: 0,
          chars: cpContent.length,
          cacheState: 'uncached',
          inWindow: true,
          compacted: false,
          pending: false,
          createdAt: checkpointStep?.created_at || turns[k + 1].createdAt,
          preview: cpContent
            ? oneLine(cpContent, 220)
            : `第 ${compactionSeq} 次上下文压缩后的系统提示与历史摘要基线（由 ${prevTotal.toLocaleString()} 压缩至 ${nextTotal.toLocaleString()} tok）。`,
          _rawEst: Math.max(1000, cpContent ? estimateTokens(cpContent) : Math.round(nextTotal * 0.6)),
          _addedAtTurn: k + 1,
        };

        let rawSurviving = 0;
        for (const it of survivingNewItems) rawSurviving += it._rawEst;

        if (nextTotal > rawSurviving) {
          compactedItem.tokens = nextTotal - rawSurviving;
          allItems.push(compactedItem);
          activeItems.push(compactedItem);
          for (const it of survivingNewItems) {
            it.tokens = it._rawEst;
            it.inWindow = true;
            it._addedAtTurn = k + 1;
            allItems.push(it);
            activeItems.push(it);
          }
        } else {
          const group = [compactedItem, ...survivingNewItems];
          const shares = distributeExact(group.map((it) => it._rawEst), nextTotal);
          for (let idx = 0; idx < group.length; idx++) {
            group[idx].tokens = shares[idx];
            group[idx].inWindow = true;
            group[idx]._addedAtTurn = k + 1;
            allItems.push(group[idx]);
            activeItems.push(group[idx]);
          }
        }
        continue;
      }

      // Non-compaction turn transition.
      const rawDelta = nextTotal - prevTotal;

      if (rawDelta > 0) {
        if (intervalItems.length > 0) {
          const shares = distributeExact(intervalItems.map((it) => it._rawEst), rawDelta);
          for (let idx = 0; idx < intervalItems.length; idx++) {
            const it = intervalItems[idx];
            it.tokens = shares[idx];
            it.inWindow = true;
            it._addedAtTurn = k + 1;
            allItems.push(it);
            activeItems.push(it);
          }
        } else {
          // Rare: context grew with no logged intermediate steps. Attribute to system baseline or synthetic overhead.
          const sys = activeItems.find((it) => it.category === 'system');
          if (sys) {
            sys.tokens += rawDelta;
          } else {
            const driftItem = {
              id: `system-delta-${k + 1}`,
              stepIndex: turns[k + 1].stepIndex,
              turnIndex: k + 1,
              category: 'system',
              kind: 'system_baseline',
              toolName: null,
              title: '系统注入上下文增量',
              subtitle: 'System Runtime Overhead',
              filePath: null,
              fileUri: null,
              tokens: rawDelta,
              pct: 0,
              chars: 0,
              cacheState: 'uncached',
              inWindow: true,
              compacted: false,
              pending: false,
              createdAt: turns[k + 1].createdAt,
              preview: '本轮模型调用新增的运行时系统上下文。',
              _rawEst: rawDelta,
              _addedAtTurn: k + 1,
            };
            allItems.push(driftItem);
            activeItems.push(driftItem);
          }
        }
      } else if (rawDelta === 0) {
        for (const it of intervalItems) {
          it.tokens = 0;
          it.inWindow = true;
          it._addedAtTurn = k + 1;
          allItems.push(it);
          activeItems.push(it);
        }
      } else {
        // Small negative non-compaction delta (e.g. old thinking pruned or ephemeral reminder removed).
        // Add new interval items and rescale active window proportionally so sum === nextTotal (0 drift).
        for (const it of intervalItems) {
          it.tokens = it._rawEst;
          it.inWindow = true;
          it._addedAtTurn = k + 1;
          allItems.push(it);
          activeItems.push(it);
        }
        if (activeItems.length > 0) {
          const weights = activeItems.map((it) => Math.max(1, it.tokens || it._rawEst || 1));
          const rescaled = distributeExact(weights, nextTotal);
          for (let idx = 0; idx < activeItems.length; idx++) {
            activeItems[idx].tokens = rescaled[idx];
          }
        }
      }
    }

    // 3) Pending items from the latest completed PLANNER_RESPONSE onward (not yet fed into a model call)
    const lastPos = completedPlannerPositions[completedPlannerPositions.length - 1];
    const { built: pendingItems } = buildRangeItems(lastPos, steps.length, turns.length);
    for (const it of pendingItems) {
      it.tokens = it.kind === 'assistant_response' && it._outputTokens > 0
        ? it._outputTokens
        : it._rawEst;
      it.inWindow = false;
      it.compacted = false;
      it.pending = true;
      it.cacheState = 'pending';
      allItems.push(it);
    }
  }

  // Assign cacheState for active inWindow items.
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const contextTokens = latestTurn ? latestTurn.totalContext : 0;
  const lastCacheRead = latestTurn ? latestTurn.cacheRead : 0;

  if (latestTurn && activeItems.length > 0) {
    const lastTurnIdx = turns.length - 1; // matches _addedAtTurn of newest interval
    if (lastCacheRead <= 0) {
      for (const it of activeItems) it.cacheState = 'uncached';
    } else if (
      turns.length >= 2 &&
      !latestTurn.compacted &&
      lastCacheRead >= turns[turns.length - 2].totalContext * 0.85
    ) {
      // Standard prefix cache hit: everything ingested before the latest turn was cached;
      // items from the latest turn's newly ingested interval are uncached.
      for (const it of activeItems) {
        it.cacheState = it._addedAtTurn < lastTurnIdx ? 'cached' : 'uncached';
      }
    } else {
      // Partial prefix cache hit (or Turn 1 with cached system prompt):
      // walk active items chronologically up to lastCacheRead.
      let acc = 0;
      const maxCachedTurn = turns.length >= 2 && !latestTurn.compacted ? lastTurnIdx - 1 : lastTurnIdx;
      for (const it of activeItems) {
        if (it._addedAtTurn <= maxCachedTurn && acc < lastCacheRead && (acc + it.tokens <= lastCacheRead * 1.02 || acc === 0)) {
          it.cacheState = 'cached';
          acc += it.tokens;
        } else {
          it.cacheState = 'uncached';
        }
      }
    }
  }

  // Compute pct for items, pendingEstimatedTokens, and category totals.
  const catBuckets = new Map();
  for (const meta of CATEGORY_META) {
    catBuckets.set(meta.key, { ...meta, tokens: 0, pct: 0, count: 0 });
  }

  let pendingEstimatedTokens = 0;
  for (const it of allItems) {
    if (it.inWindow) {
      it.pct = contextTokens > 0 ? it.tokens / contextTokens : 0;
      const bucket = catBuckets.get(it.category) || catBuckets.get('tools_other');
      bucket.tokens += it.tokens;
      bucket.count += 1;
    } else {
      it.pct = 0;
      if (it.pending) {
        pendingEstimatedTokens += it.tokens;
      }
    }
    delete it._rawEst;
    delete it._addedAtTurn;
    delete it._outputTokens;
  }

  const categories = [];
  for (const meta of CATEGORY_META) {
    const b = catBuckets.get(meta.key);
    if (b.count > 0 || b.tokens > 0) {
      b.pct = contextTokens > 0 ? b.tokens / contextTokens : 0;
      categories.push(b);
    }
  }

  // Determine isRunning cleanly.
  let lastNonUiStep = null;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (!isUiOnlySystemMessage(steps[i])) {
      lastNonUiStep = steps[i];
      break;
    }
  }
  const hasRunningStep = steps.some((s) => s.status === 'RUNNING');
  const recentActivity = fileMtimeMs > 0 ? Date.now() - fileMtimeMs < 120_000 : false;
  const lastStepMidTurn = Boolean(
    lastNonUiStep &&
    (
      lastNonUiStep.type === 'USER_INPUT' ||
      lastNonUiStep.type === 'GENERIC' ||
      lastNonUiStep.type === 'SYSTEM_MESSAGE' ||
      (lastNonUiStep.type === 'PLANNER_RESPONSE' && Array.isArray(lastNonUiStep.tool_calls) && lastNonUiStep.tool_calls.length > 0)
    ),
  );
  const isRunning = Boolean(
    hasIncompletePlannerStep ||
    hasTornTrailingLine ||
    hasRunningStep ||
    (lastStepMidTurn && recentActivity),
  );

  const model = latestTurn?.model || '';
  const modelLabel = formatModelLabel(model);
  const contextLimit = inferContextLimit(model);
  const usageRatio = contextLimit > 0 ? contextTokens / contextLimit : 0;
  const totalInputAllTurns = totalUncachedInput + totalCacheRead;
  const cumulativeCacheHitRate = totalInputAllTurns > 0 ? totalCacheRead / totalInputAllTurns : 0;

  const firstSeenAt = steps[0]?.created_at || null;
  const lastUpdatedAt =
    steps[steps.length - 1]?.created_at ||
    (fileMtimeMs > 0 ? new Date(fileMtimeMs).toISOString() : null);

  return {
    title,
    summary: {
      model,
      modelLabel,
      contextTokens,
      contextLimit,
      usageRatio,
      lastUncachedInput: latestTurn ? latestTurn.uncachedInput : 0,
      lastCacheRead,
      lastCacheHitRate: latestTurn ? latestTurn.cacheHitRate : 0,
      lastOutputTokens: latestTurn ? latestTurn.outputTokens : 0,
      totalUncachedInput,
      totalCacheRead,
      totalInputAllTurns,
      totalOutputTokens,
      cumulativeCacheHitRate,
      pendingEstimatedTokens,
      turnCount: turns.length,
      stepCount: steps.length,
      compactionCount,
      isRunning,
      firstSeenAt,
      lastUpdatedAt,
      sourceFile,
    },
    categories,
    turns,
    items: allItems,
    subagents,
  };
}

// ---------------------------------------------------------------------------
// Fast conversation summary scanner for GET /api/conversations
// ---------------------------------------------------------------------------

export function summarizeTranscriptFast(text, { conversationId = '', fileMtimeMs = 0 } = {}) {
  const lines = typeof text === 'string' && text ? text.split(/\r?\n/) : [];
  let title = '';
  let fallbackTitle = '';
  let lastUpdatedAt = fileMtimeMs > 0 ? new Date(fileMtimeMs).toISOString() : null;
  let turnCount = 0;
  let lastContextTokens = 0;
  let lastCacheHitRate = 0;
  let lastModel = '';
  let isRunning = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    const isPlanner = line.includes('"PLANNER_RESPONSE"');
    const isUser = !title && line.includes('"USER_INPUT"');
    const isFirstSys = !title && !fallbackTitle && line.includes('"SYSTEM_MESSAGE"');
    const isRunningLine = line.includes('"RUNNING"');

    if (!isPlanner && !isUser && !isFirstSys && !isRunningLine && i < lines.length - 2) {
      continue;
    }

    let step;
    try {
      step = JSON.parse(line);
    } catch {
      if (i >= lines.length - 2) isRunning = true;
      continue;
    }
    if (!step || typeof step !== 'object') continue;

    if (typeof step.created_at === 'string') {
      lastUpdatedAt = step.created_at;
    }
    if (step.status === 'RUNNING') {
      isRunning = true;
    }

    if (!title && step.type === 'USER_INPUT' && typeof step.content === 'string' && step.content.trim()) {
      title = oneLine(stripUserTags(step.content), 70);
    } else if (!title && !fallbackTitle && step.type === 'SYSTEM_MESSAGE' && !isUiOnlySystemMessage(step) && typeof step.content === 'string') {
      const { body } = stripSystemEnvelope(step.content);
      fallbackTitle = oneLine(body, 70);
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (step.input_tokens == null && step.cache_read_tokens == null) {
        isRunning = true;
      } else {
        turnCount++;
        const inp = Math.max(0, Number(step.input_tokens) || 0);
        const cache = Math.max(0, Number(step.cache_read_tokens) || 0);
        lastContextTokens = inp + cache;
        lastCacheHitRate = lastContextTokens > 0 ? cache / lastContextTokens : 0;
        if (typeof step.model === 'string' && step.model) lastModel = step.model;
      }
    }
  }

  const contextLimit = inferContextLimit(lastModel);
  return {
    conversationId,
    title: title || fallbackTitle || conversationId.slice(0, 12),
    lastUpdatedAt,
    contextTokens: lastContextTokens,
    contextLimit,
    usageRatio: contextLimit > 0 ? lastContextTokens / contextLimit : 0,
    cacheHitRate: lastCacheHitRate,
    model: lastModel,
    modelLabel: formatModelLabel(lastModel),
    turnCount,
    isRunning,
  };
}

// ---------------------------------------------------------------------------
// Lazy Step Detail Extractor for GET /api/step (UTF-8 capped at 256 KiB)
// ---------------------------------------------------------------------------

export function truncateUtf8(str, maxBytes) {
  const s = typeof str === 'string' ? str : '';
  const originalBytes = Buffer.byteLength(s, 'utf8');
  if (originalBytes <= maxBytes) {
    return { text: s, truncated: false, originalBytes };
  }
  if (maxBytes <= 0) {
    return { text: '', truncated: true, originalBytes };
  }
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid splitting a UTF-16 surrogate pair.
  if (lo > 0) {
    const code = s.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo--;
  }
  return { text: s.slice(0, lo), truncated: true, originalBytes };
}

function unquoteArgsObject(args, maxFieldBytes) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  let truncatedAny = false;
  for (const [k, v] of Object.entries(args)) {
    const u = unquote(v);
    const capped = truncateUtf8(u, maxFieldBytes);
    out[k] = capped.text;
    if (capped.truncated) truncatedAny = true;
  }
  return { args: out, truncated: truncatedAny };
}

export function extractStepDetail(text, stepIndex, options = {}) {
  const {
    sourceFile = 'transcript_full.jsonl',
    resolveMediaSize = null,
    maxBytes = MAX_STEP_DETAIL_BYTES,
  } = options;

  const { steps } = parseJsonl(text);

  if (stepIndex === -1) {
    const firstPlanner = steps.find(isCompletedPlanner);
    const model = firstPlanner?.model || '';
    return {
      found: true,
      stepIndex: -1,
      type: 'SYSTEM_BASELINE',
      source: 'RUNTIME',
      status: 'DONE',
      createdAt: steps[0]?.created_at || null,
      model,
      modelLabel: formatModelLabel(model),
      content:
        'Antigravity 运行时在对话第 1 轮自动注入的基线上下文，包含：\n' +
        '1. 系统角色与行为规范（System Prompt）\n' +
        '2. 所有可用工具与 MCP Schema 定义（Tool Declarations）\n' +
        '3. 当前工作区活跃规则（Rules）与技能索引（Skills）\n' +
        '4. 操作系统、工作区路径与运行时环境元信息\n\n' +
        '注：Antigravity 不会将原始系统提示词明文写入 transcript.jsonl，本项 Token 数通过首轮模型上报的精确 (input_tokens + cache_read_tokens) 扣除首轮用户输入后校准得出。',
      thinking: '',
      error: '',
      toolCalls: [],
      matchedToolCall: null,
      media: [],
      truncated: false,
      originalBytes: 0,
      sourceFile,
    };
  }

  let currentCalls = [];
  let currentPlannerStepIdx = null;
  let genericOffset = 0;

  let targetStep = null;
  let matchedToolCall = null;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === 'PLANNER_RESPONSE') {
      currentCalls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      currentPlannerStepIdx = Number.isInteger(s.step_index) ? s.step_index : null;
      genericOffset = 0;
    } else if (s.type === 'USER_INPUT' || s.type === 'CHECKPOINT' || (s.type === 'SYSTEM_MESSAGE' && !isUiOnlySystemMessage(s))) {
      currentCalls = [];
      currentPlannerStepIdx = null;
      genericOffset = 0;
    } else if (s.type === 'GENERIC') {
      let tc = null;
      if (Number.isInteger(s.step_index) && currentPlannerStepIdx !== null) {
        const byIndex = s.step_index - currentPlannerStepIdx - 1;
        if (byIndex >= 0 && byIndex < currentCalls.length) {
          tc = currentCalls[byIndex];
        }
      }
      if (!tc && genericOffset < currentCalls.length) {
        tc = currentCalls[genericOffset];
      }
      genericOffset++;

      if (s.step_index === stepIndex) {
        targetStep = s;
        matchedToolCall = tc;
        break;
      }
      continue;
    }

    if (s.step_index === stepIndex) {
      targetStep = s;
      break;
    }
  }

  if (!targetStep) {
    return { found: false, stepIndex, error: 'step_not_found' };
  }

  // Reserve budget carefully across content, thinking, toolCalls, and error so
  // the total UTF-8 text payload never exceeds maxBytes (default 256 KiB).
  let budget = Math.max(4096, maxBytes - 4096);
  let anyTruncated = false;
  let totalOriginalBytes = 0;

  const rawContent = typeof targetStep.content === 'string' ? targetStep.content : '';
  const rawThinking = typeof targetStep.thinking === 'string' ? targetStep.thinking : '';
  const rawError = typeof targetStep.error === 'string' ? targetStep.error : '';

  totalOriginalBytes += Buffer.byteLength(rawContent, 'utf8');
  totalOriginalBytes += Buffer.byteLength(rawThinking, 'utf8');
  totalOriginalBytes += Buffer.byteLength(rawError, 'utf8');

  const contentBudget = rawThinking ? Math.floor(budget * 0.55) : Math.floor(budget * 0.78);
  const contentRes = truncateUtf8(rawContent, contentBudget);
  budget -= Buffer.byteLength(contentRes.text, 'utf8');
  if (contentRes.truncated) anyTruncated = true;

  const thinkingBudget = Math.floor(budget * 0.65);
  const thinkingRes = truncateUtf8(rawThinking, thinkingBudget);
  budget -= Buffer.byteLength(thinkingRes.text, 'utf8');
  if (thinkingRes.truncated) anyTruncated = true;

  const errorRes = truncateUtf8(rawError, Math.min(8192, budget));
  budget -= Buffer.byteLength(errorRes.text, 'utf8');
  if (errorRes.truncated) anyTruncated = true;

  const rawCalls = Array.isArray(targetStep.tool_calls) ? targetStep.tool_calls : [];
  const perCallBudget = rawCalls.length > 0 ? Math.max(1024, Math.floor(budget / rawCalls.length)) : 0;
  const toolCalls = rawCalls.map((tc) => {
    const cleaned = unquoteArgsObject(tc?.args, perCallBudget);
    if (cleaned.truncated) anyTruncated = true;
    return { name: tc?.name || '', args: cleaned.args };
  });

  let cleanMatchedCall = null;
  if (matchedToolCall) {
    const cleaned = unquoteArgsObject(matchedToolCall.args, Math.max(4096, budget));
    if (cleaned.truncated) anyTruncated = true;
    cleanMatchedCall = { name: matchedToolCall.name || '', args: cleaned.args };
  }

  const media = (Array.isArray(targetStep.media) ? targetStep.media : []).map((m) => {
    const fsPath = uriToFsPath(m?.uri || '');
    const fileUri = fsPathToFileUri(fsPath || m?.uri || '');
    const sizeBytes = resolveMediaSize && fsPath ? resolveMediaSize(fsPath) : -1;
    const mime = String(m?.mime_type || '');
    return {
      mime_type: mime,
      mimeType: mime,
      uri: String(m?.uri || ''),
      filePath: fsPath || null,
      fileUri,
      fileName: fsPath ? basename(fsPath) : '',
      sizeBytes: sizeBytes >= 0 ? sizeBytes : null,
    };
  });

  return {
    found: true,
    stepIndex: targetStep.step_index,
    type: String(targetStep.type || ''),
    source: String(targetStep.source || ''),
    status: String(targetStep.status || ''),
    createdAt: typeof targetStep.created_at === 'string' ? targetStep.created_at : null,
    model: typeof targetStep.model === 'string' ? targetStep.model : null,
    modelLabel: targetStep.model ? formatModelLabel(targetStep.model) : null,
    inputTokens: targetStep.input_tokens ?? null,
    cacheReadTokens: targetStep.cache_read_tokens ?? null,
    outputTokens: targetStep.output_tokens ?? null,
    exitCode: targetStep.exit_code ?? null,
    content: contentRes.text,
    thinking: thinkingRes.text,
    error: errorRes.text,
    toolCalls,
    matchedToolCall: cleanMatchedCall,
    media,
    truncated: anyTruncated,
    originalBytes: totalOriginalBytes,
    sourceFile,
  };
}
