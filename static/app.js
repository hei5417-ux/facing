'use strict';

const $ = (id) => document.getElementById(id);
const escapeHTML = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function storageGet(k) {
  try {
    const raw = window.localStorage.getItem(k);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function storageSet(k, val) {
  try {
    window.localStorage.setItem(k, JSON.stringify(val));
    return true;
  } catch {
    return false;
  }
}

const PROVIDERS = {
  deepseek: {
    label: 'DeepSeek',
    model: 'deepseek-chat',
    tip: '前往 <code>platform.deepseek.com</code> →「API keys」创建密钥，推荐模型 <code>deepseek-chat</code>。',
  },
  qwen: {
    label: '通义千问',
    model: 'qwen-plus',
    tip: '前往 <code>bailian.console.aliyun.com</code> 创建 API-KEY，推荐模型 <code>qwen-plus</code>。',
  },
  moonshot: {
    label: 'Kimi',
    model: 'moonshot-v1-8k',
    tip: '前往 <code>platform.moonshot.cn</code> 创建密钥，推荐模型 <code>moonshot-v1-8k</code>。',
  },
  siliconflow: {
    label: '硅基流动',
    model: 'deepseek-ai/DeepSeek-V3',
    tip: '前往 <code>cloud.siliconflow.cn</code> 创建密钥，推荐模型 <code>deepseek-ai/DeepSeek-V3</code>。',
  },
  openai: {
    label: 'OpenAI',
    model: 'gpt-4.1-mini',
    tip: '前往 <code>platform.openai.com/api-keys</code> 创建密钥，推荐模型 <code>gpt-4.1-mini</code>。',
  },
  custom: {
    label: '自定义',
    model: '',
    tip: '填写兼容 <code>/v1/chat/completions</code> 的 HTTPS 接口地址与模型名。',
  },
  baidu: {
    label: '百度翻译',
    machine: true,
    tip: '在 <code>fanyi-api.baidu.com</code> 开通通用翻译，填写 APP ID 和密钥。控制台里的服务器 IP 留空。支持全文和能确定位置的片段翻译。段内位置需要人工核对。',
  },
  google: {
    label: 'Google 翻译',
    machine: true,
    tip: '在 Google Cloud 启用 Cloud Translation API，创建 API 密钥。按字符计费。支持全文和能确定位置的片段翻译。段内位置需要人工核对。',
  },
};

const THEMES = ['paper', 'warm', 'night'];
const API_CONFIG_KEY = 'facing_clean_api_v1';

let project = null;
let config = { provider: 'deepseek', model: 'deepseek-chat', baseUrl: '', key: '', appId: '' };
let theme = 'paper';
let docGeneration = 0;

let pendingAutoTranslateAfterApi = false;
let saveTimer = null;

const otherLang = (l) => (l === 'en' ? 'zh' : 'en');
const srcLang = () => project?.srcLang || 'en';
const tgtLang = () => otherLang(srcLang());

function toast(msg, ms = 2800, action = null) {
  const box = $('toastBox');
  while (box.children.length >= 2) box.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.append(document.createTextNode(msg));
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.onclick = () => {
      el.remove();
      action.run();
    };
    el.append(btn);
  }
  box.append(el);
  if (ms > 0) setTimeout(() => el.remove(), ms);
}

function setProgress(pct) {
  const bar = $('topProgress');
  const fill = $('topProgressFill');
  if (pct === null || pct === undefined) {
    bar.hidden = true;
    fill.style.width = '0%';
    return;
  }
  bar.hidden = false;
  fill.style.width = Math.min(100, Math.max(4, pct)) + '%';
}

function setLiveStatus(text, active = false) {
  const el = $('liveStatus');
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    el.classList.remove('active');
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.classList.toggle('active', active);
}

async function apiPost(path, payload, signal) {
  const r = await fetch('/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!r.ok) {
    let detail = '';
    try {
      detail = (await r.json()).detail;
    } catch {}
    const error = new Error(typeof detail === 'string' && detail ? detail : `请求失败 (${r.status})`);
    error.status = r.status;
    throw error;
  }
  return r;
}

// ============================================================================
// Page Label Formatter (Language-Matched: English -> Page 1 / 2, Chinese -> 第 1 / 2 页)
// ============================================================================

const TOKEN_RE =
  /\s+|[A-Za-z]+(?:['’-]?[A-Za-z]+)*|\d+(?:[.,]\d+)*[%％]?|[\u4e00-\u9fff]|[^\sA-Za-z0-9\u4e00-\u9fff]/g;

function stripInlineMd(s) {
  return String(s || '')
    .replace(/\*\*\*(.+?)\*\*\*/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`(.+?)`/g, '$1')
    .replace(/\\([\\`*_[\]<>~])/g, '$1');
}

function diffTokens(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const prefix = a.slice(0, start);
  const suffix = a.slice(endA + 1);
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  const ops = [];
  if (prefix.length) ops.push({ type: 'eq', text: prefix.join('') });
  if (!midA.length && !midB.length) {
    if (suffix.length) ops.push({ type: 'eq', text: suffix.join('') });
    return ops;
  }
  if (!midA.length) {
    ops.push({ type: 'ins', text: midB.join('') });
    if (suffix.length) ops.push({ type: 'eq', text: suffix.join('') });
    return ops;
  }
  if (!midB.length) {
    ops.push({ type: 'del', text: midA.join('') });
    if (suffix.length) ops.push({ type: 'eq', text: suffix.join('') });
    return ops;
  }
  if (midA.length * midB.length > 650000) {
    ops.push({ type: 'del', text: midA.join('') }, { type: 'ins', text: midB.join('') });
    if (suffix.length) ops.push({ type: 'eq', text: suffix.join('') });
    return ops;
  }

  const n = midA.length,
    m = midB.length,
    W = m + 1;
  const dp = new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * W + j] =
        midA[i] === midB[j] ? dp[(i + 1) * W + (j + 1)] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + (j + 1)]);
    }
  }

  const raw = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      raw.push({ type: 'eq', text: midA[i++] });
      j++;
    } else if (dp[(i + 1) * W + j] >= dp[i * W + (j + 1)]) {
      raw.push({ type: 'del', text: midA[i++] });
    } else {
      raw.push({ type: 'ins', text: midB[j++] });
    }
  }
  while (i < n) raw.push({ type: 'del', text: midA[i++] });
  while (j < m) raw.push({ type: 'ins', text: midB[j++] });

  const merged = [];
  for (const op of raw) {
    const last = merged[merged.length - 1];
    if (last && last.type === op.type) last.text += op.text;
    else merged.push({ ...op });
  }

  const bridged = merged;

  const compact = [];
  let idx = 0;
  while (idx < bridged.length) {
    if (bridged[idx].type === 'eq') {
      if (compact.length && compact[compact.length - 1].type === 'eq') compact[compact.length - 1].text += bridged[idx].text;
      else compact.push({ ...bridged[idx] });
      idx++;
    } else {
      let delS = '',
        insS = '';
      while (idx < bridged.length && bridged[idx].type !== 'eq') {
        if (bridged[idx].type === 'del') delS += bridged[idx].text;
        else insS += bridged[idx].text;
        idx++;
      }
      const spaceOnly = (s) => !String(s).replace(/[ \t]/g, '');
      if (spaceOnly(delS) && spaceOnly(insS)) {
        const kept = insS || delS;
        if (kept) {
          if (compact.length && compact[compact.length - 1].type === 'eq') compact[compact.length - 1].text += kept;
          else compact.push({ type: 'eq', text: kept });
        }
      } else {
        if (delS) compact.push({ type: 'del', text: delS });
        if (insS) compact.push({ type: 'ins', text: insS });
      }
    }
  }

  ops.push(...compact);
  if (suffix.length) ops.push({ type: 'eq', text: suffix.join('') });
  return ops;
}

function sameIgnoringWhitespace(a, b) {
  return a.replace(/\s+/gu, '') === b.replace(/\s+/gu, '');
}

// Compare content tokens, then take all layout whitespace from the current text.
function revisionParts(oldText, newText) {
  if (sameIgnoringWhitespace(oldText, newText)) return [{ type: 'eq', text: newText }];
  const read = text => [...text.matchAll(TOKEN_RE)].filter(match => /\S/u.test(match[0]));
  const oldTokens = read(oldText);
  const newTokens = read(newText);
  const parts = [];
  let oldIndex = 0, newIndex = 0, cursor = 0;
  for (const op of diffTokens(oldTokens.map(m => m[0]), newTokens.map(m => m[0]))) {
    const tokens = op.type === 'del' ? oldTokens : newTokens;
    const first = op.type === 'del' ? oldIndex : newIndex;
    let length = 0, end = first;
    while (length < op.text.length && end < tokens.length) length += tokens[end++][0].length;
    if (op.type !== 'ins') oldIndex += end - first;
    if (op.type !== 'del') newIndex = end;
    if (end === first) continue;
    const startAt = tokens[first].index;
    const endAt = tokens[end - 1].index + tokens[end - 1][0].length;
    if (op.type === 'del') {
      parts.push({ type: 'del', text: oldText.slice(startAt, endAt).replace(/\r?\n/g, ' ') });
    } else {
      if (cursor < startAt) parts.push({ type: 'eq', text: newText.slice(cursor, startAt) });
      parts.push({ type: op.type, text: newText.slice(startAt, endAt) });
      cursor = endAt;
    }
  }
  if (cursor < newText.length) parts.push({ type: 'eq', text: newText.slice(cursor) });
  return parts;
}

function formatRevision(parts, plain, mark) {
  return parts.map(({type, text}) => {
    if (type === 'eq') return plain(text);
    return text.split(/(\r?\n)/u).map(piece => {
      const visible = piece.trim();
      if (!visible) return plain(piece);
      const start = piece.indexOf(visible);
      return plain(piece.slice(0, start)) + mark(type, plain(visible)) + plain(piece.slice(start + visible.length));
    }).join('');
  }).join('');
}

function diffInlineHTML(origStr, currStr) {
  const plain = text => escapeHTML(text).replace(/\r?\n/g, '<br>');
  return formatRevision(revisionParts(stripInlineMd(origStr), stripInlineMd(currStr)), plain,
    (type, text) => type === 'del' ? '<del class="diff-del">' + text + '</del>' : '<ins class="diff-ins">' + text + '</ins>');
}

function parsePipeTable(mdText) {
  const lines = String(mdText || '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2 || !lines.every((l) => l.includes('|'))) return null;
  if (!/^\|?[\s:\-|]+\|?$/.test(lines[1])) return null;
  const splitRow = (ln) => {
    let s = ln;
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  };
  return [splitRow(lines[0]), ...lines.slice(2).map(splitRow)];
}

function renderInline(s) {
  let h = escapeHTML(String(s ?? ''));
  h = h.replace(/\\([\\`*_[\]<>~])/g, '$1');
  h = h.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  h = h.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/(^|[^*])\*(?!\s)([^*\n]+?)\*/g, '$1<em>$2</em>');
  h = h.replace(/~~(.+?)~~/g, '<s>$1</s>');
  return h;
}

function gridToMarkdown(grid, lang) {
  const rows = (grid.rows || []).map((row) => row.map((cell) => String(cell[lang] || '')));
  return rows.length ? tableRowsToMarkdown(rows) : '';
}

function renderTableHtml(rows) {
  const htmlRows = rows.map((row, r) => {
    const tag = r === 0 ? 'th' : 'td';
    const cells = row
      .map((c, cidx) => `<${tag} data-r="${r}" data-c="${cidx}">${renderInline(c)}</${tag}>`)
      .join('');
    return `<tr>${cells}</tr>`;
  });
  if (!htmlRows.length) return '';
  return `<table><thead>${htmlRows[0]}</thead><tbody>${htmlRows.slice(1).join('')}</tbody></table>`;
}

function tableRowsToMarkdown(rows) {
  const esc = (s) => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
  const cols = Math.max(1, ...rows.map((r) => r.length));
  const norm = rows.map((r) => {
    const x = r.map(esc);
    while (x.length < cols) x.push('');
    return x;
  });
  const line = (r) => '| ' + r.join(' | ') + ' |';
  return [line(norm[0]), '| ' + Array(cols).fill('---').join(' | ') + ' |', ...norm.slice(1).map(line)].join('\n');
}

function renderMarkdown(md) {
  const text = String(md || '').replace(/^\uFEFF/, '');
  if (!text.trim()) return '';
  const table = parsePipeTable(text);
  if (table) return renderTableHtml(table);

  const lines = text.split(/\n/);
  const parts = [];
  let i = 0;
  const flushPara = (buf) => {
    const body = buf.join('\n');
    if (body) parts.push(`<p>${renderInline(body).replace(/\n/g, '<br>')}</p>`);
  };
  while (i < lines.length) {
    const line = lines[i];
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      parts.push(`<h${heading[1].length}>${renderInline(heading[2])}</h${heading[1].length}>`);
      i++;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i++;
      }
      parts.push('<ul>' + items.map((it) => `<li>${renderInline(it)}</li>`).join('') + '</ul>');
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      const start = Number(line.match(/^\s*(\d+)\./)[1]);
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      const startAttr = start > 1 ? ` start="${start}"` : '';
      parts.push(`<ol${startAttr}>` + items.map((it) => `<li>${renderInline(it)}</li>`).join('') + '</ol>');
      continue;
    }
    if (!line.trim()) {
      parts.push('<p><br></p>');
      i++;
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,3})\s+/.test(lines[i]) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
      buf.push(lines[i]);
      i++;
    }
    flushPara(buf);
  }
  return parts.join('');
}

function alignMarkdownShape(sourceText, translated) {
  const src = String(sourceText || '');
  let out = String(translated || '');
  const hm = src.match(/^(#{1,3})\s+/);
  if (hm && !/^(#{1,3})\s+/.test(out)) out = `${hm[1]} ${out.replace(/^#{1,3}\s+/, '')}`;
  return out;
}

function baselineOf(b, lang) {
  if (!reviewMode) return String(b[lang] ?? '');
  if (b['base_' + lang] !== undefined && b['base_' + lang] !== null) return String(b['base_' + lang]);
  return String(b['origin_' + lang] ?? '');
}

function renderSourceRedlineHTML(b, lang) {
  const orig = baselineOf(b, lang);
  const curr = String(b[lang] ?? '');
  if (sameIgnoringWhitespace(orig, curr)) return null;

  const tbOrig = orig ? parsePipeTable(orig) : null;
  const tbCurr = curr ? parsePipeTable(curr) : null;
  if (tbOrig || tbCurr) {
    const rO = tbOrig || [];
    const rC = tbCurr || [];
    const maxR = Math.max(rO.length, rC.length);
    const maxC = Math.max(...rO.map((r) => r.length), ...rC.map((r) => r.length), 1);
    const rowsHtml = [];
    for (let r = 0; r < maxR; r++) {
      const tag = r === 0 ? 'th' : 'td';
      const cells = [];
      for (let c = 0; c < maxC; c++) {
        cells.push(`<${tag} data-r="${r}" data-c="${c}">${diffInlineHTML(rO[r]?.[c] || '', rC[r]?.[c] || '')}</${tag}>`);
      }
      rowsHtml.push(`<tr>${cells.join('')}</tr>`);
    }
    return `<table><thead>${rowsHtml[0]}</thead><tbody>${rowsHtml.slice(1).join('')}</tbody></table>`;
  }

  if (orig && !curr) {
    const hm = orig.match(/^(#{1,3})\s+([\s\S]*)$/);
    const tag = hm ? `h${hm[1].length}` : 'p';
    return `<${tag}>${diffInlineHTML(hm ? hm[2] : orig, "")}</${tag}>`;
  }
  if (!orig && curr) {
    const hm = curr.match(/^(#{1,3})\s+([\s\S]*)$/);
    const tag = hm ? `h${hm[1].length}` : 'p';
    return `<${tag}>${diffInlineHTML("", hm ? hm[2] : curr)}</${tag}>`;
  }

  const hmC = curr.match(/^(#{1,3})\s+([\s\S]*)$/);
  const hmO = orig.match(/^(#{1,3})\s+([\s\S]*)$/);
  const tag = hmC ? `h${hmC[1].length}` : 'p';
  return `<${tag}>${diffInlineHTML(hmO ? hmO[2] : orig, hmC ? hmC[2] : curr)}</${tag}>`;
}

// ============================================================================
// Document State & Rendering
// ============================================================================
function allTextBlocks() {
  if (!project) return [];
  const seen = new Set();
  const out = [];
  const push = (b, isChrome) => {
    if (!b || b.image || seen.has(b.id)) return;
    seen.add(b.id);
    out.push({ b, isFooter: isChrome });
  };
  push(project.headerBlock, true);
  push(project.footerBlock, true);
  project.pages.forEach((p) => {
    (p.blocks || []).forEach((b) => push(b, false));
    if (!project.headerBlock) push(p.headerBlock, true);
    if (!project.footerBlock) push(p.footerBlock, true);
  });
  return out;
}

const LIBRARY_KEY = 'facing_clean_library_v1';
let warnedStorage = false;

function newDocId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function readLibrary() {
  const list = storageGet(LIBRARY_KEY);
  return Array.isArray(list) ? list : [];
}

function docPreview(p) {
  const lang = p.srcLang === 'zh' ? 'zh' : 'en';
  for (const page of p.pages || []) {
    for (const b of page.blocks || []) {
      const t = stripInlineMd(String(b[lang] || ''))
        .replace(/^#{1,3}\s+/, '')
        .replace(/\|/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (t) return t.slice(0, 46);
    }
  }
  return '空白文档';
}

function saveLibraryNow() {
  if (!project) return;
  if (!project.docId) project.docId = newDocId();
  const rec = {
    id: project.docId,
    name: project.name || '未命名文档',
    updatedAt: Date.now(),
    srcLang: project.srcLang,
    tgtLang: project.tgtLang,
    preview: docPreview(project),
    project,
  };
  const list = readLibrary().filter((d) => d.id !== rec.id);
  list.unshift(rec);
  const saved = storageSet(LIBRARY_KEY, list.slice(0, 24));
  storageSet('facing_clean_active_id', project.docId);
  if (!saved && !warnedStorage) {
    warnedStorage = true;
    toast('浏览器存储空间不足。当前编辑仍可导出。');
  }
}

function scheduleSaveSession() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (project) saveLibraryNow();
  }, 400);
}

function relTime(ts) {
  const d = Date.now() - Number(ts || 0);
  if (d < 60000) return '刚刚';
  if (d < 3600000) return `${Math.floor(d / 60000)} 分钟前`;
  if (d < 86400000) return `${Math.floor(d / 3600000)} 小时前`;
  const dt = new Date(ts);
  return `${dt.getMonth() + 1}月${dt.getDate()}日`;
}

function renderRecent() {
  const wrap = $('recentWrap');
  const list = $('recentList');
  if (!wrap || !list) return;
  const docs = readLibrary();
  if (!docs.length) {
    wrap.hidden = true;
    list.replaceChildren();
    return;
  }
  wrap.hidden = false;
  list.replaceChildren();
  for (const doc of docs) {
    const row = document.createElement('div');
    row.className = 'recent-item';
    row.tabIndex = 0;
    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = doc.name || '未命名文档';
    const meta = document.createElement('span');
    meta.className = 'recent-meta';
    const pair = doc.srcLang === 'zh' ? '中文 → English' : 'English → 中文';
    meta.textContent = `${pair} · ${relTime(doc.updatedAt)}`;
    const del = document.createElement('span');
    del.className = 'recent-del';
    del.textContent = '移除';
    del.onclick = (e) => {
      e.stopPropagation();
      storageSet(LIBRARY_KEY, readLibrary().filter((d) => d.id !== doc.id));
      renderRecent();
    };
    row.append(name, meta, del);
    row.onclick = () => openLibraryDoc(doc.id);
    row.onkeydown = (e) => {
      if (e.key === 'Enter') openLibraryDoc(doc.id);
    };
    list.append(row);
  }
}

function openLibraryDoc(id) {
  const doc = readLibrary().find((d) => d.id === id);
  if (!doc?.project) return;
  closeEditor();
  saveLibraryNow();
  docGeneration++;
  project = normalizeProject(JSON.parse(JSON.stringify(doc.project)));
  project.docId = doc.id;
  resetHistory();
  syncSavedEdits(true);
  storageSet('facing_clean_at_home_v1', false);
  renderWorkspace();
}

const clamp = (v, d, lo = 0, hi = 1200) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
const safeHex = (v, d = '#1f2329') => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : d);

function applyTypography(el, s = {}) {
  Object.assign(el.style, {
    fontSize: clamp(s.size, 11, 7.5, 36) * 1.18 + 'px',
    fontWeight: s.bold ? '700' : '400',
    fontStyle: s.italic ? 'italic' : 'normal',
    lineHeight: clamp(s.lineHeight, 1.55, 1.2, 2.3),
    marginTop: clamp(s.gap, 8, 0, 56) * 0.85 + 'px',
    marginLeft: clamp(s.indent, 0, 0, 160) + 'px',
  });
  if (theme !== 'night' && s.color && !['#1c2430', '#000000', '#1f2329'].includes(s.color.toLowerCase())) {
    el.style.color = safeHex(s.color);
  } else {
    el.style.color = '';
  }
}

function toggleMarkdownWrap(ta, marker) {
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const val = ta.value;
  const mLen = marker.length;

  // Check if selection is already wrapped with marker outside or inside
  if (start >= mLen && val.slice(start - mLen, start) === marker && val.slice(end, end + mLen) === marker) {
    ta.value = val.slice(0, start - mLen) + val.slice(start, end) + val.slice(end + mLen);
    ta.setSelectionRange(start - mLen, end - mLen);
    return;
  }
  const sel = val.slice(start, end);
  if (sel.length >= mLen * 2 && sel.startsWith(marker) && sel.endsWith(marker)) {
    const inner = sel.slice(mLen, sel.length - mLen);
    ta.value = val.slice(0, start) + inner + val.slice(end);
    ta.setSelectionRange(start, start + inner.length);
    return;
  }
  ta.value = val.slice(0, start) + marker + sel + marker + val.slice(end);
  if (sel.length > 0) {
    ta.setSelectionRange(start + mLen, end + mLen);
  } else {
    ta.setSelectionRange(start + mLen, start + mLen);
  }
}

function handleMarkdownEnter(e, ta) {
  const pos = ta.selectionStart;
  if (pos !== ta.selectionEnd) return false;
  const before = ta.value.slice(0, pos);
  const after = ta.value.slice(pos);
  const lineStart = before.lastIndexOf('\n') + 1;
  const currentLine = before.slice(lineStart);

  // Bullet list continuation: "- item" or "* item"
  const bulletMatch = currentLine.match(/^(\s*)([-*+])\s+(.*)$/);
  if (bulletMatch) {
    e.preventDefault();
    const [, indent, sym, rest] = bulletMatch;
    if (!rest.trim()) {
      // Empty list item -> exit list cleanly
      ta.value = ta.value.slice(0, lineStart) + after;
      ta.setSelectionRange(lineStart, lineStart);
    } else {
      const insert = `\n${indent}${sym} `;
      ta.value = before + insert + after;
      ta.setSelectionRange(pos + insert.length, pos + insert.length);
    }
    return true;
  }

  // Ordered list continuation: "1. item"
  const numMatch = currentLine.match(/^(\s*)(\d+)\.\s+(.*)$/);
  if (numMatch) {
    e.preventDefault();
    const [, indent, numStr, rest] = numMatch;
    if (!rest.trim()) {
      ta.value = ta.value.slice(0, lineStart) + after;
      ta.setSelectionRange(lineStart, lineStart);
    } else {
      const nextNum = Number(numStr) + 1;
      const insert = `\n${indent}${nextNum}. `;
      ta.value = before + insert + after;
      ta.setSelectionRange(pos + insert.length, pos + insert.length);
    }
    return true;
  }
  return false;
}

function showWelcome() {
  closeEditor();
  if (project) saveLibraryNow();
  storageSet('facing_clean_at_home_v1', true);
  docGeneration++;
  fullJob = null;
  cancelEditRequests();
  project = null;
  snapshots = [];
  historyIndex = -1;
  $('workspace').hidden = true;
  $('welcome').hidden = false;
  $('docCluster').hidden = true;
  $('translateBtn').hidden = true;
  $('reviewBtn').hidden = true;
  FacingProof.onLayout();
  FacingProof.updateButton();
  $('historyCluster').hidden = true;
  updateHistoryButtons();
  $('exportWrap').hidden = true;
  $('exportMenu').hidden = true;
  setLiveStatus('');
  setProgress(null);
  renderRecent();
}

// ============================================================================
// Import & Export Handlers
// ============================================================================
const projectFileFormat = 'facing-project';

function saveProjectFile() {
  if (!project) return;
  closeEditor();
  $('exportMenu').hidden = true;
  const { name, srcLang, pages, headerBlock, footerBlock, restorePoint } = project;
  const payload = { format: projectFileFormat, version: 1,
    document: { name, srcLang, pages, headerBlock, footerBlock, restorePoint } };
  const file = new Blob([JSON.stringify(payload)], { type: 'application/json;charset=utf-8' });
  const title = String(name || 'Facing').replace(/\.[^.]+$/, '') || 'Facing';
  downloadBlob(title + '.facing', file);
  toast('Facing 项目已保存');
}

async function readProjectFile(file) {
  if (file.size > 128 * 1024 * 1024) throw new Error('Facing 项目文件超过 128 MB。');
  let pack;
  try {
    pack = JSON.parse((await file.text()).replace(/^﻿/, ''));
  } catch {
    throw new Error('Facing 项目文件无法读取。');
  }
  if (pack?.format !== projectFileFormat || pack.version !== 1 || !Array.isArray(pack.document?.pages)) {
    throw new Error('Facing 项目文件格式不受支持。');
  }
  return pack.document;
}

async function importDocumentFile(file) {
  const fd = new FormData();
  fd.append('file', file);
  const response = await fetch('/api/import', { method: 'POST', body: fd });
  if (response.ok) return response.json();
  let detail = '导入失败';
  try {
    detail = (await response.json()).detail || detail;
  } catch {}
  throw new Error(detail);
}

async function handleFileImport(file) {
  if (!file) return;
  closeEditor();
  saveLibraryNow();
  const generation = ++docGeneration;
  fullJob = null;
  cancelEditRequests();
  setProgress(25);
  setLiveStatus('正在解析文档…', true);

  try {
    const isProject = /\.facing$/i.test(file.name);
    const data = isProject ? await readProjectFile(file) : await importDocumentFile(file);
    if (generation !== docGeneration) return;
    project = normalizeProject(data);
    project.docId = newDocId();
    resetHistory();
    storageSet('facing_clean_at_home_v1', false);
    saveLibraryNow();
    setProgress(null);
    await renderWorkspace();

    if (project.warnings?.length) {
      toast(project.warnings[0]);
    }

    if (isProject) {
      toast('已打开 Facing 项目');
      return;
    }

    // Automatically kick off full translation upon import!
    const sl = srcLang();
    const tl = tgtLang();
    const needsTranslation = allTextBlocks().some(({ b }) => unitsIn(b).some(address => {
      const { unit } = findUnit(project, address);
      return unit[sl].trim() && !unit[tl].trim();
    }));
    if (needsTranslation) {
      if (config.key) {
        startFullTranslation(false);
      } else {
        pendingAutoTranslateAfterApi = true;
        openApiModal('文档已导入！填入 API Key 保存后，将立即为您自动翻译全文。');
      }
    }
  } catch (err) {
    if (generation !== docGeneration) return;
    setProgress(null);
    setLiveStatus('');
    toast(err.message || '无法解析该文件');
  }
}

let exportChoice = { lang: 'zh', fmt: 'pdf', edition: 'clean' };
let reviewMode = true;

function toggleReviewMode() {
  reviewMode = !reviewMode;
  if (project) renderWorkspace();
}

function redlineMarkdown(oldText, newText) {
  const oldS = stripInlineMd(oldText);
  const newS = stripInlineMd(newText);
  if (sameIgnoringWhitespace(oldS, newS)) return newText;
  return formatRevision(revisionParts(oldS, newS), text => text,
    (type, text) => type === 'del' ? '~~' + text + '~~' : '**' + text + '**');
}

function markdownGrid(grid, lang, edition) {
  const cellText = cell => {
    const value = cell[lang] || '';
    const shown = edition === 'redline' ? redlineMarkdown(cell['base_' + lang], value) : value;
    return cell.line ? [shown, '________'].filter(Boolean).join(' ') : shown;
  };
  return tableRowsToMarkdown(grid.rows.map(row => row.map(cellText)));
}

function projectToMarkdown(doc, lang, edition) {
  const chunks = [];
  for (const page of doc.pages || []) {
    for (const b of page.blocks || []) {
      if (b.image) continue;
      if (b.grid) {
        chunks.push(markdownGrid(b.grid, lang, edition));
        continue;
      }
      const md = String(b[lang] || '').trim();
      const base = String(b['base_' + lang] ?? b['origin_' + lang] ?? '').trim();
      if (edition === 'redline') {
        if (!md && !base) continue;
        const heading = (md || base).match(/^(#{1,6} )/);
        chunks.push((heading?.[1] || '') + redlineMarkdown(base, md).replace(/^(#{1,6} )/, ''));
      } else if (md) {
        chunks.push(md);
      }
    }
  }
  return chunks.join('\n\n') + '\n';
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function syncExportSegs() {
  document.querySelectorAll('#exportLang button').forEach((b) => b.classList.toggle('on', b.dataset.lang === exportChoice.lang));
  document.querySelectorAll('#exportFmt button').forEach((b) => b.classList.toggle('on', b.dataset.fmt === exportChoice.fmt));
  document.querySelectorAll('#exportEdition button').forEach((b) => b.classList.toggle('on', b.dataset.edition === exportChoice.edition));
}

async function runExport() {
  closeEditor();
  $('exportMenu').hidden = true;
  if (!project) return;
  const { lang, fmt, edition } = exportChoice;
  const baseName = (project.name || 'Document').replace(/\.(pdf|docx|doc|md|markdown|txt)$/i, '');
  const langTag = lang === 'zh' ? '中文' : 'English';
  const editionTag = edition === 'redline' ? '_修订版' : '';
  if (fmt === 'md') {
    const text = projectToMarkdown(project, lang, edition);
    downloadBlob(`${baseName}_${langTag}${editionTag}.md`, new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    toast((lang === 'zh' ? '中文' : '英文') + (edition === 'redline' ? '修订版 Markdown 已导出' : ' Markdown 已导出'));
    return;
  }
  if (fmt === 'pdf') {
    const wantReview = edition === 'redline';
    const previousReview = reviewMode;
    if (reviewMode !== wantReview) {
      reviewMode = wantReview;
      await renderWorkspace();
    }
    document.body.classList.remove('print-src', 'print-tgt');
    document.body.classList.add(lang === srcLang() ? 'print-src' : 'print-tgt');
    window.addEventListener('afterprint', function restorePrint() {
      window.removeEventListener('afterprint', restorePrint);
      document.body.classList.remove('print-src', 'print-tgt');
      if (reviewMode !== previousReview) {
        reviewMode = previousReview;
        if (project) renderWorkspace();
      }
    });
    setProgress(null);
    updateTopSummary();
    window.print();
    toast('在打印窗口选择“另存为 PDF”。导出的是这一侧当前的纸页。');
    return;
  }
  const label = fmt === 'docx' ? 'Word' : 'PDF';
  setProgress(35);
  setLiveStatus(`正在生成 ${label}…`, true);
  try {
    const r = await apiPost('export', { lang, mode: edition === 'redline' ? 'redline' : 'clean', format: fmt === 'docx' ? 'docx' : 'pdf', project });
    downloadBlob(`${baseName}_${langTag}${editionTag}.${fmt === 'docx' ? 'docx' : 'pdf'}`, await r.blob());
    toast((lang === 'zh' ? '中文' : '英文') + (edition === 'redline' ? '修订版 ' : ' ') + label + ' 已导出');
  } catch (err) {
    toast(err.message || label + ' 导出失败');
  } finally {
    setProgress(null);
    updateTopSummary();
  }
}

// ============================================================================
// API Configuration Modal
// ============================================================================

function refreshApiBadges() {
  const pInfo = PROVIDERS[config.provider] || PROVIDERS.deepseek;
  const ready = pInfo.machine && config.provider === 'baidu' ? Boolean(config.key && config.appId) : Boolean(config.key);
  const pill = $('apiBtn');
  pill.className = ready ? 'api-pill ready' : 'api-pill unconfigured';
  $('apiLabel').textContent = ready ? pInfo.label : '配置 API';

  const hint = $('welcomeApiHint');
  const detail = pInfo.machine ? '' : ` (${config.model || pInfo.model})`;
  hint.textContent = ready
    ? `✓ 已连接 ${pInfo.label}${detail} · 点击修改`
    : '尚未配置 API Key · 点击 30 秒完成配置';
}

function syncProviderFormUI(resetModel = false) {
  const p = $('providerSelect').value;
  const info = PROVIDERS[p] || PROVIDERS.deepseek;
  $('providerHelp').innerHTML = info.tip;
  $('customUrlWrap').hidden = p !== 'custom';
  $('appIdWrap').hidden = p !== 'baidu';
  $('modelWrap').hidden = Boolean(info.machine);
  $('keyLabel').textContent = p === 'baidu' ? '密钥' : 'API Key';
  $('apiKeyInput').placeholder = p === 'baidu' ? '百度翻译密钥' : p === 'google' ? 'Google API Key' : '粘贴 sk-...';
  $('modelInput').placeholder = info.model || '例如 deepseek-chat';
  if (resetModel) $('modelInput').value = info.model || '';
}

function requestCustomHost(baseUrl) {
  if (!globalThis.chrome?.permissions?.request) return Promise.resolve(true);
  let parsed;
  try { parsed = new URL(String(baseUrl || '').trim()); }
  catch { return Promise.reject(new Error('自定义接口仅支持 https:// 开头的公网地址')); }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return Promise.reject(new Error('自定义接口仅支持 https:// 开头的公网地址'));
  }
  return chrome.permissions.request({ origins: [`${parsed.origin}/*`] }).then((granted) => {
    if (!granted) throw new Error('未允许访问该接口地址，无法继续。');
    return true;
  });
}

function openApiModal(customNote = '') {
  $('apiModalNote').textContent = customNote || '保存后，下次用同一浏览器打开 Facing 时会自动加载此配置。';
  $('providerSelect').value = config.provider || 'deepseek';
  $('apiKeyInput').value = config.key || '';
  $('appIdInput').value = config.appId || '';
  $('baseUrlInput').value = config.baseUrl || '';
  syncProviderFormUI(false);
  $('modelInput').value = config.model || PROVIDERS[config.provider]?.model || '';
  $('testResult').hidden = true;
  $('apiDialog').showModal();
}

// ============================================================================
// Event Wiring & Startup
// ============================================================================

function init() {
  // Load theme
  const savedTheme = storageGet('facing_clean_theme_v1');
  if (THEMES.includes(savedTheme)) theme = savedTheme;
  document.documentElement.dataset.theme = theme;

  const savedConfig = storageGet(API_CONFIG_KEY);
  if (savedConfig && Object.hasOwn(PROVIDERS, savedConfig.provider)) {
    const { provider, model, baseUrl, key, appId } = savedConfig;
    config = {
      provider, model: typeof model === 'string' ? model : PROVIDERS[provider].model,
      baseUrl: typeof baseUrl === 'string' ? baseUrl : '',
      key: typeof key === 'string' ? key : '',
      appId: typeof appId === 'string' ? appId : '',
    };
  }
  refreshApiBadges();
  $('reviewBtn').onclick = toggleReviewMode;
  $('undoBtn').onclick = () => { closeEditor(); undoDocument(); };
  $('redoBtn').onclick = () => { closeEditor(); redoDocument(); };
  $('restoreBtn').onclick = () => { closeEditor(); restoreDocument(); };
  bindWorkspace();
  FacingProof.bind();

  // Topbar & Welcome buttons
  $('brandHome').onclick = showWelcome;
  $('openBtn').onclick = () => $('fileInput').click();
  $('chooseBtn').onclick = (e) => {
    e.stopPropagation();
    $('fileInput').click();
  };
  $('dropZone').onclick = () => $('fileInput').click();
  $('fileInput').onchange = (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) handleFileImport(f);
  };

  $('translateBtn').onclick = () => startFullTranslation(false);

  // Global drag-and-drop (works on both Welcome and Workspace)
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    $('dropZone')?.classList.add('dragover');
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) $('dropZone')?.classList.remove('dragover');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    $('dropZone')?.classList.remove('dragover');
    const f = e.dataTransfer?.files?.[0];
    if (f) handleFileImport(f);
  });

  $('exportBtn').onclick = (e) => {
    e.stopPropagation();
    const opening = $('exportMenu').hidden;
    if (opening && project) {
      exportChoice.lang = tgtLang();
      exportChoice.fmt = exportChoice.fmt || 'pdf';
      syncExportSegs();
    }
    $('exportMenu').hidden = !opening;
  };
  document.querySelectorAll('#exportLang button').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      exportChoice.lang = btn.dataset.lang;
      syncExportSegs();
    };
  });
  document.querySelectorAll('#exportFmt button').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      exportChoice.fmt = btn.dataset.fmt;
      syncExportSegs();
    };
  });
  document.querySelectorAll('#exportEdition button').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      exportChoice.edition = btn.dataset.edition === 'redline' ? 'redline' : 'clean';
      syncExportSegs();
    };
  });
  $('saveProjectBtn').onclick = (e) => {
    e.stopPropagation();
    saveProjectFile();
  };
  $('exportGo').onclick = (e) => {
    e.stopPropagation();
    runExport();
  };
  document.addEventListener('click', (e) => {
    if (!$('exportWrap').contains(e.target)) $('exportMenu').hidden = true;
  });

  // Theme cycle
  $('themeBtn').onclick = () => {
    theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
    document.documentElement.dataset.theme = theme;
    storageSet('facing_clean_theme_v1', theme);
    if (project) renderWorkspace();
  };

  // API Modal events
  $('apiBtn').onclick = () => openApiModal();
  $('welcomeApiHint').onclick = () => openApiModal();
  $('closeApiBtn').onclick = () => {
    pendingAutoTranslateAfterApi = false;
    $('apiDialog').close();
  };
  $('providerSelect').onchange = () => syncProviderFormUI(true);
  $('toggleKeyBtn').onclick = () => {
    const inp = $('apiKeyInput');
    const isPwd = inp.type === 'password';
    inp.type = isPwd ? 'text' : 'password';
    $('toggleKeyBtn').textContent = isPwd ? '隐藏' : '显示';
  };

  $('testApiBtn').onclick = async () => {
    const msg = $('testResult');
    const p = $('providerSelect').value;
    const allow = p === 'custom' ? requestCustomHost($('baseUrlInput').value) : Promise.resolve(true);
    msg.hidden = false;
    msg.className = 'test-msg';
    msg.textContent = '正在测试连接…';
    try {
      await allow;
      const res = await (
        await apiPost('test_connection', {
          provider: p,
          key: $('apiKeyInput').value.trim(),
          appId: $('appIdInput').value.trim(),
          baseUrl: $('baseUrlInput').value.trim(),
          model: $('modelInput').value.trim() || PROVIDERS[p]?.model || '',
        })
      ).json();
      msg.className = 'test-msg ok';
      msg.textContent = `✓ 连接成功（${res.model} · ${res.latencyMs}ms）`;
    } catch (err) {
      msg.className = 'test-msg err';
      msg.textContent = err.message;
    }
  };

  $('apiForm').onsubmit = async (e) => {
    e.preventDefault();
    const p = $('providerSelect').value;
    const allow = p === 'custom' ? requestCustomHost($('baseUrlInput').value) : Promise.resolve(true);
    try {
      await allow;
    } catch (err) {
      toast(err.message || '未允许访问该接口地址');
      return;
    }
    config = {
      provider: p,
      key: $('apiKeyInput').value.trim(),
      appId: $('appIdInput').value.trim(),
      baseUrl: $('baseUrlInput').value.trim(),
      model: $('modelInput').value.trim() || PROVIDERS[p]?.model || '',
    };
    if (!storageSet(API_CONFIG_KEY, config)) {
      toast('浏览器未能保存 API 配置，本次仍可使用。');
    }
    refreshApiBadges();
    $('apiDialog').close();
    FacingProof.settingsChanged();

    if (config.key && project) {
      syncSavedEdits(false);
      if (pendingAutoTranslateAfterApi) {
        pendingAutoTranslateAfterApi = false;
        startFullTranslation(false);
      }
    }
  };

  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || !project) return;
    const typing = e.target?.closest?.('.seamless-editor, .cell-editing, input, textarea');
    if (typing) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) {
      e.preventDefault();
      undoDocument();
    } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
      e.preventDefault();
      redoDocument();
    }
  });

  window.addEventListener('pagehide', () => {
    closeEditor();
    saveLibraryNow();
  });

  const privacyDialog = $('privacyDialog');
  privacyDialog.addEventListener('cancel', (event) => event.preventDefault());
  $('privacyAgree').onclick = () => {
    storageSet('facing_privacy_consent_v1', true);
    privacyDialog.close();
    restoreSession();
  };
  if (storageGet('facing_privacy_consent_v1')) restoreSession();
  else privacyDialog.showModal();
}

function restoreSession() {
  const saved = readLibrary().find(item => item.id === storageGet('facing_clean_active_id'))?.project;
  if (!storageGet('facing_clean_at_home_v1') && saved?.pages) {
    try {
      project = normalizeProject(saved);
      resetHistory();
      syncSavedEdits(true);
      renderWorkspace();
    } catch {
      project = null;
    }
  }
  renderRecent();
}
