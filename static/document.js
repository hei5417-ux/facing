const cloneDocument = value => structuredClone(value);
const bothLanguages = ['en', 'zh'];
const activeEdits = new Map();
const revisionProtocol = 3;
const blockIndexes = new WeakMap();
let editor = null;
const editIssues = new WeakMap();
let renderFrame = 0;
let fullJob = null;

function cancelEditRequest(token) {
  const request = activeEdits.get(token);
  if (!request) return false;
  activeEdits.delete(token);
  request.abort();
  return true;
}

function cancelEditRequests() {
  for (const token of activeEdits.keys()) cancelEditRequest(token);
}

function cancelRemoteWork() {
  fullJob = null;
  cancelEditRequests();
  if (project) setProgress(null);
}
let snapshots = [];
let historyIndex = -1;

function normalizeProject(doc) {
  if (!Array.isArray(doc?.pages) || !doc.pages.length) throw new Error('文档格式不正确');
  doc.srcLang = doc.srcLang === 'zh' ? 'zh' : 'en';
  doc.tgtLang = otherLang(doc.srcLang);
  const ids = new Set();
  const defaults = unit => {
    for (const lang of bothLanguages) {
      unit[lang] = String(unit[lang] ?? '');
      unit['base_' + lang] = String(unit['base_' + lang] ?? unit['origin_' + lang] ?? unit[lang]);
    }
  };
  const migrate = b => {
    if (!b.id || ids.has(b.id)) b.id = newDocId();
    ids.add(b.id);
    defaults(b);
    if (!b.grid && !b.image) {
      const sl = doc.srcLang;
      const tl = doc.tgtLang;
      const source = parsePipeTable(b[sl]);
      const target = parsePipeTable(b[tl]);
      const compatible = (a, other) => !other || (a.length === other.length &&
        a.every((row, i) => row.length === other[i].length));
      if (source && (!b[tl].trim() || target) && compatible(source, target)) {
        const sourceBase = parsePipeTable(b['base_' + sl]);
        const targetBase = parsePipeTable(b['base_' + tl]);
        b.grid = { markdown: true, cols: b.style?.tableColumns || [], width: b.style?.tableWidth,
          rows: source.map((row, r) => row.map((text, c) => ({
          span: 1, [sl]: text, [tl]: target?.[r]?.[c] ?? '',
          ['base_' + sl]: sourceBase?.[r]?.[c] ?? text,
          ['base_' + tl]: targetBase?.[r]?.[c] ?? target?.[r]?.[c] ?? '',
        }))) };
      }
    }
    if (b.grid) {
      b.grid.rows.forEach(row => row.forEach(defaults));
      updateGridText(b);
    }
    return b;
  };
  const template = doc.pages[0];
  doc.headerBlock ||= doc.pages.find(page => page.headerBlock)?.headerBlock || null;
  doc.footerBlock ||= doc.pages.find(page => page.footerBlock)?.footerBlock || null;
  const byId = new Map();
  const body = doc.pages.flatMap(page => (page.blocks || []).filter(b => {
    if (!b.id) return true;
    const previous = byId.get(b.id);
    if (previous && previous.en === b.en && previous.zh === b.zh && previous.image === b.image &&
        JSON.stringify(previous.grid) === JSON.stringify(b.grid)) return false;
    byId.set(b.id, b);
    return true;
  }));
  doc.pages = [{
    width: template.width, height: template.height, top: template.top, right: template.right, left: template.left,
    boxes: doc.pages.flatMap(page => page.boxes || []),
    blocks: body.map(migrate),
  }];
  if (doc.headerBlock) migrate(doc.headerBlock);
  if (doc.footerBlock) migrate(doc.footerBlock);
  if (doc.restorePoint) {
    const original = doc.restorePoint;
    doc.restorePoint = null;
    const baseline = normalizeProject({ ...original, srcLang: doc.srcLang, name: doc.name });
    doc.restorePoint = { pages: baseline.pages, headerBlock: baseline.headerBlock, footerBlock: baseline.footerBlock };
  }
  return doc;
}

function updateGridText(block) {
  if (!block.grid) return;
  for (const lang of bothLanguages) block[lang] = gridToMarkdown(block.grid, lang);
}

function bodyBlocks(doc = project) {
  return doc?.pages[0]?.blocks || [];
}

function findUnit(doc, address) {
  if (!doc) return null;
  const blocks = bodyBlocks(doc);
  if (!blockIndexes.has(blocks)) blockIndexes.set(blocks, new Map(blocks.map(block => [block.id, block])));
  const block = doc.headerBlock?.id === address.id ? doc.headerBlock
    : doc.footerBlock?.id === address.id ? doc.footerBlock
    : blockIndexes.get(blocks).get(address.id);
  if (!block) return null;
  const unit = address.r == null ? block : block.grid?.rows[address.r]?.[address.c];
  return unit ? { block, unit } : null;
}

function unitsIn(block) {
  if (!block.grid) return [{ id: block.id }];
  return block.grid.rows.flatMap((row, r) => row.map((_, c) => ({ id: block.id, r, c })));
}

function projectSnap() {
  return cloneDocument({ pages: project.pages, headerBlock: project.headerBlock, footerBlock: project.footerBlock });
}

function resetHistory() {
  closeEditor(false);
  cancelRemoteWork();
  snapshots = [projectSnap()];
  historyIndex = 0;
  updateHistoryButtons();
}

function recordEdit(change) {
  if (!project || !change()) return;
  snapshots.splice(historyIndex + 1);
  snapshots.push(projectSnap());
  if (snapshots.length > 60) snapshots.shift();
  historyIndex = snapshots.length - 1;
  changedDocument();
}

function changedDocument() {
  FacingProof.changed();
  scheduleSaveSession();
  scheduleLayout();
  updateHistoryButtons();
  updateTopSummary();
}

function updateHistoryButtons() {
  $('undoBtn').disabled = !project || historyIndex <= 0;
  $('redoBtn').disabled = !project || historyIndex >= snapshots.length - 1;
  $('restoreBtn').disabled = !project?.restorePoint;
}

function navigateHistory(index) {
  if (!project || index < 0 || index >= snapshots.length || index === historyIndex) return;
  closeEditor(false);
  cancelRemoteWork();
  historyIndex = index;
  Object.assign(project, cloneDocument(snapshots[historyIndex]));
  changedDocument();
}

function undoDocument() { navigateHistory(historyIndex - 1); }
function redoDocument() { navigateHistory(historyIndex + 1); }
function restoreDocument() {
  if (!project?.restorePoint) return;
  closeEditor(false);
  cancelRemoteWork();
  recordEdit(() => {
    Object.assign(project, cloneDocument(project.restorePoint));
    return true;
  });
}

function revertBlock(block) {
  recordEdit(() => {
    const fresh = findUnit(project, { id: block.id })?.block;
    if (!fresh) return false;
    for (const address of unitsIn(fresh)) {
      const { unit } = findUnit(project, address);
      for (const lang of bothLanguages) unit[lang] = unit['base_' + lang] || '';
      delete unit.pending;
    }
    updateGridText(fresh);
    return true;
  });
}

function configPayload(target) {
  return { provider: config.provider, model: config.model, baseUrl: config.baseUrl,
    key: config.key, appId: config.appId, target };
}

async function translationMap(blocks, target, context = '', settings = configPayload(target), signal) {
  const response = await apiPost('translate', {
    ...settings, context, blocks, revision: !!signal,
  }, signal);
  const result = await response.json();
  return new Map((result.translations || []).filter(row => !row.warning).map(row => [row.id, row.text]));
}

function applyCounterpart(address, token, value) {
  const current = findUnit(project, address);
  if (current?.unit.pending?.token !== token) return;
  function apply(doc) {
    const result = findUnit(doc, address);
    if (result?.unit.pending?.token !== token) return;
    const { unit, block } = result;
    unit[otherLang(unit.pending.from)] = value;
    delete unit.pending;
    updateGridText(block);
  }
  apply(project);
  snapshots.forEach(apply);
  changedDocument();
}

function isTemporarySyncError(error) {
  return [408, 429, 500, 502, 503, 504].includes(error.status);
}

async function syncEdit(address, localOnly = false) {
  const pending = findUnit(project, address)?.unit.pending;
  if (!pending || activeEdits.has(pending.token) || pending.conflict) return;
  const { before, after: rawAfter, counterpart, from, token } = pending;
  const to = otherLang(from);
  const originalEdits = FacingEdits.changes(before, rawAfter, pending.delta);
  const after = from === 'zh' ? FacingEdits.completeChineseWords(before, rawAfter, originalEdits) : rawAfter;
  const edits = after === rawAfter ? originalEdits : FacingEdits.changes(before, after);
  function issue(kind, message) {
    editIssues.set(pending, { kind, message });
    scheduleLayout();
  }
  const needsTranslation = !counterpart.trim() && !!after.trim() && (after !== rawAfter ||
    edits.some(edit => edit.added.trim() || edit.removed.trim()));
  const plans = needsTranslation ? [{ full: true, translate: after }] : edits.map(edit => {
    const changed = before.slice(0, edit.start) + edit.added + before.slice(edit.end);
    return FacingEdits.localPlan(before, changed, counterpart, edit, to);
  });
  function rangeFrom(value) {
    if (value === counterpart) return false;
    if (typeof value !== 'string') return null;
    const { start, end, added } = FacingEdits.difference(counterpart, value);
    return { start, end, replacement: added };
  }
  function commit(ranges) {
    const value = FacingEdits.applyRanges(counterpart, ranges.filter(Boolean));
    if (value === null) return false;
    applyCounterpart(address, token, value);
    return true;
  }
  const isLocal = plan => plan && (plan.range || 'value' in plan);
  const plannedRange = plan => plan.range || rangeFrom(plan.value);
  if (plans.every(isLocal) && commit(plans.map(plannedRange))) return;
  if (localOnly) return;
  if (!config.key) {
    issue('config', '配置翻译接口后可同步这处修订。');
    return;
  }
  pending.revisionProtocol = revisionProtocol;
  scheduleSaveSession();
  const settings = configPayload(to);
  const identity = project;
  const request = new AbortController();
  const isCurrent = () => project === identity && activeEdits.get(token) === request &&
    findUnit(project, address)?.unit.pending === pending;
  async function retryTemporary(run) {
    try {
      return await run();
    } catch (error) {
      if (!isCurrent() || !isTemporarySyncError(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, error.status === 429 ? 3000 : 700));
      if (!isCurrent()) throw error;
      return run();
    }
  }
  editIssues.delete(pending);
  activeEdits.set(token, request);
  updateTopSummary();
  scheduleLayout();
  try {
    const plan = plans.length === 1 ? plans[0] : null;
    let value;
    if (plan?.full && plan.translate) {
      const result = await retryTemporary(() =>
        translationMap([{ id: 'fragment', text: plan.translate }], to, '', settings, request.signal));
      value = { text: result.get('fragment') };
    } else {
      const context = FacingEdits.revisionContext(before, counterpart, edits, from, to);
      const ask = repair => retryTemporary(async () => {
        const result = await (await apiPost('align_edit', {
          ...settings, before, after, counterpart, context, repair,
        }, request.signal)).json();
        if (result?.status === 'unavailable') return { reason: result.reason, terminal: true };
        if (result?.status === 'invalid') return { reason: result.reason };
        return FacingEdits.revisionResult(before, after, counterpart, edits, context, result);
      });
      value = await ask();
      if (typeof value.text !== 'string' && !value.terminal && isCurrent()) value = await ask(value.reason);
    }
    if (!isCurrent()) return;
    if (typeof value.text === 'string') applyCounterpart(address, token, value.text);
    else issue('unavailable', value.reason || '这处修订未能自动同步。');
  } catch (error) {
    if (!isCurrent()) return;
    const kind = isTemporarySyncError(error) ? 'retry' :
      [400, 401, 402, 403, 404].includes(error.status) ? 'config' : 'unavailable';
    issue(kind, error.message || '这处修订同步失败。');
  } finally {
    if (activeEdits.get(token) === request) {
      activeEdits.delete(token);
      if (project === identity) {
        updateTopSummary();
        scheduleLayout();
      }
    }
  }
}

function syncSavedEdits(localOnly) {
  const identity = project;
  const queued = allTextBlocks().flatMap(({ b }) => pendingUnits(b));
  void (async () => {
    for (const { address, unit } of queued) {
      if (project !== identity) return;
      const migrate = config.key && unit.pending && unit.pending.revisionProtocol !== revisionProtocol;
      await syncEdit(address, localOnly && !migrate);
    }
  })();
}

function submitText(address, lang, value, manualToken, hint) {
  const current = findUnit(project, address);
  if (!current) return;
  const { block, unit } = current;
  if (manualToken) {
    if (unit.pending?.token !== manualToken) return;
    recordEdit(() => {
      unit[lang] = value;
      cancelEditRequest(manualToken);
      delete unit.pending;
      updateGridText(block);
      return true;
    });
    return;
  }
  const previous = unit[lang];
  if (previous === value) return;
  const other = otherLang(lang);
  recordEdit(() => {
    const queued = unit.pending;
    if (queued) cancelEditRequest(queued.token);
    const before = queued?.from === lang ? queued.before : previous;
    if (value === before && queued?.from === lang && !queued.conflict) {
      delete unit.pending;
    } else {
      unit.pending = { token: crypto.randomUUID(), from: lang, before, after: value,
        counterpart: unit[other], delta: !queued ? FacingEdits.fromSelection(before, value, hint) : null,
        conflict: !!queued && (queued.from !== lang || !!queued.conflict) };
    }
    unit[lang] = value;
    if (value) delete block.keepBlank;
    updateGridText(block);
    return true;
  });
  void syncEdit(address);
}

async function startFullTranslation() {
  if (!project) return;
  if (fullJob) {
    fullJob.stop = true;
    return;
  }
  if (!config.key) {
    pendingAutoTranslateAfterApi = true;
    openApiModal('配置翻译接口后开始全文对译。');
    return;
  }
  const identity = project;
  const from = srcLang();
  const to = tgtLang();
  const entries = allTextBlocks().flatMap(({ b }) => unitsIn(b)).flatMap(address => {
    const { unit } = findUnit(project, address);
    return !unit.pending && unit[from].trim() ? [{ address, text: unit[from], before: unit[to] }] : [];
  });
  const needed = entries.filter(entry => !entry.before.trim());
  if (!entries.length) return;
  if (!needed.length && !window.confirm('重译会更新整份文档的译文。可以通过撤销恢复当前稿面。继续吗？')) return;
  const targets = needed.length ? needed : entries;
  const context = entries.slice(0, 8).map(entry => entry.text).join('\n').slice(0, 2400);
  const establishingBaseline = needed.length > 0 && !project.restorePoint;
  const operation = { stop: false };
  fullJob = operation;
  updateTopSummary();
  let completed = 0;
  let failed = 0;
  try {
    const changes = [];
    let error = null;
    for (let offset = 0; offset < targets.length && !operation.stop; ) {
      const group = [];
      let size = 0;
      while (offset < targets.length && group.length < 18) {
        const item = targets[offset];
        if (group.length && size + item.text.length > 12000) break;
        offset++;
        if (item.text.length > 45000) {
          failed++;
          continue;
        }
        group.push(item);
        size += item.text.length;
      }
      if (!group.length) continue;
      let translations;
      try {
        translations = await translationMap(group.map((item, i) => ({
          id: String(i), text: item.text,
        })), to, context);
      } catch (err) {
        error = err;
        break;
      }
      if (project !== identity || fullJob !== operation) return;
      if (operation.stop) break;
      group.forEach((item, i) => {
        const translated = translations.get(String(i));
        if (typeof translated === 'string' && translated.trim()) {
          changes.push({ ...item, translated: alignMarkdownShape(item.text, translated) });
        } else failed++;
      });
      completed += group.length;
      setProgress(Math.round(completed / targets.length * 100));
      setLiveStatus('正在对译 ' + completed + ' / ' + targets.length + '…', true);
    }
    if (project !== identity || fullJob !== operation) return;
    recordEdit(() => {
      let applied = 0;
      const grids = new Set();
      for (const { address, text, before, translated } of changes) {
        const result = findUnit(project, address);
        if (!result || result.unit.pending || result.unit[from] !== text || result.unit[to] !== before) continue;
        const { unit, block } = result;
        if (unit[to] === translated) continue;
        unit[to] = translated;
        if (!before.trim() && !unit['base_' + to].trim()) unit['base_' + to] = translated;
        if (block.grid) grids.add(block);
        applied++;
      }
      grids.forEach(updateGridText);
      return applied > 0;
    });
    if (establishingBaseline && !error && !failed && !operation.stop &&
        entries.every(({ address, text }) => {
          const unit = findUnit(project, address)?.unit;
          return unit?.[from] === text && !unit.pending && unit[to].trim();
        })) {
      project.restorePoint = projectSnap();
      scheduleSaveSession();
    }
    if (error) toast(error.message || '对译中断，已保存完成的译文');
    if (failed) toast('有 ' + failed + ' 处未取得译文，可再次点击「开始对译」');
  } catch (err) {
    if (project === identity && fullJob === operation) toast(err.message || '对译中断，可重试');
  } finally {
    if (fullJob === operation) {
      fullJob = null;
      setProgress(null);
      updateTopSummary();
    }
  }
}

function pendingUnits(block) {
  return unitsIn(block).map(address => ({ address, unit: findUnit(project, address)?.unit }))
    .filter(item => item.unit?.pending);
}

function updateTopSummary() {
  if (!project) return;
  const blocks = allTextBlocks().map(({ b }) => b);
  const modified = blocks.some(b => unitsIn(b).some(address => {
    const unit = findUnit(project, address)?.unit;
    return unit && bothLanguages.some(lang => unit[lang] !== unit['base_' + lang]);
  }));
  const unfinished = blocks.flatMap(pendingUnits).length;
  const missing = blocks.reduce((count, b) => count + unitsIn(b).filter(address => {
    const unit = findUnit(project, address)?.unit;
    return unit?.[srcLang()].trim() && !unit[tgtLang()].trim() && !unit.pending;
  }).length, 0);
  $('redlineKey').hidden = !reviewMode || !modified;
  $('translateBtn').textContent = fullJob ? '停止翻译' : missing ? '开始对译' : '重译全文';
  if (!fullJob) {
    if (activeEdits.size) setLiveStatus('正在同步修订…', true);
    else if (unfinished) setLiveStatus(unfinished + ' 处修订待同步');
    else setLiveStatus(missing ? missing + ' 处待翻译' : '');
  }
  updateHistoryButtons();
}

function closeEditor(save = true, next = null, nextLang = null) {
  if (!editor) return;
  const item = editor;
  editor = null;
  const { input, target, fragment, preview, address, lang } = item;
  const sameTable = address.r != null && next?.r != null && address.id === next.id && lang === nextLang;
  const value = item.prefix + input.value + item.suffix;
  input.remove();
  preview.replaceWith(...preview.childNodes);
  target.classList.remove('inline-edit-target', 'cell-editing');
  target.style.minHeight = item.minHeight;
  fragment.classList.remove('editing');
  if (save && value !== item.initial) {
    submitText(address, lang, value, item.token, item.hint);
    if (sameTable && !fragment.hasAttribute('data-split')) {
      const cell = findUnit(project, address)?.unit;
      if (cell) target.innerHTML = renderGridCell(cell, lang);
    }
  } else if (item.token && save) {
    const pending = findUnit(project, address)?.unit.pending;
    if (editIssues.get(pending)?.kind === 'paused') void syncEdit(address);
  }
  if (layoutQueued || item.isDraft) scheduleLayout();
}

function mergeWithPrevious(address, lang, draft) {
  const blocks = bodyBlocks();
  const index = blocks.findIndex(block => block.id === address.id);
  if (index <= 0) return false;
  const previous = blocks[index - 1];
  const current = blocks[index];
  if ([previous, current].some(block => block.grid || block.image || block.pending)) return false;
  if (current[lang] !== draft) return false;
  const position = previous[lang].length;
  closeEditor(false);
  recordEdit(() => {
    for (const side of bothLanguages) {
      previous[side] += current[side];
      previous['base_' + side] += current['base_' + side];
    }
    blocks.splice(index, 1);
    blockIndexes.delete(blocks);
    return true;
  });
  layoutWorkspace();
  const next = { id: previous.id };
  startEditor(next, lang, editorAnchor(next, lang), position);
  return true;
}

function reflowEditor(value, position) {
  const { address, lang } = editor;
  closeEditor(false);
  layoutWorkspace({ id: address.id, lang, value });
  const anchor = editorAnchor(address, lang, position);
  startEditor(address, lang, anchor, position, value);
  anchor?.scrollIntoView({ block: 'nearest' });
}

function startEditor(address, lang, anchor, offset = null, draft = null) {
  if (editor?.input === document.activeElement && editor.target === anchor) return;
  closeEditor(true, address, lang);
  const found = findUnit(project, address);
  const fragment = anchor?.closest('.flow-block');
  const target = address.r == null ? fragment?.querySelector('.flow-content') : anchor;
  if (!found || !fragment || !target) return;
  const { unit } = found;
  const canResolve = unit.pending && unit.pending.from !== lang;
  if (canResolve && cancelEditRequest(unit.pending.token)) {
    editIssues.set(unit.pending, { kind: 'paused', message: '正在编辑对应译文。' });
    updateTopSummary();
  }
  const input = document.createElement('textarea');
  input.id = 'facing-edit-input';
  input.className = 'seamless-editor';
  input.lang = lang;
  input.setAttribute('aria-label', lang === 'zh' ? '编辑中文' : 'Edit English');
  input.spellcheck = false;
  input.rows = 1;
  const text = draft ?? unit[lang];
  let start = address.r == null ? Number(fragment.dataset.editStart ?? fragment.dataset.lineStart ?? 0) : 0;
  const end = address.r == null ? Number(fragment.dataset.editEnd ?? fragment.dataset.lineEnd ?? text.length) : text.length;
  let prefix = text.slice(0, start);
  let suffix = text.slice(end);
  input.value = text.slice(start, end);

  const preview = document.createElement('div');
  preview.className = 'inline-edit-preview';
  const minHeight = target.style.minHeight;
  const originalHeight = target.getBoundingClientRect().height;
  const frame = fragment.closest('.flow-body');
  const last = frame?.lastElementChild;
  const spare = frame && last && !fragment.hasAttribute('data-split')
    ? Math.max(0, frame.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom)
    : 0;
  const style = getComputedStyle(target);
  input.style.padding = style.padding;
  input.style.color = style.color;
  if (address.r != null) {
    target.classList.add('cell-editing');
    input.classList.add('inline-cell-editor');
  }
  target.classList.add('inline-edit-target');
  fragment.classList.add('editing');
  preview.append(...target.childNodes);
  target.append(preview, input);
  editor = { preview, target, fragment, address, lang, input, initial: unit[lang], minHeight,
    prefix, suffix, isDraft: draft != null, token: canResolve ? unit.pending.token : null };
  const assemble = () => prefix + input.value + suffix;
  const isParagraph = frame && address.r == null && fragment.hasAttribute('data-line-start');

  const grow = (canReflow = true) => {
    if (!frame || address.r != null) return;
    input.style.height = '0px';
    const needed = input.scrollHeight;
    const capacity = originalHeight + spare;
    input.style.height = '';
    if (canReflow && isParagraph && (input.value.includes('\n') ||
        (fragment.hasAttribute('data-edit-end') && needed > capacity + 2))) {
      reflowEditor(assemble(), start + input.selectionStart);
      return;
    }
    target.style.minHeight = Math.max(originalHeight, Math.min(capacity, needed)) + 'px';
  };
  input.addEventListener('beforeinput', () => {
    if (editor?.input !== input) return;
    editor.hint = editor.sawInput || editor.isDraft ? null : { start: start + input.selectionStart, end: start + input.selectionEnd };
    editor.sawInput = true;
  });
  input.addEventListener('input', e => grow(!e.isComposing));
  input.addEventListener('compositionend', () => {
    if (editor?.input === input) grow();
  });
  input.addEventListener('blur', () => {
    if (editor?.input === input) closeEditor();
  });
  input.addEventListener('keydown', e => {
    if (e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (e.key === 'Escape' || (mod && e.key === 'Enter')) {
      e.preventDefault();
      input.blur();
    } else if (mod && key === 'z' && !e.shiftKey && assemble() === editor.initial) {
      e.preventDefault();
      undoDocument();
    } else if (mod && (key === 'y' || (key === 'z' && e.shiftKey)) && assemble() === editor.initial) {
      e.preventDefault();
      redoDocument();
    } else if (mod && key === 'z' && !e.shiftKey && editor.isDraft && isParagraph) {
      e.preventDefault();
      reflowEditor(editor.initial, Math.min(editor.initial.length, start + input.selectionStart));
    } else if (e.key === 'Backspace' && isParagraph && input.selectionStart === 0 &&
        input.selectionEnd === 0 && prefix.endsWith('\n')) {
      e.preventDefault();
      reflowEditor(prefix.slice(0, -1) + input.value + suffix, start - 1);
    } else if (e.key === 'Backspace' && address.r == null && start === 0 && input.selectionStart === 0 &&
        input.selectionEnd === 0 && mergeWithPrevious(address, lang, assemble())) {
      e.preventDefault();
    } else if (mod && key === 'a' && isParagraph && fragment.hasAttribute('data-split')) {
      e.preventDefault();
      const value = assemble();
      const caret = start + input.selectionStart;
      start = caret === 0 ? 0 : value.lastIndexOf('\n', caret - 1) + 1;
      const nextBreak = value.indexOf('\n', caret);
      const endOfLine = nextBreak < 0 ? value.length : nextBreak;
      prefix = editor.prefix = value.slice(0, start);
      suffix = editor.suffix = value.slice(endOfLine);
      input.value = value.slice(start, endOfLine);
      input.select();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      if (address.r != null) {
        const cells = unitsIn(found.block);
        const i = cells.findIndex(cell => cell.r === address.r && cell.c === address.c);
        const next = cells[(i + (e.shiftKey ? cells.length - 1 : 1)) % cells.length];
        const nextCell = editorAnchor(next, lang);
        if (nextCell && nextCell !== target) {
          startEditor(next, lang, nextCell);
          nextCell.scrollIntoView({ block: 'nearest' });
          alignCounterpartForEdit(next, lang, nextCell);
        }
      } else {
        input.setRangeText('  ', input.selectionStart, input.selectionEnd, 'end');
        grow();
      }
    } else if (mod && (key === 'b' || key === 'i' || (key === 'x' && e.shiftKey))) {
      e.preventDefault();
      toggleMarkdownWrap(input, key === 'b' ? '**' : key === 'i' ? '*' : '~~');
      grow();
    } else if (e.key === 'Enter' && isParagraph) {
      const handled = handleMarkdownEnter(e, input);
      e.preventDefault();
      if (!handled) input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
      reflowEditor(assemble(), start + input.selectionStart);
    }
  });
  input.focus({ preventScroll: true });
  const position = Math.max(0, Math.min(input.value.length, (offset ?? end) - start));
  input.setSelectionRange(position, position);
  if (fragment.hasAttribute('data-split') && input.value.length) {
    input.scrollTop = (input.scrollHeight - input.clientHeight) * position / input.value.length;
  }
}

function insertBlankLine(index, lang) {
  closeEditor();
  let block;
  recordEdit(() => {
    block = { id: crypto.randomUUID(), en: '', zh: '', base_en: '', base_zh: '', keepBlank: true,
      style: { size: 11, gap: 4 } };
    const blocks = bodyBlocks();
    blocks.splice(index, 0, block);
    blockIndexes.delete(blocks);
    return true;
  });
  layoutWorkspace();
  const address = { id: block.id };
  startEditor(address, lang, editorAnchor(address, lang));
}
