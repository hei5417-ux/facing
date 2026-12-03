function wordBorderCss(border) {
  if (!border) return '';
  const kind = ['double', 'dashed', 'dotted'].includes(border.type) ? border.type : 'solid';
  const color = theme === 'night' ? 'var(--ink)' : safeHex(border.color, 'var(--ink)');
  return Math.max(0.7, clamp(border.size, 4, 1, 64) / 6) + 'px ' + kind + ' ' + color;
}

function wordFont(font) {
  return /^[\p{L}\p{N} -]{1,60}$/u.test(font || '') ? '"' + font + '", serif' : '';
}

function renderGridCell(cell, lang) {
  const value = cell[lang];
  const base = reviewMode ? cell['base_' + lang] : value;
  let html = base === value ? renderInline(value) : diffInlineHTML(base, value);
  if (lang === srcLang() && value === cell['base_' + lang] && cell.highlights?.length) {
    const colors = { yellow: '#ff0', green: '#0f0', cyan: '#0ff', magenta: '#f0f',
      blue: '#66f', red: '#f88', darkYellow: '#cc0', lightGray: '#ccc' };
    const template = document.createElement('template');
    template.innerHTML = html;
    for (const { text, color } of cell.highlights) {
      if (!text || !Object.hasOwn(colors, color)) continue;
      const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const offset = node.data.indexOf(text);
        if (offset < 0 || node.parentElement?.closest('mark')) continue;
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + text.length);
        const mark = document.createElement('mark');
        mark.style.backgroundColor = colors[color];
        range.surroundContents(mark);
        break;
      }
    }
    html = template.innerHTML;
  }
  return cell.rule ? '<span class="word-rule"><span>' + html + '</span></span>' : html;
}

function renderGridHTML(block, lang) {
  const grid = block.grid;
  const weights = grid.cols || [];
  const colgroup = weights.length ? '<colgroup>' + weights.map(weight =>
    '<col style="width:' + clamp(weight, 0, 0, 1) * 100 + '%">').join('') + '</colgroup>' : '';
  const rows = grid.rows.map((row, r) => {
    const tag = grid.markdown && r === 0 ? 'th' : 'td';
    return '<tr>' + row.map((cell, c) => {
      const html = renderGridCell(cell, lang);
      const classes = [...String(cell.edges || '')].filter(ch => 'trbl'.includes(ch)).map(ch => 'e-' + ch);
      if (cell.line) classes.push('is-line');
      if (grid.word && row[c + 1]?.line && !cell[lang].includes('\n')) classes.push('word-line-label');
      const css = [];
      if (grid.word) {
        for (const side of ['top', 'right', 'bottom', 'left']) {
          const border = wordBorderCss(cell.borders?.[side]);
          if (border) css.push('border-' + side + ':' + border);
        }
        const font = wordFont(cell.font);
        if (font) css.push('font-family:' + font);
        if (cell.size) css.push('font-size:' + (clamp(cell.size, 11, 7.5, 36) * 1.18) + 'px');
      }
      const span = Math.max(1, Math.min(128, Math.trunc(Number(cell.span) || 1)));
      return '<' + tag + ' data-r="' + r + '" data-c="' + c + '" colspan="' + span +
        '" class="' + classes.join(' ') + '" style="' + escapeHTML(css.join(';')) + '">' + html + '</' + tag + '>';
    }).join('') + '</tr>';
  });
  const head = grid.markdown && rows.length ? '<thead>' + rows.shift() + '</thead>' : '';
  const width = grid.width == null ? '' : ' style="width:' + (100 * clamp(grid.width, 1, 0.1, 1)) + '%"';
  const classes = grid.markdown ? [] : ['layout-table'];
  if (grid.word) classes.push('word-table');
  if (grid.columnsOnly) classes.push('word-columns');
  return '<table' + width + (classes.length ? ' class="' + classes.join(' ') + '"' : '') + '>' +
    colgroup + head + '<tbody>' + rows.join('') + '</tbody></table>';
}

const imageLoads = new Map();

function buildFlowBlock(block, lang, capacity = 700, paragraphHTML = null) {
  const wrap = document.createElement('div');
  wrap.className = 'block-wrap flow-block';
  wrap.dataset.id = block.id;
  wrap.dataset.first = '';
  applyTypography(wrap, block.style);
  const font = wordFont(block.style?.font);
  if (font) wrap.style.fontFamily = font;
  for (const side of ['Top', 'Bottom']) {
    const border = wordBorderCss(block.style?.borders?.[side.toLowerCase()]);
    if (border) {
      wrap.style['border' + side] = border;
      wrap.style.borderRadius = '0';
    }
  }
  const body = document.createElement('div');
  body.className = 'block-content flow-content';
  if (block.image) {
    wrap.dataset.image = '';
    const image = document.createElement('img');
    if (/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(block.image)) {
      if (!imageLoads.has(block.image)) {
        const loading = new Image();
        imageLoads.set(block.image, loading);
        loading.onload = scheduleLayout;
        loading.src = block.image;
      }
      image.src = block.image;
      const natural = imageLoads.get(block.image);
      if (natural.naturalWidth) {
        image.width = natural.naturalWidth;
        image.height = natural.naturalHeight;
      }
    }
    image.style.width = clamp(block.style?.imageWidth, 220) + 'px';
    image.style.height = 'auto';
    image.style.maxHeight = Math.max(30, capacity - 65) + 'px';
    image.style.objectFit = 'contain';
    image.style.objectPosition = 'left top';
    body.append(image);
  } else {
    body.innerHTML = paragraphHTML ?? (block.grid ? renderGridHTML(block, lang)
      : renderSourceRedlineHTML(block, lang) ?? renderMarkdown(block[lang]));
  }
  wrap.append(body);
  return wrap;
}

function buildCallout(group, lang, height, draft, zones) {
  const zone = zones.get(group[0].box) || {};
  const wrap = document.createElement('div');
  wrap.className = 'flow-callout';
  wrap.dataset.box = group[0].box;
  const scale = height / clamp(project.pages[0].height, 792, 200, 2000);
  const borderWidth = clamp(zone.borderWidth, 0, 0, 12) * (zone.pdfPadding ? scale : 1);
  wrap.style.background = theme === 'night' ? 'rgba(88,147,255,0.10)' : safeHex(zone.background, '#f4f7fb');
  if (borderWidth) {
    const border = borderWidth + 'px solid ' + safeHex(zone.border, '#2563eb');
    if (zone.outline) wrap.style.border = border;
    else wrap.style.borderLeft = border;
  }
  if (zone.pdfPadding) {
    wrap.style.padding = zone.pdfPadding.map(value => clamp(value, 12, 0, 45) * scale + 'px').join(' ');
    const [left, right] = zone.pdfInset || [];
    wrap.style.marginLeft = clamp(left, 0, 0, 135) * scale + 'px';
    wrap.style.marginRight = clamp(right, 0, 0, 135) * scale + 'px';
  } else {
    const pad = clamp(zone.padding, 14, 8, 28);
    wrap.style.padding = (pad * .5) + 'px ' + (pad * .75) + 'px';
  }
  for (const block of group) wrap.append(...paragraphFragments(block, lang, height, draft));
  if (wrap.firstElementChild) wrap.firstElementChild.style.marginTop = '0px';
  return wrap;
}

function visualPieces(blocks, lang, height, draft) {
  const pieces = [];
  const zones = new Map((project.pages[0].boxes || []).map(zone => [zone.id, zone]));
  let index = 0, pdfPage = null;
  while (index < blocks.length) {
    const block = blocks[index];
    const newSourcePage = lang === srcLang() && block.pdfPage && pdfPage !== null && block.pdfPage !== pdfPage;
    if (block.pdfPage) pdfPage = block.pdfPage;
    let groupPieces;
    if (!block.box) {
      groupPieces = paragraphFragments(block, lang, height, draft);
      index++;
    } else {
      const group = [block];
      while (blocks[index + group.length]?.box === block.box) group.push(blocks[index + group.length]);
      groupPieces = [buildCallout(group, lang, height, draft, zones)];
      index += group.length;
    }
    if (newSourcePage && groupPieces.length) groupPieces[0].dataset.sourcePageStart = '';
    pieces.push(...groupPieces);
  }
  return pieces;
}

function paragraphFragments(block, lang, height, draft) {
  if (block.grid || block.image) return [buildFlowBlock(block, lang, height)];
  const value = draft?.id === block.id && draft.lang === lang ? draft.value : block[lang];
  const shown = value === block[lang] ? block : { ...block, [lang]: value };
  if (parsePipeTable(value)) return [buildFlowBlock(shown, lang, height)];
  const lines = value.split('\n');
  const baseline = baselineOf(shown, lang);
  const stripShape = text => text.replace(/^(#{1,3}|[-*+]|\d+\.)[ \t]+/gm, '');
  const redlines = lines.length > 1 && !sameIgnoringWhitespace(baseline, value)
    ? diffInlineHTML(stripShape(baseline), stripShape(value)).split('<br>') : null;
  let start = 0;
  return lines.map((line, index) => {
    const element = buildFlowBlock(shown, lang, height, lines.length > 1 ? renderMarkdown(line) : null);
    element.dataset.lineStart = String(start);
    element.dataset.lineEnd = String(start + line.length);
    element.dataset.lineText = line;
    if (lines.length > 1) {
      const content = element.querySelector('.flow-content');
      if (redlines && index < redlines.length) {
        const leaf = content.querySelector('li, p, h1, h2, h3');
        if (leaf) leaf.innerHTML = redlines[index];
        else content.innerHTML = '<p>' + redlines[index] + '</p>';
      }
      if (index) element.style.marginTop = '0px';
    }
    start += line.length + 1;
    return element;
  });
}

function indexFragmentOffsets(host) {
  const offsets = new Map();
  for (const piece of host.querySelectorAll('.flow-body .flow-block[data-line-start]')) {
    const start = Number(piece.dataset.lineStart);
    const end = Number(piece.dataset.lineEnd);
    const key = piece.dataset.id + ':' + start;
    if (!piece.hasAttribute('data-split')) {
      piece.dataset.editStart = String(start);
      piece.dataset.editEnd = String(end);
      continue;
    }
    const at = offsets.get(key) ?? start;
    const view = piece.querySelector('.flow-content').cloneNode(true);
    view.querySelectorAll('del.diff-del').forEach(node => node.remove());
    const text = view.textContent;
    if (at < 0 || !piece.dataset.lineText.startsWith(text, at - start)) {
      offsets.set(key, -1);
      continue;
    }
    piece.dataset.editStart = String(at);
    piece.dataset.editEnd = String(at + text.length);
    offsets.set(key, at + text.length);
  }
}

function makePaper(template, lang, width, height, print = false) {
  const sheet = document.createElement('article');
  sheet.className = 'sheet flow-sheet';
  sheet.style.width = width + 'px';
  sheet.style.height = height + 'px';
  const scale = print ? 0.78 : Math.min(1, width / 360);
  sheet.style.padding = [
    clamp(template.top, 48, 12, 155) * (print ? scale : 0.75 * scale),
    clamp(template.right, 52, 12, 155) * (print ? scale : 0.72 * scale),
    22,
    clamp(template.left, 52, 12, 155) * (print ? scale : 0.72 * scale),
  ].map(value => value + 'px').join(' ');

  const body = document.createElement('div');
  body.className = 'sheet-body flow-body';
  if (project.headerBlock) {
    const head = document.createElement('header');
    head.className = 'sheet-head';
    head.append(buildFlowBlock(project.headerBlock, lang));
    sheet.append(head);
  }
  sheet.append(body);
  const foot = document.createElement('footer');
  foot.className = 'sheet-foot';
  foot.append(project.footerBlock ? buildFlowBlock(project.footerBlock, lang) : document.createElement('span'));
  const number = document.createElement('span');
  number.className = 'page-num';
  foot.append(number);
  sheet.append(foot);
  return { sheet, body, number };
}

let layoutQueued = false;
let workspacePress = null;

function hasWorkspaceSelection() {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return false;
  return [selection.anchorNode, selection.focusNode].some(node =>
    node?.parentElement?.closest('.paper-scroll') || node?.closest?.('.paper-scroll'));
}

function scheduleLayout() {
  if (!project) return;
  layoutQueued = true;
  if (editor || workspacePress?.down || hasWorkspaceSelection() || renderFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    if (project && !editor && !workspacePress?.down && !hasWorkspaceSelection()) layoutWorkspace();
  });
}

function applyPaperTools(host, lang) {
  const wrappers = new Map();
  for (const wrap of host.querySelectorAll('.flow-block')) {
    let fragments = wrappers.get(wrap.dataset.id);
    if (!fragments) wrappers.set(wrap.dataset.id, fragments = []);
    fragments.push(wrap);
  }
  for (const { b } of allTextBlocks()) {
    const fragments = wrappers.get(b.id);
    if (!fragments) continue;
    const unitStates = unitsIn(b).map(address => ({ address, unit: findUnit(project, address)?.unit }));
    const pending = unitStates.filter(item => item.unit?.pending);
    const changed = unitStates.some(({ unit }) => unit &&
      bothLanguages.some(side => unit[side] !== unit['base_' + side]));
    if (!changed && !pending.length) continue;
    const list = document.createElement('div');
    list.className = 'block-tools flow-tools';
    function button(label, fn, style = 'revert-btn', message = '') {
      const control = document.createElement('button');
      control.className = 'block-tag ' + style;
      control.type = 'button';
      control.textContent = label;
      control.title = message;
      control.disabled = !fn;
      control.addEventListener('pointerdown', e => e.preventDefault());
      if (fn) control.onclick = e => { e.stopPropagation(); fn(); };
      list.append(control);
    }
    for (const { address, unit } of pending) {
      const { token, from, conflict } = unit.pending;
      const location = address.r == null ? '' : (address.r + 1) + '行' + (address.c + 1) + '列 ';
      if (activeEdits.has(token)) {
        if (from === lang) button(location + '同步中…', null, 'sync');
        continue;
      }
      const issue = editIssues.get(unit.pending);
      const reason = conflict ? '两侧都有待处理的修改，请核对对应译文。' : issue?.message;
      if (from !== lang) continue;
      if (conflict || issue?.kind === 'unavailable') {
        button(location + '未同步', null, 'err', reason);
      } else if (issue?.kind === 'config' || !config.key) {
        button(location + '检查配置', () => openApiModal(reason || '配置翻译接口后可同步修订。'), 'err', reason);
      } else {
        const label = issue?.kind === 'retry' ? '重试同步' : '继续同步';
        button(location + label, () => void syncEdit(address), 'err', reason);
      }
    }
    if (changed) button('↺ 还原原句', () => { closeEditor(); revertBlock(b); });
    if (list.childElementCount) fragments[0].append(list);
  }
}

function isVisibleBlock(block, lang, includeDeletions = false) {
  if (block.image || block.pending || block.keepBlank) return true;
  if (!block.grid && block[lang]) return true;
  if (block.grid) return block.grid.rows.some(row => row.some(cell =>
    (cell.line && (!block.grid.word || lang === srcLang())) ||
    cell[lang] || cell.pending || (reviewMode && cell['base_' + lang])));
  return reviewMode && (includeDeletions || Boolean(block[otherLang(lang)])) && Boolean(block['base_' + lang]);
}

let positionedProject = null;

function layoutWorkspace(draft = null) {
  layoutQueued = false;
  const firstLayout = positionedProject !== project;
  const template = project.pages[0];
  const ratio = clamp(template.height, 792, 200, 2000) / clamp(template.width, 612, 200, 1500);
  const sides = [['srcScroll', srcLang()], ['tgtScroll', tgtLang()]].map(([id, lang]) => {
    const host = $(id);
    const padding = getComputedStyle(host);
    const available = host.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight);
    const width = Math.max(1, Math.min(680, Math.floor(available)));
    return { host, lang, width, height: Math.max(230, Math.round(width * ratio)),
      scroll: firstLayout ? 0 : host.scrollTop };
  });
  let firstHeaderHeight = 0;
  if (project.headerBlock) {
    // Both first pages start their body at the same height even if a header wraps.
    for (const { host, lang, width, height } of sides) {
      const probe = makePaper(template, lang, width, height).sheet;
      Object.assign(probe.style, { position: 'absolute', visibility: 'hidden' });
      host.append(probe);
      firstHeaderHeight = Math.max(firstHeaderHeight, probe.querySelector('.sheet-head').getBoundingClientRect().height);
      probe.remove();
    }
  }
  for (const { host, lang, width, height, scroll } of sides) {
    host.lang = lang;
    const blocks = bodyBlocks().filter(block => isVisibleBlock(block, lang) ||
      (draft?.id === block.id && draft.lang === lang));
    const fragments = visualPieces(blocks, lang, height, draft);
    let firstPage = true;
    FacingFlow.paginate(host, fragments, () => {
      const page = makePaper(template, lang, width, height);
      if (firstPage && firstHeaderHeight) {
        page.sheet.querySelector('.sheet-head').style.minHeight = firstHeaderHeight + 'px';
      }
      firstPage = false;
      return page;
    });
    indexFragmentOffsets(host);
    applyPaperTools(host, lang);
    host.scrollTop = scroll;
  }
  positionedProject = project;
  FacingProof.onLayout();
}

async function renderWorkspace() {
  if (!project) return;
  $('welcome').hidden = true;
  $('workspace').hidden = false;
  $('docCluster').hidden = false;
  $('docName').textContent = project.name || '未命名文档';
  $('translateBtn').hidden = false;
  $('exportWrap').hidden = false;
  $('historyCluster').hidden = false;
  $('srcTitle').textContent = srcLang() === 'zh' ? '原文 · 中文' : '原文 · English';
  $('tgtTitle').textContent = tgtLang() === 'zh' ? '译文 · 中文' : '译文 · English';
  $('reviewBtn').hidden = false;
  FacingProof.updateButton();
  $('reviewBtn').classList.toggle('on', reviewMode);
  $('reviewBtn').setAttribute('aria-pressed', String(reviewMode));
  if (renderFrame) cancelAnimationFrame(renderFrame);
  renderFrame = 0;
  if (editor) scheduleLayout();
  else layoutWorkspace();
  updateTopSummary();
}

function caretInUnit(host, fragment, cell, event, raw) {
  const hit = document.caretRangeFromPoint?.(event.clientX, event.clientY);
  return hit ? unitOffset(host, fragment, cell, hit.startContainer, hit.startOffset, raw) : null;
}

function unitOffset(host, fragment, cell, node, position, raw, startOfSelection = false) {
  const target = cell || fragment.querySelector('.flow-content');
  if (!target?.contains(node)) return null;
  const range = new Range();
  range.selectNodeContents(target);
  range.setEnd(node, position);
  const prefix = range.cloneContents();
  prefix.querySelectorAll('del.diff-del').forEach(node => node.remove());

  function displayed(element) {
    const copy = element.cloneNode(true);
    copy.querySelectorAll('del.diff-del').forEach(node => node.remove());
    return copy.textContent;
  }

  let text = '';
  const mappedStart = fragment.dataset.editStart;
  if (mappedStart == null && fragment.closest('.flow-body')) {
    for (const previous of host.querySelectorAll('.flow-body .flow-block')) {
      if (previous === fragment) break;
      if (previous.dataset.id !== fragment.dataset.id || previous.dataset.lineStart !== fragment.dataset.lineStart) continue;
      const part = cell
        ? previous.querySelector('[data-r="' + cell.dataset.r + '"][data-c="' + cell.dataset.c + '"]')
        : previous.querySelector('.flow-content');
      if (part) text += displayed(part);
    }
  }
  text += prefix.textContent;
  let offset = Number(mappedStart ?? fragment.dataset.lineStart ?? 0);
  for (const char of text) {
    const at = raw.indexOf(char, offset);
    if (at < 0) return null;
    offset = at + char.length;
  }
  if (startOfSelection) {
    const next = [...displayed(target).slice(prefix.textContent.length)][0];
    if (next) {
      const at = raw.indexOf(next, offset);
      if (at >= 0) return at;
    }
  }
  return offset;
}

function deleteWorkspaceSelection(event) {
  if (!project || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
      !['Backspace', 'Delete'].includes(event.key) ||
      event.target?.closest?.('input, textarea, select, [contenteditable]')) return;
  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  function endpoint(node, offset) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    const fragment = element?.closest('.flow-block');
    const host = fragment?.closest('.paper-scroll');
    if (!host || fragment.hasAttribute('data-image') || !element.closest('.flow-content')) return null;
    const cell = element.closest('[data-r][data-c]');
    const address = { id: fragment.dataset.id };
    if (cell) Object.assign(address, { r: Number(cell.dataset.r), c: Number(cell.dataset.c) });
    const found = findUnit(project, address);
    if (!found || (!cell && found.block.grid)) return null;
    return { host, fragment, cell, address, unit: found.unit, node, offset };
  }
  const first = endpoint(range.startContainer, range.startOffset);
  const last = endpoint(range.endContainer, range.endOffset);
  if (!first || !last || first.host !== last.host || first.unit !== last.unit) return;
  const { host, address, unit } = first;
  const lang = host.lang;
  const raw = unit[lang];
  let start = unitOffset(host, first.fragment, first.cell, first.node, first.offset, raw, true);
  let end = unitOffset(host, last.fragment, last.cell, last.node, last.offset, raw);
  if (start == null || end == null || start >= end) return;
  for (const marker of ['***', '**', '~~', '*']) {
    if (raw.slice(0, start).endsWith(marker) && raw.startsWith(marker, end) &&
        !raw.slice(start, end).includes(marker)) {
      start -= marker.length;
      end += marker.length;
      break;
    }
  }
  event.preventDefault();
  selection.removeAllRanges();
  const manualToken = unit.pending?.from !== lang ? unit.pending?.token : null;
  submitText(address, lang, raw.slice(0, start) + raw.slice(end), manualToken, { start, end });
}

function editorAnchor(address, lang, offset = null) {
  const host = $(lang === srcLang() ? 'srcScroll' : 'tgtScroll');
  const prefix = '.flow-block[data-id="' + CSS.escape(address.id) + '"]';
  if (address.r != null) {
    return host.querySelector(prefix + ' [data-r="' + address.r + '"][data-c="' + address.c + '"]');
  }
  if (offset == null) return host.querySelector(prefix);
  const fragments = [...host.querySelectorAll(prefix)];
  return fragments.filter(node => {
    const start = Number(node.dataset.editStart ?? node.dataset.lineStart ?? 0);
    const end = Number(node.dataset.editEnd ?? node.dataset.lineEnd ?? Number.MAX_SAFE_INTEGER);
    return start <= offset && offset <= end;
  }).at(-1) || fragments[0];
}

function alignCounterpartForEdit(address, lang, anchor) {
  if (!editor || editor.fragment !== anchor?.closest('.flow-block')) return;
  const activeHost = anchor.closest('.paper-scroll');
  const otherHost = $(lang === srcLang() ? 'tgtScroll' : 'srcScroll');
  const paired = editorAnchor(address, otherLang(lang));
  if (!activeHost?.clientHeight || !otherHost.clientHeight || !paired) return;

  const activeBlock = address.r == null ? anchor : anchor.closest('tr') || anchor;
  const otherBlock = address.r == null ? paired : paired.closest('tr') || paired;
  const relativeTop = activeBlock.getBoundingClientRect().top - activeHost.getBoundingClientRect().top;
  const visibleTop = Math.max(0, Math.min(relativeTop, otherHost.clientHeight - 1));
  const pairedTop = otherBlock.getBoundingClientRect().top - otherHost.getBoundingClientRect().top;
  const scrollTop = otherHost.scrollTop + pairedTop - visibleTop;
  otherHost.scrollTop = Math.max(0, Math.min(scrollTop, otherHost.scrollHeight - otherHost.clientHeight));
}

function bindWorkspace() {
  document.addEventListener('keydown', deleteWorkspaceSelection);
  const observer = new ResizeObserver(scheduleLayout);
  document.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    workspacePress = event.target.closest('.paper-scroll .flow-sheet')
      ? { id: event.pointerId, x: event.clientX, y: event.clientY, down: true, dragged: false } : null;
  }, true);
  document.addEventListener('pointermove', event => {
    if (workspacePress?.down && workspacePress.id === event.pointerId &&
        Math.hypot(event.clientX - workspacePress.x, event.clientY - workspacePress.y) >= 4) {
      workspacePress.dragged = true;
    }
  }, true);
  const endPress = event => {
    if (workspacePress?.id !== event.pointerId) return;
    workspacePress.down = false;
    if (layoutQueued) scheduleLayout();
  };
  document.addEventListener('pointerup', endPress, true);
  document.addEventListener('pointercancel', endPress, true);
  window.addEventListener('blur', () => {
    workspacePress = null;
    if (layoutQueued) scheduleLayout();
  });
  document.addEventListener('selectionchange', () => {
    if (layoutQueued && !hasWorkspaceSelection()) scheduleLayout();
  });
  for (const id of ['srcScroll', 'tgtScroll']) {
    const host = $(id);
    observer.observe(host);
    host.addEventListener('pointerdown', e => {
      if (e.button === 0 && editor && !e.target.closest('textarea, a, button') &&
          e.target.closest('.flow-sheet')) e.preventDefault();
    });
    host.addEventListener('click', e => {
      if (!project || e.target.closest('button, a, textarea') || (e.detail && workspacePress?.dragged) ||
          (hasWorkspaceSelection() && (e.shiftKey || e.detail > 1))) return;
      const fragment = e.target.closest('.flow-block');
      const lang = host.lang;
      if (fragment) {
        if (fragment.hasAttribute('data-image')) return;
        const cell = e.target.closest('[data-r][data-c]');
        const address = { id: fragment.dataset.id };
        const block = findUnit(project, address)?.block;
        if (!block || (block.grid && !cell)) return;
        if (cell && block.grid) Object.assign(address, { r: Number(cell.dataset.r), c: Number(cell.dataset.c) });
        const unit = findUnit(project, address).unit;
        const anchor = cell || fragment;
        startEditor(address, lang, anchor, caretInUnit(host, fragment, cell, e, unit[lang]));
        alignCounterpartForEdit(address, lang, anchor);
      } else if (e.target.closest('.flow-sheet') && !e.target.closest('.sheet-head, .sheet-foot')) {
        const body = e.target.closest('.flow-sheet').querySelector('.flow-body');
        const blocks = [...body.querySelectorAll('.flow-block')];
        const next = blocks.find(block => e.clientY < block.getBoundingClientRect().top);
        const previous = blocks.at(-1);
        const seq = bodyBlocks();
        const at = next ? seq.findIndex(b => b.id === next.dataset.id)
          : previous ? seq.findIndex(b => b.id === previous.dataset.id) + 1 : seq.length;
        insertBlankLine(Math.max(0, at), lang);
      }
    });
  }
  for (const id of ['srcScroll', 'tgtScroll']) {
    const host = $(id);
    const highlight = (e, on) => {
      const block = e.target.closest('.flow-block');
      if (!block || block.contains(e.relatedTarget)) return;
      document.querySelectorAll('.flow-block[data-id="' + CSS.escape(block.dataset.id) + '"]')
        .forEach(element => element.classList.toggle('paired-hover', on));
    };
    host.addEventListener('pointerover', e => highlight(e, true));
    host.addEventListener('pointerout', e => highlight(e, false));
  }
  document.fonts.ready.then(scheduleLayout);
}
