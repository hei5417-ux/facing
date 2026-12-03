const FacingProof = (() => {
  const delay = 2000;
  const preference = 'facing_proof_enabled_v1';
  let enabled = true;
  let owner = null;
  let timer = null;
  let active = null;
  let readyAt = 0;
  let dirty = true;
  let blocked = false;
  let printing = false;
  let hover;
  let positions = new WeakMap();
  const entries = new Map();
  const cache = new Map();
  const zhWords = new Intl.Segmenter('zh', { granularity: 'word' });

  const keyFor = (address, lang) => [address.id, address.r, address.c, lang].join(':');
  const canAsk = () => Boolean(config.key) && !['google', 'baidu'].includes(config.provider);
  const compact = value => value.replace(/\s/gu, '');

  function clearMarks() {
    CSS.highlights?.delete('facing-proof');
    CSS.highlights?.delete('facing-proof-overlap');
    positions = new WeakMap();
    if (hover) hover.hidden = true;
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
    active?.abort();
    active = null;
  }

  function trackProject() {
    if (owner === project) return false;
    stop();
    clearMarks();
    entries.clear();
    owner = project;
    dirty = true;
    blocked = false;
    readyAt = Date.now() + delay;
    return true;
  }

  function schedule(ms = 0) {
    clearTimeout(timer);
    if (!enabled || !project) return;
    timer = setTimeout(run, Math.max(ms, readyAt - Date.now()));
  }

  function changed() {
    trackProject();
    dirty = true;
    if (blocked === 'temporary') blocked = false;
    readyAt = Date.now() + delay;
    schedule();
  }

  function plain(raw, cell) {
    const template = document.createElement('template');
    template.innerHTML = cell ? renderInline(raw) : renderMarkdown(raw);
    template.content.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
    template.content.querySelectorAll('p, li, h1, h2, h3').forEach(node => node.append('\n'));
    return template.content.textContent.trim();
  }

  function localIssues(text, raw, base, lang, cell) {
    const issues = [];
    function add(start, length, message) {
      issues.push({ start, end: start + length, message });
    }
    for (const match of text.matchAll(/([，。；：、,;:])\1+/gu)) {
      add(match.index, match[0].length, '疑似重复标点。');
    }
    const duplicate = lang === 'en' ? /\b(a|an|the|to|of|for|in|on|and)\s+\1\b/gi :
      /(?:因为因为|所以所以|但是但是|已经已经|我们我们|他们他们)/gu;
    for (const match of text.matchAll(duplicate)) {
      add(match.index, match[0].length, '疑似重复用词。');
    }
    if (lang === 'zh' && base && base !== raw) {
      const expected = FacingEdits.completeChineseWords(base, raw, FacingEdits.changes(base, raw));
      const cut = FacingEdits.difference(raw, expected);
      if (cut?.added && !cut.removed && /^\p{Script=Han}+$/u.test(cut.added)) {
        const word = [...zhWords.segment(raw.slice(0, cut.start))].at(-1)?.segment;
        if (word && /^\p{Script=Han}+$/u.test(word)) {
          const offset = plain(raw.slice(0, cut.start), cell).length - word.length;
          if (offset >= 0 && text.slice(offset, offset + word.length) === word) {
            add(offset, word.length, '疑似断词，原词可能是「' + word + cut.added + '」。');
          }
        }
      }
    }
    return issues;
  }

  function chunks(text, lang, fragment) {
    const result = [];
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 1400, text.length);
      if (end < text.length) {
        const boundary = Math.max(...['\n', '。', '！', '？', '. ', ' '].map(mark => text.lastIndexOf(mark, end - 2)));
        if (boundary > start + 700) end = boundary + 1;
        if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
      }
      const part = text.slice(start, end);
      if (/\p{L}/u.test(part)) {
        const key = JSON.stringify([lang, fragment, part]);
        result.push({ text: part, offset: start, key, issues: cache.get(key) ?? null });
      }
      start = end;
    }
    return result;
  }

  function refreshEntries() {
    const current = new Set();
    for (const { b } of allTextBlocks()) {
      if (b.image) continue;
      for (const address of unitsIn(b)) {
        const unit = findUnit(project, address)?.unit;
        if (!unit) continue;
        for (const lang of bothLanguages) {
          const raw = unit[lang];
          if (!raw.trim()) continue;
          const base = unit['base_' + lang];
          const key = keyFor(address, lang);
          const exists = entries.get(key);
          if (exists?.raw === raw && exists.base === base) {
            current.add(key);
            continue;
          }
          const cell = address.r != null;
          const text = plain(raw, cell);
          if (!text) continue;
          current.add(key);
          const fragment = cell || !/[.!?。！？]/u.test(text);
          entries.set(key, { address, lang, raw, base, text, fragment,
            local: localIssues(text, raw, base, lang, cell), tasks: chunks(text, lang, fragment) });
        }
      }
    }
    for (const key of entries.keys()) if (!current.has(key)) entries.delete(key);
    dirty = false;
  }

  function visibleBlocks() {
    const ids = new Set();
    for (const host of [$('srcScroll'), $('tgtScroll')]) {
      const bounds = host.getBoundingClientRect();
      for (const block of host.querySelectorAll('.flow-block')) {
        const box = block.getBoundingClientRect();
        if (box.bottom > bounds.top && box.top < bounds.bottom) ids.add(block.dataset.id);
      }
    }
    return ids;
  }

  function validated(row, task) {
    if (!Array.isArray(row.issues)) return [];
    const issues = [];
    for (const issue of row.issues.slice(0, 20)) {
      const quote = typeof issue?.quote === 'string' ? issue.quote : '';
      const message = typeof issue?.message === 'string' ? issue.message.trim().slice(0, 180) : '';
      if (!quote.trim() || !message || quote.length > 140) continue;
      const left = typeof issue.left === 'string' ? issue.left : '';
      const right = typeof issue.right === 'string' ? issue.right : '';
      const anchor = left + quote + right;
      let at = task.text.indexOf(anchor);
      if (at >= 0 && task.text.indexOf(anchor, at + 1) < 0) at += left.length;
      else {
        at = task.text.indexOf(quote);
        if (at < 0 || task.text.indexOf(quote, at + 1) >= 0) continue;
      }
      issues.push({ start: at, end: at + quote.length, message });
    }
    return issues;
  }

  async function run() {
    timer = null;
    trackProject();
    if (!enabled || !project || active) return;
    if (Date.now() < readyAt || editor || fullJob || activeEdits.size) {
      schedule(delay);
      return;
    }
    if (dirty) {
      refreshEntries();
      paint();
    }
    if (!canAsk() || blocked) return;
    const pending = [...entries.values()].filter(entry => entry.tasks.some(task => task.issues === null));
    if (!pending.length) return;
    const visible = visibleBlocks();
    pending.sort((a, b) => Number(visible.has(b.address.id)) - Number(visible.has(a.address.id)));
    const jobs = new Map();
    let size = 0;
    let reused = false;
    for (const entry of pending) {
      for (const task of entry.tasks) {
        if (task.issues !== null) continue;
        const cached = cache.get(task.key);
        if (cached) {
          task.issues = cached;
          reused = true;
        } else if (jobs.has(task.key)) {
          jobs.get(task.key).copies.push({ entry, task });
        } else if (jobs.size < 10 && size + task.text.length <= 4800) {
          jobs.set(task.key, { entry, task, copies: [{ entry, task }] });
          size += task.text.length;
        }
      }
    }
    if (reused) paint();
    const batch = [...jobs.values()];
    if (!batch.length) return;
    const controller = new AbortController();
    active = controller;
    try {
      const response = await apiPost('proofread', {
        ...configPayload('en'),
        items: batch.map(({ entry, task }, id) => ({ id, lang: entry.lang,
          fragment: entry.fragment, text: task.text })),
      }, controller.signal);
      const data = await response.json();
      if (active !== controller) return;
      const rows = new Map((data.results || []).map(row => [Number(row.id), row]));
      batch.forEach(({ task, copies }, id) => {
        const row = rows.get(id);
        const issues = row ? validated(row, task) : [];
        if (row && Array.isArray(row.issues)) {
          cache.delete(task.key);
          cache.set(task.key, issues);
          if (cache.size > 240) cache.delete(cache.keys().next().value);
        }
        for (const copy of copies) {
          const { entry, task: currentTask } = copy;
          const fresh = findUnit(project, entry.address)?.unit;
          if (fresh?.[entry.lang] === entry.raw && fresh['base_' + entry.lang] === entry.base) {
            currentTask.issues = issues;
          }
        }
      });
      paint();
    } catch (error) {
      if (active === controller) {
        blocked = [400, 401, 402, 403, 404].includes(error.status) ? 'configuration' : 'temporary';
      }
    } finally {
      if (active === controller) {
        active = null;
        if (!blocked) schedule(1000);
      }
    }
  }

  function paint() {
    clearMarks();
    if (!enabled || printing || !project || !CSS.highlights || typeof Highlight !== 'function') return;
    const normal = new Highlight();
    const overlap = new Highlight();
    for (const host of [$('srcScroll'), $('tgtScroll')]) {
      const lang = host.lang;
      const groups = new Map();
      for (const fragment of host.querySelectorAll('.flow-block')) {
        const id = fragment.dataset.id;
        const grid = findUnit(project, { id })?.block.grid;
        const targets = grid ? [...fragment.querySelectorAll('[data-r][data-c]')] :
          [fragment.querySelector('.flow-content')];
        for (const element of targets) {
          if (!element) continue;
          const address = grid ? { id, r: Number(element.dataset.r), c: Number(element.dataset.c) } : { id };
          const entry = entries.get(keyFor(address, lang));
          if (!entry || !entry.local.length && !entry.tasks.some(task => task.issues?.length)) continue;
          const unit = findUnit(project, address)?.unit;
          if (unit?.[lang] !== entry.raw || unit['base_' + lang] !== entry.base) continue;
          const group = fragment.closest('.sheet-head,.sheet-foot') ? element : entry;
          if (!groups.has(group)) groups.set(group, { entry, elements: [] });
          groups.get(group).elements.push(element);
        }
      }
      for (const { entry, elements } of groups.values()) {
        const nodes = [];
        let text = '';
        for (const element of elements) {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.parentElement.closest('del.diff-del, textarea, .inline-edit-preview')) continue;
            const value = compact(node.data);
            if (!value) continue;
            nodes.push({ node, start: text.length, end: text.length + value.length });
            text += value;
          }
        }
        if (text !== compact(entry.text)) continue;
        const issues = [...entry.local, ...entry.tasks.flatMap(({ issues, offset }) =>
          (issues || []).map(issue => ({ ...issue, start: issue.start + offset, end: issue.end + offset })))];
        for (const issue of issues) {
          const start = compact(entry.text.slice(0, issue.start)).length;
          const end = start + compact(entry.text.slice(issue.start, issue.end)).length;
          if (start === end) continue;
          for (const part of nodes) {
            if (part.end <= start || part.start >= end) continue;
            const range = document.createRange();
            const offsets = [...part.node.data.matchAll(/\S/gu)].flatMap(char =>
              Array.from({ length: char[0].length }, (_, index) => char.index + index));
            const left = offsets[Math.max(0, start - part.start)];
            const right = offsets[Math.min(part.end, end) - part.start - 1] + 1;
            range.setStart(part.node, left);
            range.setEnd(part.node, right);
            (part.node.parentElement.closest('ins.diff-ins') ? overlap : normal).add(range);
            const intervals = positions.get(part.node) || [];
            intervals.push({ left, right, range, message: issue.message });
            positions.set(part.node, intervals);
          }
        }
      }
    }
    CSS.highlights.set('facing-proof', normal);
    CSS.highlights.set('facing-proof-overlap', overlap);
  }

  function onLayout() {
    if (trackProject()) schedule();
    paint();
  }

  function settingsChanged() {
    stop();
    blocked = false;
    changed();
    updateButton();
  }

  function updateButton() {
    const button = $('proofBtn');
    button.hidden = !project;
    button.classList.toggle('on', enabled);
    button.setAttribute('aria-pressed', String(enabled));
    const legend = $('proofKey');
    legend.hidden = !project || !enabled;
    if (project) {
      const chineseTitle = $(srcLang() === 'zh' ? 'srcTitle' : 'tgtTitle');
      if (chineseTitle.nextElementSibling !== legend) chineseTitle.after(legend);
    }
    button.title = !enabled ? '显示校对标记' : !canAsk() ?
      '隐藏校对标记。当前使用本地检查。' : '隐藏校对标记';
  }

  function bind() {
    enabled = storageGet(preference) !== false;
    hover = document.createElement('div');
    hover.className = 'proof-tooltip';
    hover.hidden = true;
    document.body.append(hover);
    const button = $('proofBtn');
    button.addEventListener('pointerdown', event => event.preventDefault());
    button.onclick = () => {
      enabled = !enabled;
      storageSet(preference, enabled);
      updateButton();
      if (enabled) {
        blocked = false;
        paint();
        changed();
      } else {
        stop();
        clearMarks();
      }
    };
    document.addEventListener('pointermove', event => {
      hover.hidden = true;
      if (!enabled || printing || editor || hasWorkspaceSelection() || !event.target.closest('.paper-scroll')) return;
      const point = document.caretRangeFromPoint?.(event.clientX, event.clientY);
      const issue = positions.get(point?.startContainer)?.find(item =>
        item.left <= point.startOffset && point.startOffset <= item.right &&
        [...item.range.getClientRects()].some(rect => rect.left <= event.clientX && event.clientX <= rect.right &&
          rect.top <= event.clientY && event.clientY <= rect.bottom));
      if (!issue) return;
      hover.textContent = issue.message;
      hover.hidden = false;
      hover.style.left = Math.max(8, Math.min(event.clientX + 12, innerWidth - hover.offsetWidth - 8)) + 'px';
      hover.style.top = Math.max(8, Math.min(event.clientY + 16, innerHeight - hover.offsetHeight - 8)) + 'px';
    });
    window.addEventListener('beforeprint', () => { printing = true; clearMarks(); });
    window.addEventListener('afterprint', () => { printing = false; paint(); });
  }

  return { bind, changed, onLayout, settingsChanged, updateButton };
})();
